// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- A standalone Node service.
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readMachineFile, type MachineFiles } from "./machineFiles.ts";
import { type Address, type AgentChat, Refusal, requireThat } from "./agentChat.ts";
import type { T3Tools } from "./t3Client.ts";

const FILE_LIMIT = 50 * 1024 * 1024;
const TTL = 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{48}$/;
const THREAD = /^[\w.:%-]{1,300}$/;
const MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const nonce = () => randomBytes(24).toString("hex");

type Recipient = { environment: string; thread?: string; chat?: string; returning?: boolean };
type Thread = {
  threadId: string;
  archived: boolean;
  runtimeMode: string;
  interactionMode: string;
  activeRunId: string | null;
};
interface Options {
  home: string;
  machines: () => Readonly<Record<string, MachineFiles>>;
  t3: T3Tools;
  dir: string;
  boundThread: (chat: string) => string | undefined;
  outbox?: string;
  agents?: AgentChat | undefined;
}
function safeName(name: string) {
  return (
    name
      .normalize("NFKC")
      .replace(/[^a-zA-Z0-9._ -]/g, "_")
      .replace(/^[ .]+/, "")
      .slice(-160) || "file"
  );
}
export class ThreadMail {
  private readonly opts: Options;
  private readonly sending = new Set<string>();
  constructor(opts: Options) {
    this.opts = opts;
  }

  // No client-selected URL, root, or source path. A caller has to stage a fresh
  // manifest on its own machine, even if it knows the shared bridge bearer.
  private async read(environment: string, id: string, part: string, limit: number) {
    requireThat(
      typeof id === "string" && ID.test(id) && typeof environment === "string",
      "Invalid envelope.",
    );
    const path = id + "/" + part;
    if (environment === this.opts.home) {
      const root = this.opts.outbox ?? join(homedir(), "work", ".thread-mail");
      const file = join(root, path);
      requireThat((await fs.realpath(file)) === file, "Invalid staged path.");
      const stat = await fs.stat(file);
      requireThat(stat.isFile() && stat.size <= limit, "Bad staged file.");
      return fs.readFile(file);
    }
    const machines = this.opts.machines();
    requireThat(Object.hasOwn(machines, environment), "Unknown source machine.");
    return (
      await readMachineFile(
        machines[environment]!,
        ["/home/sprite/work/.thread-mail"],
        { path },
        limit,
      )
    ).data;
  }

  private async thread({ environment, thread }: Address) {
    requireThat(
      typeof thread === "string" &&
        THREAD.test(thread) &&
        typeof environment === "string" &&
        (environment === this.opts.home || Object.hasOwn(this.opts.machines(), environment)),
      "Unknown machine or invalid thread.",
    );
    const result = await this.opts.t3.call<{ thread: Thread }>(
      "t3_thread_read",
      { threadId: thread, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
      this.route(environment),
    );
    requireThat(
      result.thread.threadId === thread && !result.thread.archived,
      "Thread unavailable or archived.",
    );
    return result.thread;
  }
  private route(environment: string) {
    return environment === this.opts.home ? {} : { environmentId: environment };
  }

  get pickupTool() {
    return this.opts.agents ? "chat_receive" : "thread_receive";
  }

  async sweep() {
    await fs.mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    for (const id of await fs.readdir(this.opts.dir)) {
      if (!ID.test(id)) continue;
      const path = join(this.opts.dir, id);
      const stat = await fs.stat(path).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > TTL)
        await fs.rm(path, { recursive: true, force: true });
    }
  }

  async stage(to: Recipient, name: string, bytes: Uint8Array) {
    requireThat(bytes.length > 0 && bytes.length <= FILE_LIMIT, "File empty or over 50 MiB.");
    requireThat(
      to.environment === this.opts.home || Object.hasOwn(this.opts.machines(), to.environment),
      "Unknown destination.",
    );
    const id = nonce();
    const dest = join(this.opts.dir, id);
    const disk = await fs.statfs(this.opts.dir);
    requireThat(disk.bavail * disk.bsize > bytes.length + 1024 ** 3, "Insufficient bridge space.");
    await fs.mkdir(dest, { mode: 0o700 });
    const meta = { to, name: safeName(name), sha256: sha(bytes), expires: Date.now() + TTL };
    await fs.writeFile(join(dest, "bytes"), bytes, { mode: 0o600, flag: "wx" });
    await fs.writeFile(join(dest, "meta"), JSON.stringify(meta), { mode: 0o600, flag: "wx" });
    return id;
  }

  private async receive(from: Address, id: string) {
    requireThat(typeof id === "string" && ID.test(id), "Invalid file reference.");
    const dest = join(this.opts.dir, id);
    const meta = JSON.parse(await fs.readFile(join(dest, "meta"), "utf8"));
    const to: Recipient = meta.to;
    requireThat(
      meta.expires > Date.now() &&
        to.environment === from.environment &&
        (to.thread ??
          (to.chat &&
            (to.chat.startsWith("agent_")
              ? this.opts.agents?.recipient(to.chat, to.returning)
              : this.opts.boundThread(to.chat)))) === from.thread,
      "File expired or addressed to a different thread.",
    );
    const data = await fs.readFile(join(dest, "bytes"));
    requireThat(sha(data) === meta.sha256, "File integrity check failed.");
    return { data, name: meta.name, digest: meta.sha256 };
  }

