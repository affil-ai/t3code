// One public HTTP endpoint. Only a local client can select a workspace or change its mode.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { HOME, PATH } = process.env;
const state = path.join(HOME, ".local/state/dev-proxy");
const socketPath = path.join(state, "control.sock");
const receipt = path.join(state, "owner");
const loopback = "127.0.0.1";

function buildId(dir) {
  return fs.readFileSync(path.join(dir, ".next/BUILD_ID"), "utf8");
}

function select([dir, ...flags]) {
  const start = flags[0] === "--start";
  if (start) flags.shift();
  const url = flags[1];
  // The caller verifies the deployment's tier. Pin the result even if dotenv changes on disk.
  if (
    flags.length &&
    !(
      flags.length === 2 &&
      flags[0] === "--convex-url" &&
      typeof url === "string" &&
      /^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(url)
    )
  )
    throw Error();
  if (!path.isAbsolute(dir) || /[\r\n]/.test(dir)) throw Error();
  dir = fs.realpathSync(dir);
  const { dev, ino } = fs.statSync(dir);
  if (!fs.statSync(path.join(dir, "package.json")).isFile()) throw Error();
  return {
    dir,
    dev,
    ino,
    url,
    build: start ? buildId(dir) : null,
    mode: start ? "start" : "dev",
    limitMiB: start ? 2048 : 3072,
  };
}

function convex(url) {
  if (!url) return {};
  const site = url.replace(/\.cloud$/, ".site");
  return {
    CONVEX_URL: url,
    NEXT_PUBLIC_CONVEX_URL: url,
    NEXT_PUBLIC_CONVEX_SITE_URL: site,
    CONVEX_SITE_URL: site,
    CONVEX_DEPLOYMENT: "dev:" + new URL(url).hostname.split(".")[0],
  };
}

// Deployment-specific routing overrides live with the verified target hook. Read them
// again at each wake so an installed safety policy also covers an idle selection.
function routing(url) {
  const hook = path.join(HOME, ".local/bin/app-preview-target");
  if (!fs.existsSync(hook)) return {};
  const result = spawnSync(hook, ["environment", url ?? ""], {
    timeout: 3000,
    encoding: "utf8",
    env: { HOME, PATH },
    maxBuffer: 8192,
  });
  if (result.status !== 0) throw Error();
  const values = JSON.parse(result.stdout);
  const allowed = new Set(["", "http://127.0.0.1:9", url, url?.replace(/\.cloud$/, ".site")]);
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]*_(URL|DOMAIN|HOST)$/.test(key) || !allowed.has(value)) throw Error();
  }
  return values;
}

function removeGroup(group) {
  if (group) {
    try {
      fs.rmdirSync(group);
    } catch {
      /* A dying task may still be charged. */
    }
  }
}

function sandbox(id, limitMiB, command) {
  const bytes = String(limitMiB * 1024 ** 2);
  const options = [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "-p",
    "MemoryMax=" + bytes,
    "-p",
    "MemorySwapMax=0",
  ];
  const env = {
    HOME,
    PATH,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "/run/user/" + process.getuid(),
  };
  const systemd = "/usr/bin/systemd-run";
  if (
    fs.existsSync("/run/systemd/system") &&
    spawnSync(systemd, [...options, "/bin/true"], { env, timeout: 2000, stdio: "ignore" })
      .status === 0
  ) {
    return { guard: "systemd", command: [systemd, ...options, "--", ...command], env };
  }
  // Move the launcher before exec so even the first fork inherits the limit.
  const root = "/sys/fs/cgroup";
  const own = fs.readFileSync("/proc/self/cgroup", "utf8").match(/^0::(\/.*)$/m)?.[1];
  for (const base of new Set([own && path.join(root, path.resolve("/", own)), root])) {
    if (!base || !fs.existsSync(path.join(base, "cgroup.controllers"))) continue;
    const group = path.join(base, "dev-proxy-" + id);
    try {
      fs.mkdirSync(group);
      fs.writeFileSync(group + "/memory.max", bytes);
      fs.accessSync(group + "/cgroup.procs", fs.constants.W_OK);
      return {
        guard: "cgroup",
        group,
        command: [
          "/bin/sh",
          "-c",
          'echo $$ > "$1/cgroup.procs" || exit 1; shift; exec "$@"',
          "dev-proxy",
          group,
          ...command,
        ],
      };
    } catch {
      removeGroup(group);
    }
  }
  return { guard: "rss", command };
}

function processStat(pid) {
  const raw = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
  return raw.slice(raw.lastIndexOf(")") + 2).split(" ");
}

