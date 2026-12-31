// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Plain Node fixtures.
import { rejects } from "node:assert/strict";
import { assert, it } from "vite-plus/test";
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentChat } from "./agentChat.ts";
import { BridgeStore, openDatabase } from "./store.ts";
import { ThreadMail } from "./threadMail.ts";
import { T3Threads } from "./threads.ts";
import type { T3Tools } from "./t3Client.ts";

const id = "a".repeat(48),
  proof = "b".repeat(48);
const data = Buffer.from([7, 42, 0, 99]);
const file = {
  name: "clip.mp4",
  size: data.length,
  sha256: createHash("sha256").update(data).digest("hex"),
};
async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "thread-mail-"));
  const inbox = join(root, "in"),
    outbox = join(root, "out");
  await fs.mkdir(join(outbox, id), { recursive: true });
  const calls: { tool: string; args: Record<string, unknown>; environment?: string | undefined }[] =
    [];
  const options = { sourceMode: "full-access", active: true, archived: false };
  const t3: T3Tools = {
    upload: async () => {
      throw Error("unexpected upload");
    },
    call: async <T>(
      tool: string,
      args: Record<string, unknown>,
      o?: { environmentId?: string | undefined },
    ) => {
      calls.push({ tool, args, environment: o?.environmentId });
      if (tool === "t3_thread_read")
        return {
          thread: {
            threadId: args.threadId,
            activeRunId: options.active ? "run" : null,
            archived: options.archived,
            runtimeMode: args.threadId === "source" ? options.sourceMode : "full-access",
            interactionMode: "default",
          },
        } as T;
      return { delivery: "queued", messageId: "sent" } as T;
    },
  };
  const mail = new ThreadMail({
    t3,
    home: "fly",
    machines: () => ({ sprite: { fileUrl: "https://example.invalid", keyFile: "none" } }),
    dir: inbox,
    outbox,
    boundThread: (key) => (key === "chat" ? "source" : undefined),
  });
  await mail.sweep();
  const send = async (args: Record<string, unknown> = {}, pass = proof) => {
    await fs.writeFile(
      join(outbox, id, "request"),
      JSON.stringify({
        proof,
        time: Date.now(),
        thread: "source",
        action: "send",
        to: "t3-thread://v2/sprite/mcp:launch:foo%3Abar",
        message: "hello",
        files: [],
        ...args,
      }),
    );
    return mail.deliver("fly", id, pass);
  };
  return {
    send,
    mail,
    calls,
    options,
    t3,
    inbox,
    outbox,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}