  private async files(
    environment: string,
    id: string,
    files: Array<{ name: string; size: number; sha256: string }>,
    to: Recipient,
    tool: string,
  ) {
    const lines: string[] = [];
    let total = 0;
    for (const [index, file] of files.entries()) {
      requireThat(
        typeof file.name === "string" &&
          Number.isSafeInteger(file.size) &&
          file.size > 0 &&
          file.size <= FILE_LIMIT &&
          (total += file.size) <= 100 * 1024 * 1024,
        "Invalid file or over 100 MiB total.",
      );
      const data = await this.read(environment, id, String(index), file.size);
      requireThat(data.length === file.size && sha(data) === file.sha256, "Source file changed.");
      const ref = await this.stage(to, file.name, data);
      lines.push(`${safeName(file.name)} · ${tool} ${ref}`);
    }
    return lines;
  }

  async deliver(environment: string, id: string, proof: string) {
    const bytes = await this.read(environment, id, "request", 100_000);
    const req = JSON.parse(bytes.toString("utf8"));
    requireThat(
      typeof proof === "string" &&
        ID.test(proof) &&
        req.proof === proof &&
        Number.isSafeInteger(req.time) &&
        Math.abs(Date.now() - req.time) < 300_000,
      "Invalid or stale envelope.",
    );
    if (req.action === "check") return { delivery: "verified", messageId: id };
    const from: Address = { environment, thread: req.thread };
    const source = await this.thread(from);
    requireThat(source.activeRunId, "The sending thread must be running.");
    if (["chat_start", "chat_post", "chat_resolve"].includes(req.action)) {
      requireThat(
        this.opts.agents &&
          source.interactionMode === "default" &&
          MODES.includes(source.runtimeMode),
        "Agent conversations unavailable.",
      );
      return this.opts.agents.accept(from, req, (to) =>
        this.files(environment, id, req.files, to, "chat_receive"),
      );
    }
    if (req.action === "receive") return this.receive(from, req.file);
    requireThat(req.action === "send" && typeof req.to === "string", "Expected send or receive.");
    const match = /^t3-thread:\/\/v2\/([\w-]{1,100})\/([\w.:%-]{1,300})$/.exec(req.to);
    requireThat(match, "Use a complete T3 thread link.");
    const to = { environment: match[1]!, thread: match[2]! };
    requireThat(
      to.environment !== environment || to.thread !== from.thread,
      "Cannot message yourself.",
    );
    const target = await this.thread(to);
    const rank = MODES.indexOf(target.runtimeMode);
    requireThat(
      rank >= 0 &&
        MODES.indexOf(source.runtimeMode) >= rank &&
        (source.interactionMode === "default" || target.interactionMode === "plan"),
      "Target has broader permissions.",
    );
    requireThat(
      typeof req.message === "string" &&
        req.message.length <= 12000 &&
        Array.isArray(req.files) &&
        req.files.length <= 10 &&
        (req.message.trim() || req.files.length),
      "Send text (up to 12000 characters) or up to ten files.",
    );
    requireThat(!this.sending.has(id), "This send is already running.");
    this.sending.add(id);
    try {
      const lines = [`[Sender](t3-thread://v2/${environment}/${from.thread})`];
      if (req.message.trim()) lines.push(req.message);
      lines.push(...(await this.files(environment, id, req.files, to, this.pickupTool)));
      const sent = await this.opts.t3.call<{ delivery: string; messageId: string }>(
        "t3_thread_send",
        {
          threadId: to.thread,
          mode: "queue",
          clientRequestId: "thread-mail-" + id,
          message: lines.join("\n\n"),
        },
        this.route(to.environment),
      );
      return { delivery: sent.delivery, messageId: sent.messageId };
    } finally {
      this.sending.delete(id);
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("cache-control", "no-store");
    try {
      requireThat(
        request.method === "POST" && request.headers["content-type"] === "application/json",
        "JSON POST required.",
      );
      let payload = "";
      for await (const chunk of request) {
        payload += chunk;
        requireThat(payload.length <= 512, "Request too large.");
      }
      const { environment, id, proof } = JSON.parse(payload);
      const result = await this.deliver(environment, id, proof);
      if ("data" in result && "name" in result && "digest" in result) {
        response
          .writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": result.data.length,
            "x-file-name": encodeURIComponent(result.name),
            "x-file-sha256": result.digest,
          })
          .end(result.data);
      } else
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      response
        .writeHead(400, { "content-type": "text/plain" })
        .end(
          error instanceof Refusal
            ? error.message
            : "Delivery failed. Check the thread link, machine connectivity and file expiry.",
        );
    }
  }
}
