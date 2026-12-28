// Sprites passes requests to the service as http://relay.sprites.dev. T3 builds its own address
// from the Host header, so restore the public host and scheme before T3 sees the request.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
const PUBLIC_HOST = process.env.PUBLIC_HOST;
const TARGET_PORT = Number(process.env.TARGET_PORT ?? 8081);
const HOME = process.env.HOME;
const fix = (headers) => ({
  ...headers,
  host: PUBLIC_HOST,
  "x-forwarded-proto": "https",
  "x-forwarded-host": PUBLIC_HOST,
});
const server = NodeHttp.createServer((req, res) => {
  if (req.url && req.url.startsWith("/__oneshot/")) {
    // One-time drop: a POST to the nonce path saves its body as the setup bundle, then the nonce is gone.
    let nonce = "";
    try {
      nonce = NodeFS.readFileSync(HOME + "/.oneshot-nonce", "utf8").trim();
    } catch {}
    if (nonce !== "" && req.method === "POST" && req.url === "/__oneshot/" + nonce) {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size <= 20_000_000) chunks.push(c);
      });
      req.on("end", () => {
        if (size === 0 || size > 20_000_000) {
          res.writeHead(400);
          res.end("bad body");
          return;
        }
        NodeFS.rmSync(HOME + "/.oneshot-nonce");
        NodeFS.mkdirSync(HOME + "/.drop", { recursive: true, mode: 0o700 });
        NodeFS.writeFileSync(HOME + "/.drop/bundle.tgz", Buffer.concat(chunks), { mode: 0o600 });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("saved " + size + " bytes; the install service picks it up");
      });
    } else {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  if (req.url && req.url.startsWith("/__status/")) {
    // The last lines of the install log, for whoever holds the hold key.
    let key = "";
    try {
      key = NodeFS.readFileSync(HOME + "/.hold-key", "utf8").trim();
    } catch {}
    if (key === "" || req.url !== "/__status/" + key) {
      res.writeHead(404);
      res.end();
      return;
    }
    let log = "";
    try {
      log = NodeFS.readFileSync(HOME + "/install.log", "utf8");
    } catch {}
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(log.split("\n").slice(-12).join("\n"));
    return;
  }
  if (req.url && req.url.startsWith("/__pair/")) {
    // A short-lived pairing code and this Sprite's project id, for whoever holds the hold key:
    // the main machine links the Sprite with them, with no one-off command in between.
    let key = "";
    try {
      key = NodeFS.readFileSync(HOME + "/.hold-key", "utf8").trim();
    } catch {}
    if (key === "" || req.url !== "/__pair/" + key) {
      res.writeHead(404);
      res.end();
      return;
    }
    NodeChildProcess.execFile(
      "t3",
      [
        "auth",
        "pairing",
        "create",
        "--base-dir",
        HOME + "/.t3",
        "--ttl",
        "3m",
        "--label",
        "main machine",
        "--json",
      ],
      (error, stdout) => {
        if (error) {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(String(JSON.parse(stdout).credential));
      },
    );
    return;
  }
  if (req.url && req.url.startsWith("/__file?")) {
    // A file an agent shares from a thread here, for the chat bridge on the main machine. The
    // caller names the thread's folders and a path in them; nothing outside the worktrees and
    // project checkouts is served, whatever it names.
    let key = "";
    try {
      key = NodeFS.readFileSync(HOME + "/.hold-key", "utf8").trim();
    } catch {}
    if (key === "" || req.headers.authorization !== "Bearer " + key) {
      res.writeHead(404);
      res.end();
      return;
    }
    const query = new URL(req.url, "http://localhost").searchParams;
    const refuse = (status) => {
      res.writeHead(status);
      res.end();
    };
    const real = (p) => {
      try {
        return NodeFS.realpathSync(p);
      } catch {
        return undefined;
      }
    };
    const inside = (root, p) => {
      const r = NodePath.relative(root, p);
      return r !== "" && !r.startsWith("..") && !NodePath.isAbsolute(r);
    };
    const bases = [HOME + "/.t3/worktrees", HOME + "/work"].map(real).filter(Boolean);
    const named = query.getAll("root");
    const roots = named.map(real).filter((r) => r && bases.some((base) => inside(base, r)));
    if (named.length === 0 || roots.length === 0) return refuse(403);
    const target = real(NodePath.resolve(named[0], query.get("path") ?? ""));
    if (!target) return refuse(404);
    if (!roots.some((root) => inside(root, target))) return refuse(403);
    const info = NodeFS.statSync(target);
    if (!info.isFile()) return refuse(400);
    if (info.size > Number(query.get("max") ?? 52428800)) return refuse(413);
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": info.size });
    NodeFS.createReadStream(target).pipe(res);
    return;
  }
  if (req.url && req.url.startsWith("/__hold/")) {
    // A Sprite runs only while a request is open. Holding this one for up to ten minutes keeps a
    // long setup step running; the caller asks again for as long as it needs.
    let key = "";
    try {
      key = NodeFS.readFileSync(HOME + "/.hold-key", "utf8").trim();
    } catch {}
    if (key === "" || req.url !== "/__hold/" + key) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    const beat = setInterval(() => res.write("."), 20_000);
    const done = setTimeout(() => res.end("\n"), 600_000);
    res.on("close", () => {
      clearInterval(beat);
      clearTimeout(done);
    });
    return;
  }
  const upstream = NodeHttp.request(
    {
      host: "127.0.0.1",
      port: TARGET_PORT,
      method: req.method,
      path: req.url,
      headers: fix(req.headers),
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});
server.on("upgrade", (req, socket, head) => {
  const upstream = NodeNet.connect(TARGET_PORT, "127.0.0.1", () => {
    const lines = [req.method + " " + req.url + " HTTP/1.1"];
    for (const [key, value] of Object.entries(fix(req.headers))) lines.push(key + ": " + value);
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
server.listen(Number(process.env.FRONT_PORT ?? 8080), "0.0.0.0");