it("queues with source address, preserves opaque IDs and sends no chat post", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.send(), { delivery: "queued", messageId: "sent" });
    const sent = f.calls.at(-1)!;
    assert.equal(sent.tool, "t3_thread_send");
    assert.equal(sent.environment, "sprite");
    assert.equal(sent.args.mode, "queue");
    assert.equal(sent.args.threadId, "mcp:launch:foo%3Abar");
    assert.equal(sent.args.message, "[Sender](t3-thread://v2/fly/source)\n\nhello");
    const thread = "thread:delegated-task:fix%3Amail";
    const message = "First line\n\nSecond line";
    await f.send({ thread, to: "t3-thread://v2/fly/target", message });
    const local = f.calls.at(-1)!;
    assert.isUndefined(local.environment);
    assert.equal(local.args.message, `[Sender](t3-thread://v2/fly/${thread})\n\n${message}`);
    assert.notInclude(String(sent.args.message), proof);
  } finally {
    await f.cleanup();
  }
});
it("rejects invalid proof, stale, unknown, self, archived, idle and elevated sends", async () => {
  const f = await fixture();
  try {
    await rejects(f.send({}, id), /stale/);
    await rejects(f.send({ time: 0 }), /stale/);
    await rejects(f.send({ to: "t3-thread://v2/unknown/test" }), /Unknown/);
    await rejects(f.send({ to: "t3-thread://v2/fly/source" }), /yourself/);
    f.options.archived = true;
    await rejects(f.send(), /archived/);
    f.options.archived = false;
    f.options.active = false;
    await rejects(f.send(), /running/);
    f.options.active = true;
    f.options.sourceMode = "approval-required";
    await rejects(f.send(), /broader/);
    assert.isFalse(f.calls.some((c) => c.tool === "t3_thread_send"));
  } finally {
    await f.cleanup();
  }
});
it("stages bytes only for the named destination and checks integrity in both directions", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(join(f.outbox, id, "0"), data);
    await rejects(f.send({ files: [{ ...file, sha256: "bad" }] }), /changed/);
    await f.send({ files: [file], message: "", to: "t3-thread://v2/fly/target" });
    const ref = (await fs.readdir(f.inbox))[0]!;
    assert.equal(
      f.calls.at(-1)?.args.message,
      `[Sender](t3-thread://v2/fly/source)\n\nclip.mp4 · thread_receive ${ref}`,
    );
    await rejects(f.send({ action: "receive", file: ref }), /different thread/);
    const get = () => f.send({ thread: "target", action: "receive", file: ref });
    const result = await get();
    assert.deepEqual("data" in result ? result.data : null, data);
    await fs.writeFile(join(f.inbox, ref, "bytes"), "corrupted");
    await rejects(get(), /integrity/);
    await fs.utimes(join(f.inbox, ref), 0, 0);
    await f.mail.sweep();
    assert.deepEqual(await fs.readdir(f.inbox), []);
  } finally {
    await f.cleanup();
  }
});
it("resolves first-turn attachments only after the chat binding and never forwards them to T3", async () => {
  const f = await fixture();
  try {
    const threads = new T3Threads(f.t3, {}, () => {}, undefined, f.mail);
    const imported = await threads.importFiles(
      [
        {
          name: "image.png",
          sizeBytes: data.length,
          mimeType: "image/png",
          fetch: async () => data,
        },
      ],
      "fly",
      { chat: "chat" },
    );
    assert.deepEqual(imported.attachments, []);
    assert.deepEqual(imported.skipped, []);
    const ref = imported.pickups![0]!.match(/file ([a-f0-9]{48})/)![1]!;
    const result = await f.send({ action: "receive", file: ref });
    assert.deepEqual("data" in result ? result.data : null, data);
    await rejects(f.send({ thread: "other", action: "receive", file: ref }), /different thread/);
  } finally {
    await f.cleanup();
  }
});
it("does not download oversized files or fail the turn when a chat fetch fails", async () => {
  const f = await fixture();
  try {
    const threads = new T3Threads(f.t3, {}, () => {}, undefined, f.mail);
    let calls = 0;
    const bad = {
      name: "bad",
      mimeType: undefined,
      sizeBytes: 1,
      fetch: async () => {
        calls++;
        throw Error("no");
      },
    };
    const result = await threads.importFiles(
      [bad, { ...bad, sizeBytes: 60 * 1024 ** 2 }],
      "sprite",
      { thread: "target" },
    );
    assert.equal(calls, 1);
    assert.equal(result.skipped.length, 2);
    assert.deepEqual(result.pickups, []);
  } finally {
    await f.cleanup();
  }
});

it("rejects an existing return file after the personal machine is reassigned", async () => {
  const f = await fixture();
  try {
    const entry = { userId: "UTEST", projectId: "project", environmentId: "sprite" };
    const store = new BridgeStore(openDatabase(":memory:"));
    const agents = new AgentChat({
      store,
      home: "fly",
      t3: f.t3,
      directory: () => [entry],
      configured: (id) => id === "sprite",
      allowed: async () => true,
      reviewRefusal: () => undefined,
      wake: () => {},
      log: () => {},
      notify: async () => "",
    });
    const mail = new ThreadMail({
      agents,
      home: "fly",
      t3: f.t3,
      machines: () => ({ sprite: { fileUrl: "https://example.invalid", keyFile: "none" } }),
      dir: f.inbox,
      outbox: f.outbox,
      boundThread: () => undefined,
    });
    const key = "agent_" + "c".repeat(48);
    store.setMeta(
      "agent:" + key,
      JSON.stringify({
        key,
        origin: { environment: "fly", thread: "source" },
        originOwner: null,
        owner: "UTEST",
        environment: "sprite",
        project: "project",
        recipient: "private",
      }),
    );
    const ref = await agents.accept(
      { environment: "sprite", thread: "private" },
      { action: "chat_post", chatKey: key, message: "test", files: [file], requestId: "return" },
      async (to) => [await mail.stage(to, "file", data)],
    );
    if (!("messageId" in ref)) throw Error("Missing reply");
    const result = await agents.accept(
      { environment: "fly", thread: "source" },
      { action: "chat_resolve", chatKey: key, messageId: ref.messageId },
      async () => [],
    );
    if (!("untrusted" in result) || !result.untrusted) throw Error("Missing file");
    await fs.writeFile(
      join(f.outbox, id, "request"),
      JSON.stringify({
        proof,
        time: Date.now(),
        thread: "source",
        action: "receive",
        file: result.untrusted.files[0],
      }),
    );
    const pickup = () => mail.deliver("fly", id, proof);
    const received = await pickup();
    assert.deepEqual("data" in received && received.data, data);
    entry.userId = "UOTHER";
    await rejects(pickup(), /assignment changed/);
  } finally {
    await f.cleanup();
  }
});
