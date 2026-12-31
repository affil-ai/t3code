// @effect-diagnostics nodeBuiltinImport:off -- Exercise the installed Node stdio entrypoint.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, it, onTestFinished } from "vite-plus/test";

const threadId = "thread:delegated-task:one%3Atwo";
const chatKey = "agent_" + "a".repeat(48);
const to = "t3-thread://v2/other/thread%3A2";
const file = "b".repeat(48);
const digest = createHash("sha256").update("sample").digest("hex");
const call = (name: string, args: object) => ({
  method: "tools/call",
  params: { name, arguments: args },
});
const list = { method: "tools/list", params: {} };
const tools = [
  "chat_post",
  "chat_status",
  "chat_react",
  "slack_start",
  "linear_start",
  "slack_resolve_thread",
].map((name) => ({
  name,
  description: name,
  inputSchema: {
    type: "object",
    properties:
      name === "chat_post"
        ? { chatKey: { type: "string" }, files: { type: "array" }, kind: { type: "string" } }
        : {},
  },
}));

async function fixture() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "mail-client-")));
  const config = join(home, ".config/chat-bridge");
  const work = join(home, "work");
  const outbox = join(work, ".thread-mail");
  const calls: object[] = [];
  const staged: Record<string, unknown>[] = [];
  const failures: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, "Bearer fixture-only");
      let raw = "";
      for await (const part of request) raw += part;
      const payload = JSON.parse(raw);
      if (request.url === "/mcp/thread-mail") {
        assert.deepEqual(Object.keys(payload).sort(), ["environment", "id", "proof"]);
        assert.equal(payload.environment, "sprite");
        const dir = join(outbox, payload.id);
        const envelope = JSON.parse(await fs.readFile(join(dir, "request"), "utf8"));
        assert.equal(envelope.proof, payload.proof);
        assert.equal(envelope.thread, threadId);
        staged.push(envelope);
        if (envelope.files.length)
          assert.equal(await fs.readFile(join(dir, "0"), "utf8"), "sample");
        if (envelope.action === "receive") {
          response.writeHead(200, { "x-file-name": "report.txt", "x-file-sha256": digest });
          response.end("sample");
        } else response.end(JSON.stringify({ chatKey, delivery: "queued" }));
        return;
      }
      assert.equal(request.url, "/mcp");
      assert.include(request.headers.accept ?? "", "text/event-stream");
      const { id, method, params } = payload;
      if (method === "tools/call") calls.push(params);
      const result =
        method === "initialize"
          ? { instructions: "Use slack_resolve_thread." }
          : method === "tools/list"
            ? { tools }
            : {
                content: [{ type: "text", text: params.name }],
                isError: params.name === "chat_react",
              };
      const reply = JSON.stringify({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        response.writeHead(200, { "content-type": "application/json" }).end(reply);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      response.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
      response.end("event: message\r\ndata: " + reply + "\r\n\r\n");
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  onTestFinished(async () => {
    await server[Symbol.asyncDispose]();
    await fs.rm(home, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test port");
  await fs.mkdir(config, { recursive: true });
  await fs.mkdir(join(home, ".t3/userdata"), { recursive: true });
  await fs.mkdir(work);
  await fs.writeFile(join(work, "sample.txt"), "sample");
  await fs.writeFile(join(home, ".t3/userdata/environment-id"), "sprite");
  await fs.writeFile(join(config, "tools-token"), "fixture-only");
  await fs.writeFile(
    join(config, "thread-mail-url"),
    "http://127.0.0.1:" + address.port + "/mcp/thread-mail",
  );
  async function run(requests: object[], flags = ["--chat"]) {
    const input = requests.map((rpc, id) => JSON.stringify({ jsonrpc: "2.0", id, ...rpc }));
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [join(import.meta.dirname, "thread-mail.mjs"), ...flags],
        { cwd: work, env: { HOME: home, T3CODE_THREAD_ID: threadId }, timeout: 8000 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      child.stdin!.end(input.join("\n") + "\n");
    });
    assert.notInclude(output, "fixture-only");
    const replies = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.lengthOf(replies, requests.length);
    return replies.sort((a, b) => a.id - b.id).map((reply) => reply.result);
  }
  return { run, calls, staged, work, outbox };
}

it("discovers human tools, preserves SSE results and infers Slack routing only off home", async () => {
  const { run, calls, staged } = await fixture();
  const slack = { channel: "U0123", text: "hello" };
  const route = {
    permalink: "https://example.slack.com/archives/C123/p1794278854319499",
    expectedThread: to,
  };
  const post = { chatKey: "human", kind: "answer", fromItemId: "latest", files: [{ path: "a" }] };
  const replies = await run([
    { method: "initialize", params: { protocolVersion: "2025-06-18" } },
    list,
    call("chat_start", {
      destination: { type: "slack", channel: slack.channel },
      text: slack.text,
    }),
    call("chat_start", { destination: { type: "linear", issue: "ENG-1" } }),
    call("chat_resolve", route),
    call("chat_post", post),
    call("chat_status", { chatKey: "human", status: "working" }),
    call("chat_react", { chatKey: "human", messageId: "123", emoji: "eyes" }),
  ]);
  assert.equal(replies[0].instructions, "Use chat_resolve.");
  assert.sameMembers(
    replies[1].tools.map((t: { name: string }) => t.name),
    ["chat_start", "chat_post", "chat_resolve", "chat_receive", "chat_status", "chat_react"],
  );
  assert.deepEqual(replies.at(-1), {
    isError: true,
    content: [{ type: "text", text: "chat_react" }],
  });
  assert.deepInclude(calls, {
    name: "slack_start",
    arguments: { threadId, environmentId: "sprite", ...slack },
  });
  assert.deepInclude(calls, {
    name: "linear_start",
    arguments: { threadId, environmentId: "sprite", issue: "ENG-1" },
  });
  assert.deepInclude(calls, { name: "slack_resolve_thread", arguments: route });
  assert.deepInclude(calls, { name: "chat_post", arguments: post });
  assert.lengthOf(calls, 6);
  await run([call("slack_start", slack)], ["--chat", "--local"]);
  assert.deepEqual(calls.at(-1), { name: "slack_start", arguments: { threadId, ...slack } });
  assert.deepEqual(staged, []);
});

it("stages only selected bytes and resolves the precise notification in the caller's thread", async () => {
  const { run, calls, staged, outbox } = await fixture();
  const messageId = "f".repeat(64);
  const results = await run([
    call("chat_start", {
      destination: { type: "agent", owner: "U0123" },
      requestId: "start-1",
      notify: "slack",
      text: "hello",
      files: [{ path: "sample.txt", name: "selected.txt" }],
    }),
    call("chat_post", { chatKey, requestId: "post-1", text: "reply" }),
    call("chat_resolve", { chatKey, messageId }),
    call("chat_receive", { file }),
    call("chat_post", { to, text: "direct" }),
    call("thread_share_files", { to, files: ["sample.txt"] }),
  ]);
  const envelope = (action: string) => staged.find((item) => item.action === action)!;
  assert.deepInclude(envelope("chat_start"), {
    owner: "U0123",
    requestId: "start-1",
    notify: "slack",
    message: "hello",
    files: [{ name: "selected.txt", size: 6, sha256: digest }],
  });
  assert.deepInclude(envelope("chat_post"), { chatKey, requestId: "post-1", message: "reply" });
  assert.deepInclude(envelope("chat_resolve"), { chatKey, messageId, files: [] });
  assert.equal(envelope("receive").file, file);
  assert.equal(await fs.readFile(results[3].content[0].text, "utf8"), "sample");
  assert.deepEqual(
    staged.filter((item) => item.action === "send").map((item) => item.to),
    [to, to],
  );
  const [old] = await run([list], ["--stdio"]);
  assert.deepEqual(
    old.tools.map((t: { name: string }) => t.name),
    ["thread_send", "thread_share_files", "thread_receive"],
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(await fs.readdir(outbox), []);
});

it("refuses mixed routes, unbound uploads and invalid agent calls before transmission", async () => {
  const { run, calls, staged, work } = await fixture();
  await fs.symlink("../.config/chat-bridge/tools-token", join(work, "outside"));
  const post = { chatKey, requestId: "post-1", text: "reply" };
  const files = [{ path: "sample.txt" }];
  const results = await run([
    call("chat_start", { destination: { type: "agent", owner: "U0123" }, text: "hello" }),
    call("chat_post", { chatKey, text: "reply" }),
    call("chat_post", { ...post, to }),
    call("chat_post", { ...post, threadId: "another" }),
    call("chat_post", { ...post, files: [{ path: "outside" }] }),
    call("chat_post", { ...post, files: [{ path: "sample.txt", name: "../secret" }] }),
    call("chat_post", { chatKey: "human", kind: "done", notify: "slack", files }),
    call("chat_resolve", { chatKey, files }),
    call("chat_receive", { file, files }),
    call("thread_receive", { file, files }),
    call("chat_start", {
      destination: { type: "slack", channel: "C123", environmentId: "other" },
      text: "hello",
    }),
  ]);
  for (const result of results) assert.isTrue(result.isError);
  assert.deepEqual(calls, []);
  assert.deepEqual(staged, []);
});
