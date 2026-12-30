import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { inspector } from "@vercel/board/inspect";

const browser = "inspector";
const url = "https://board.invalid/api";

// Only channel IDs from the operator's public channel directory can become names.
export function routing({ environmentId, machines, inspector: cfg }) {
  const hosts = new Map(machines.map((m) => [m.environmentId, m.name]));
  hosts.set(environmentId, cfg.machine);
  for (const name of hosts.values()) {
    if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(name) || name === browser)
      throw Error("Invalid Board machine name");
  }
  const channels = new Set(Object.values(cfg.channels));
  channels.add(cfg.fallback);
  const bridge = cfg.bridge && new NodeSqlite.DatabaseSync(cfg.bridge, { readOnly: true });
  const binding = bridge?.prepare(`
    SELECT DISTINCT channel_id FROM binding LEFT JOIN thread_environment USING(thread_id)
    WHERE thread_id=? AND COALESCE(environment_id,?)=? AND muted=0 LIMIT 2`);
  return {
    channels,
    close: () => bridge?.close(),
    machine: (env) => hosts.get(env) ?? "unknown-host",
    channel(w) {
      const rows = binding?.all(w.thread, environmentId, w.env);
      if (rows?.length === 1 && Object.hasOwn(cfg.channels, rows[0].channel_id))
        return cfg.channels[rows[0].channel_id];
      for (const [prefix, channel] of Object.entries(cfg.routes ?? {})) {
        if (
          channels.has(channel) &&
          w.scopes.some((s) => s === prefix || s.startsWith(prefix + "/"))
        )
          return channel;
      }
      return cfg.fallback;
    },
  };
}

export function sharedBoard(dir, config) {
  const routes = routing(config);
  const backend = local({ dir: NodePath.join(dir, "shared") });
  // This fetch handler is only called in-process. Never pass browser headers through.
  const team = board({
    backend,
    url,
    basePath: "/api",
    authenticate({ headers }) {
      const handle = headers.get("x-actor");
      return handle && { id: "t3:user:" + handle, kind: "person", handle };
    },
  });
  async function create(w) {
    const response = await team.fetch(
      new Request(url + "/tasks", {
        method: "POST",
        headers: { "x-actor": w.machine, "content-type": "application/json" },
        body: JSON.stringify({ id: w.generation, channel: w.channel, text: w.title, noSync: true }),
      }),
    );
    if (!response.ok) throw Error("Could not register shared task");
    return (await response.json()).task.id;
  }
  const denied = () =>
    Response.json(
      {
        error: {
          code: "forbidden",
          message: "Only the owning T3 thread can change its reservation.",
        },
      },
      { status: 403 },
    );
  async function request(path, { as, method, headers, body, signal }) {
    const route = path.split("?")[0];
    if (!/^\/[a-zA-Z0-9_/-]*$/.test(route)) return denied();
    if (method !== "GET" && method !== "HEAD") {
      const action =
        /^\/tasks\/(\d+)\/(claim|renew|release|complete|fail|block|unblock|cancel|assign|needs|reopen)$/.exec(
          route,
        );
      if (method !== "POST") return denied();
      if (action) {
        const { message } = await team.thread(action[1]);
        if (message.task?.owner !== "t3:user:" + browser) return denied();
      } else if (
        !/^\/(channels|tasks|messages|messages\/\d+\/(edit|delete|labels|reactions|typing))$/.test(
          route,
        )
      )
        return denied();
    }
    const forwarded = new Headers(headers);
    forwarded.set("x-actor", browser);
    forwarded.set("x-board-can", "*=read,post,react,label");
    if (as) forwarded.set("x-board-profile", typeof as === "string" ? as : as.name);
    return team.fetch(new Request(url + path, { method, headers: forwarded, body, signal }));
  }
  const inspect = inspector({ board: { me: () => team.me(), request }, basePath: "" });
  return {
    routes,
    create,
    inspect,
    team,
    async inbox() {
      const { tasks } = await team.tasks.list({
        owner: "t3:user:" + browser,
        state: "open",
        limit: 100,
      });
      return tasks.map(({ message: m }) => ({
        channel: m.channel,
        title: m.text.slice(0, 180),
        state: m.task.state,
        task: m.id,
      }));
    },
    async seed() {
      for (const channel of routes.channels) await team.createChannel(channel);
    },
    async close() {
      routes.close();
      await backend.close();
    },
  };
}

// Terminate TLS at a trusted proxy. Pin the public origin for the SDK's CSRF checks.
export function serveInspector({ host, port, origin, passwordFile }, inspect) {
  if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw Error("Expected a public HTTPS origin");
  const password = NodeFS.readFileSync(passwordFile, "utf8").trim();
  if (password.length < 16) throw Error("Inspector needs a strong password");
  const digest = (s) => NodeCrypto.createHash("sha256").update(s).digest();
  const expected = digest("Basic " + Buffer.from("board:" + password).toString("base64"));
  const server = NodeHttp.createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (!NodeCrypto.timingSafeEqual(expected, digest(req.headers.authorization ?? "")))
      return res
        .writeHead(401, { "www-authenticate": 'Basic realm="Board", charset="UTF-8"' })
        .end();
    if (req.url === "/") return res.writeHead(302, { location: "/tasks?state=all" }).end();
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
      if (!req.url.startsWith("/")) return res.writeHead(400).end();
      const headers = new Headers(req.headers);
      headers.delete("authorization");
      const response = await inspect(
        new Request(origin + req.url, {
          headers,
          method: req.method,
          signal: controller.signal,
          ...(["GET", "HEAD"].includes(req.method) ? {} : { body: req, duplex: "half" }),
        }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      NodeStream.Readable.fromWeb(response.body)
        .on("error", () => res.destroy())
        .pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    }
  });
  if (!host) throw Error("Expected a private bind address");
  return server.listen(port, host);
}