// Track descendants even when a worker starts a separate session. The private launch ID also
// identifies reparented workers after a crash, without trusting a saved PID or a process name.
function tree(run) {
  const all = new Map();
  const owned = new Set();
  const children = new Map();
  const marker = "SPRITE_DEV_OWNER=" + run.id;
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const base = "/proc/" + name;
      const stat = processStat(name);
      const [status, parent, , session] = stat;
      if (status === "Z" || fs.statSync(base).uid !== process.getuid()) continue;
      const pid = Number(name);
      all.set(pid, { pid, birth: stat[19] });
      if (!children.has(Number(parent))) children.set(Number(parent), []);
      children.get(Number(parent)).push(pid);
      if (
        Number(session) === run.pid ||
        ((!run.pid || Number(parent) <= 1) &&
          fs
            .readFileSync(base + "/environ", "utf8")
            .split("\0")
            .includes(marker))
      )
        owned.add(pid);
    } catch (error) {
      if (!["ENOENT", "ESRCH", "EACCES"].includes(error.code)) throw error;
    }
  }
  for (const pid of owned) {
    for (const child of children.get(pid) ?? []) owned.add(child);
  }
  return Array.from(owned, (pid) => all.get(pid));
}

function signalTree(run, signal) {
  const members = tree(run);
  for (const { pid, birth } of members) {
    try {
      if (processStat(pid)[19] === birth) process.kill(pid, signal);
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return members.length;
}

async function drain(run) {
  if (signalTree(run, "SIGTERM")) {
    for (let n = 0; n < 30; n++) {
      await delay(100);
      if (!(n < 10 ? tree(run).length : signalTree(run, "SIGKILL"))) break;
    }
    if (tree(run).length) throw Error();
  }
  removeGroup(run.group);
  fs.rmSync(receipt, { force: true });
}

async function listen(server, ...args) {
  server.listen(...args);
  await once(server, "listening");
  return server.address().port;
}

// The port reservation must be released before Next binds. Never forward to an unrelated listener.
function listening(run) {
  const addr = "0100007F:" + run.port.toString(16).toUpperCase().padStart(4, "0");
  const listener = fs
    .readFileSync("/proc/net/tcp", "utf8")
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find((row) => row[1] === addr && row[3] === "0A");
  if (!listener) return false;
  for (const { pid } of tree(run)) {
    try {
      const dir = "/proc/" + pid + "/fd";
      for (const fd of fs.readdirSync(dir)) {
        try {
          if (fs.readlinkSync(dir + "/" + fd) === "socket:[" + listener[9] + "]") return true;
        } catch {
          /* Descriptor closed. */
        }
      }
    } catch {
      /* Process exited. */
    }
  }
  throw Error();
}

async function ready(run) {
  const deadline = Date.now() + 90_000;
  while (!run.stopping && Date.now() < deadline) {
    if (listening(run)) return true;
    await delay(150);
  }
  return false;
}

export async function serve({ host = "0.0.0.0", port = 3401, idleMs = 15 * 60_000 } = {}) {
  let target, current;
  let closing = false;
  // Serialize selection and spawn, never the wait for Next or a streaming response.
  let queue = Promise.resolve();
  function serial(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  }

  async function evict(run = current) {
    if (!run || current !== run) return;
    run.stopping = true;
    clearTimeout(run.idle);
    clearInterval(run.watch);
    for (const connection of run.connections) connection.destroy();
    await drain(run);
    current = undefined;
  }

  function retire(run) {
    void serial(() => evict(run)).catch(() => console.error("Preview cleanup incomplete"));
  }

  async function wake() {
    if (!target || closing) throw Error();
    if (current?.stopping) await evict(current);
    if (!current) {
      const { dir, mode, limitMiB, url } = target;
      const stat = fs.statSync(dir);
      if (
        stat.dev !== target.dev ||
        stat.ino !== target.ino ||
        fs.realpathSync(dir) !== dir ||
        (mode === "start" && buildId(dir) !== target.build)
      )
        throw Error();
      const routes = routing(url);
      const reservation = net.createServer((socket) => socket.destroy());
      const port = await listen(reservation, 0, loopback);
      reservation.close();
      const id = randomUUID();
      fs.writeFileSync(receipt, id, { mode: 0o600 });
      const box = sandbox(id, limitMiB, [
        "pnpm",
        "exec",
        "next",
        mode,
        ...(mode === "dev" ? ["--turbopack"] : []),
        "--hostname",
        loopback,
        "--port",
        String(port),
      ]);
      const [file, ...args] = box.command;
      const child = spawn(file, args, {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        env: {
          HOME,
          PATH,
          ...box.env,
          SPRITE_DEV_OWNER: id,
          PORT: String(port),
          NODE_OPTIONS: "--max-old-space-size=" + limitMiB,
          NEXT_TELEMETRY_DISABLED: "1",
          DISABLE_TURBOPACK_DISK_CACHE: "1",
          ...convex(url),
          ...routes,
        },
      });
      const run = {
        id,
        port,
        pid: child.pid,
        group: box.group,
        guard: box.guard,
        connections: new Set(),
      };
      current = run;
      child.once("error", () => retire(run));
      child.once("exit", () => retire(run));
      run.watch = setInterval(() => {
        try {
          let kib = 0;
          for (const { pid } of tree(run)) {
            try {
              const status = fs.readFileSync("/proc/" + pid + "/status", "utf8");
              kib += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
          if (kib > limitMiB * 1024) retire(run);
        } catch {
          retire(run);
        }
      }, 1000);
      run.ready = ready(run)
        .catch(() => false)
        .then((ok) => {
          run.listening = ok;
          if (!ok) retire(run);
          return ok;
        });
    }
    const run = current;
    clearTimeout(run.idle);
    run.idle = setTimeout(() => retire(run), idleMs);
    return run;
  }

  async function control(argv) {
    if (!Array.isArray(argv) || closing) throw Error();
    const [verb, ...args] = argv;
    if (verb === "select") {
      const next = select(args);
      if (current?.stopping || JSON.stringify(next) !== JSON.stringify(target)) await evict();
      target = next;
    } else if (!args.length && (verb === "stop" || verb === "evict")) {
      await evict();
      if (verb === "stop") target = undefined;
    } else if (verb !== "status" || args.length) throw Error();
    return {
      dir: target?.dir ?? null,
      mode: target?.mode ?? null,
      pid: current?.pid ?? null,
      running: !!current,
      limitMiB: target?.limitMiB ?? null,
      guard: current?.guard ?? null,
    };
  }

  const local = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    let message = "";
    socket.setEncoding("utf8").on("data", (part) => {
      message += part;
      if (message.length > 8192) socket.destroy();
    });
    socket.on("end", () => {
      void serial(() => control(JSON.parse(message))).then(
        (result) => socket.end(JSON.stringify(result)),
        () => socket.end("{}"),
      );
    });
  });

  const server = http.createServer(async (req, res) => {
    req.on("error", () => res.destroy());
    try {
      const run = await serial(wake);
      if (!(await run.ready) || run.stopping || res.destroyed) throw Error();
      const up = http.request(
        {
          host: loopback,
          port: run.port,
          method: req.method,
          path: req.url,
          headers: req.headers,
          agent: false,
        },
        (response) => {
          res.writeHead(response.statusCode, response.headers);
          response.on("error", () => res.destroy()).pipe(res);
        },
      );
      run.connections.add(up);
      up.on("close", () => run.connections.delete(up));
      up.on("error", () => unavailable(res));
      res.on("close", () => up.destroy());
      req.pipe(up);
    } catch {
      unavailable(res);
    }
  });
  server.on("upgrade", (req, socket, head) => {
    // A stale tab can reconnect HMR forever. Only ordinary HTTP wakes or extends the lease.
    const run = current;
    if (!run?.listening || run.stopping || req.headers.upgrade?.toLowerCase() !== "websocket")
      return socket.destroy();
    const upstream = net.connect(run.port, loopback, () => {
      const lines = [req.method + " " + req.url + " HTTP/1.1"];
      for (const [key, value] of Object.entries(req.headers)) lines.push(key + ": " + value);
      upstream.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    run.connections.add(socket);
    upstream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
    socket
      .on("error", () => upstream.destroy())
      .on("close", () => {
        run.connections.delete(socket);
        upstream.destroy();
      });
  });

  fs.mkdirSync(state, { mode: 0o700, recursive: true });
  const info = fs.lstatSync(state);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw Error();
  // Acquire the public port before reclaiming the previous instance's socket and descendants.
  const bound = await listen(server, port, host);
  if (fs.existsSync(receipt)) {
    const id = fs.readFileSync(receipt, "utf8");
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error();
    await drain({ id });
  }
  fs.rmSync(socketPath, { force: true });
  await listen(local, socketPath);
  fs.chmodSync(socketPath, 0o600);
  function shutdown() {
    closing = true;
    void serial(() => evict())
      .catch(() => {
        process.exitCode = 1;
      })
      .finally(() => {
        local.close();
        server.close();
        server.closeAllConnections();
      });
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return bound;
}

function unavailable(res) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(503, { "cache-control": "no-store" }).end("Preview unavailable\n");
}

async function main(args) {
  if (args.length === 1 && args[0] === "serve")
    return serve({ port: process.env.DEV_PROXY_PORT === "3411" ? 3411 : 3401 });
  const client = net.connect(socketPath);
  client.setTimeout(12_000, () => client.destroy());
  client.end(JSON.stringify(args));
  let message = "";
  for await (const chunk of client.setEncoding("utf8")) message += chunk;
  if (typeof JSON.parse(message).running !== "boolean") throw Error();
  console.log(message);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(() => {
    console.error("dev-proxy: command failed");
    process.exit(1);
  });
}
