#!/usr/bin/env node
// A dependency-free T3 stdio tool server and CLI. The client runs where the
// sender's files live. Only a short address and proof travel in the POST.
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join, basename, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

const home = homedir();
const random = () => randomBytes(24).toString("hex");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const common = {
  threadId: {
    type: "string",
    description:
      "Your own thread ID from orchestrator_capabilities.parentThreadId. Omit when T3CODE_THREAD_ID is set.",
  },
};
const to = {
  type: "string",
  description:
    "Exact t3-thread://v2/<environmentId>/<threadId> link of the recipient. Preserve percent escapes.",
};
const message = { type: "string", maxLength: 12000 };
const files = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  maxItems: 10,
  description: "Absolute paths to selected local workspace files. Never share secrets.",
};
const tools = [
  {
    name: "thread_send",
    description:
      "Queue an internal message to an existing T3 thread on Fly 1 or an Office Sprite. Use this when native links run the other way. Pass your own threadId. Optional local files. Never for approval or Slack delivery.",
    inputSchema: {
      type: "object",
      properties: { ...common, to, message, files },
      required: ["to", "message"],
    },
  },
  {
    name: "thread_share_files",
    description:
      "Share selected local files with another T3 thread via its link. The recipient gets a thread_receive reference per file, valid for 24 hours. 50 MiB each, 100 MiB total.",
    inputSchema: {
      type: "object",
      properties: { ...common, to, message, files },
      required: ["to", "files"],
    },
  },
  {
    name: "thread_receive",
    description:
      "Retrieve an incoming Slack or thread file into a private local folder. Supply the file reference from your message and your own threadId. Returns the path. Do not execute received files.",
    inputSchema: {
      type: "object",
      properties: { ...common, file: { type: "string" } },
      required: ["file"],
    },
  },
];
async function transfer(name, args) {
  const check = name === "check";
  const thread = process.env.T3CODE_THREAD_ID || args.threadId || (check ? "check" : undefined);
  if (!thread || (args.threadId && thread !== args.threadId))
    throw Error("Supply your current T3 threadId (orchestrator_capabilities.parentThreadId).");
  const environment = (await fs.readFile(join(home, ".t3/userdata/environment-id"), "utf8")).trim();
  const token = (await fs.readFile(join(home, ".config/chat-bridge/tools-token"), "utf8")).trim();
  const endpoint = "https://t3-cliproxy.fly.dev:8789/mcp/thread-mail";
  const action = check ? "check" : name === "thread_receive" ? "receive" : "send";
  const id = random(),
    proof = random();
  const root = join(home, "work/.thread-mail"),
    dir = join(root, id);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(root)) !== root) throw Error("Unsafe outbox.");
  await fs.mkdir(dir, { mode: 0o700 });
  try {
    const request = {
      thread,
      action,
      proof,
      time: Date.now(),
      to: args.to,
      message: args.message ?? "",
      file: args.file,
      files: [],
    };
    const paths = args.files ?? [];
    if (
      !Array.isArray(paths) ||
      paths.length > 10 ||
      (!check && !tools.some((t) => t.name === name))
    )
      throw Error("Invalid operation or file count.");
    let total = 0;
    for (const path of paths) {
      const resolved = await fs.realpath(resolve(path));
      if (
        !["work", ".t3/worktrees", ".t3/scratch", "artifacts"].some((d) =>
          resolved.startsWith(join(home, d) + sep),
        ) ||
        /(?:^|\/)(?:\.git|\.env[^/]*|\.ssh|\.thread-mail|[^/]*\.(?:pem|key|p12|jks|keystore))(?:\/|$)/i.test(
          resolved,
        )
      )
        throw Error("Choose a shareable file under work, a T3 checkout, scratch or artifacts.");
      const info = await fs.stat(resolved);
      if (
        !info.isFile() ||
        !info.size ||
        info.size > 50 * 1024 ** 2 ||
        (total += info.size) > 100 * 1024 ** 2
      )
        throw Error("Require nonempty files up to 50 MiB each and 100 MiB total.");
      const bytes = await fs.readFile(resolved);
      if (bytes.length !== info.size) throw Error("File changed during staging.");
      await fs.writeFile(join(dir, String(request.files.length)), bytes, {
        flag: "wx",
        mode: 0o600,
      });
      request.files.push({ name: basename(resolved), size: bytes.length, sha256: hash(bytes) });
    }
    await fs.writeFile(join(dir, "request"), JSON.stringify(request), { flag: "wx", mode: 0o600 });
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(150000),
      body: JSON.stringify({ id, environment, proof }),
    });
    if (!response.ok)
      throw Error("Bridge HTTP " + response.status + " " + (await response.text()).slice(0, 180));
    if (action !== "receive") return JSON.stringify(await response.json());
    const filename = basename(decodeURIComponent(response.headers.get("x-file-name") || "file"));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      !filename ||
      filename === "." ||
      filename === ".." ||
      hash(bytes) !== response.headers.get("x-file-sha256")
    )
      throw Error("File verification failed.");
    const inbox = join(home, ".cache/thread-mail");
    await fs.mkdir(inbox, { recursive: true, mode: 0o700 });
    const dest = join(await fs.mkdtemp(join(inbox, "received-")), filename);
    await fs.writeFile(dest, bytes, { flag: "wx", mode: 0o600 });
    return dest;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
async function respond(line) {
  let id;
  try {
    const rpc = JSON.parse(line);
    id = rpc.id;
    if (id === undefined) return;
    let result;
    if (rpc.method === "initialize")
      result = {
        protocolVersion: rpc.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "thread-mail", version: "1.0.0" },
      };
    else if (rpc.method === "ping") result = {};
    else if (rpc.method === "tools/list") result = { tools };
    else if (rpc.method === "tools/call") {
      try {
        result = {
          content: [
            { type: "text", text: await transfer(rpc.params.name, rpc.params.arguments ?? {}) },
          ],
        };
      } catch (error) {
        result = { isError: true, content: [{ type: "text", text: error.message }] };
      }
    } else throw Error("Method not found");
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  } catch {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32601, message: "Unsupported request" },
      }),
    );
  }
}
const [action, address, body, ...paths] = process.argv.slice(2);
if (action === "--stdio") {
  createInterface({ input: process.stdin }).on("line", (line) => void respond(line));
} else {
  try {
    if (action === "check") console.log(await transfer("check", {}));
    else if (action === "send" && address && body)
      console.log(await transfer("thread_send", { to: address, message: body, files: paths }));
    else if (action === "receive" && address)
      console.log(await transfer("thread_receive", { file: address }));
    else
      throw Error(
        "thread-mail send 't3-thread://v2/…/…' 'message' [files...] or thread-mail receive FILE_ID",
      );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
