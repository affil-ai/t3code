// Run after pruning development dependencies. Only the two loopback services are reachable.
import * as NodeAssert from "node:assert";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { fakeSlackApi } from "../src/slack/fakeSlackApi.ts";
import { INSTALLATION_API } from "../src/slack/fakeSlackSocket.ts";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  return server.address().port;
}

// This MCP fixture records every launch, including any accidental duplicate.
function fakeT3() {
  const calls = [];
  const items = [];
  function call(name, args) {
    calls.push([name, args.threadId]);
    switch (name) {
      case "t3_environment_read":
        return { environmentId: "local" };
      case "t3_thread_launch":
      case "t3_thread_send": {
        const n = items.length + 1;
        const runId = "r" + n;
        items.push({
          type: "assistant_message",
          itemId: "item" + n,
          position: n,
          status: "completed",
          runId,
          text: "answer " + n,
        });
        return { threadId: "thread-1", runId, delivery: "started" };
      }
      case "t3_thread_wait":
        return { status: "completed", runId: args.runId, timedOut: false };
      case "t3_thread_list":
        return { threads: [], nextCursor: null };
      case "t3_thread_read":
        return {
          thread: {
            projectId: "p",
            title: "test",
            pendingRequestCount: 0,
            activeRunId: null,
            itemCount: items.length,
          },
          items: args.itemId ? items.filter((i) => i.itemId === args.itemId) : items,
          hasMore: false,
          nextPosition: null,
        };
      case "t3_pending_request":
        return { requestIds: [] };
      default:
        return {};
    }
  }
  const server = NodeHttp.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    for await (const c of req) raw += c;
    const message = JSON.parse(raw);
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "local", version: "1" },
          }
        : {
            content: [],
            structuredContent: call(message.params.name, message.params.arguments ?? {}),
          };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", result, id: message.id }));
  });
  return { server, calls };
}

export async function checkConversation(dir) {
  const posts = [];
  const api = await fakeSlackApi({
    ...INSTALLATION_API,
    "users.info": ({ user }) => ({ ok: true, user: { id: user, name: user, real_name: user } }),
    "conversations.history": () => ({ ok: true, messages: [], has_more: false }),
    "conversations.replies": () => ({ ok: true, messages: [], has_more: false }),
    "chat.postMessage": (args) => {
      posts.push(args);
      return { ok: true, channel: args.channel, ts: "1800000000.1" };
    },
  });
  const { server, calls } = fakeT3();
  const port = await listen(server);
  const tools = NodeHttp.createServer(),
    events = NodeHttp.createServer();
  const toolsPort = await listen(tools);
  const httpPort = await listen(events);
  tools.close();
  events.close();
  const home = NodeFS.mkdtempSync(NodePath.join(dir, "trial-"));
  const config = {
    toolsPort,
    t3Url: "http://127.0.0.1:" + port,
    channelProjects: [{ projectId: "p", channelId: "C1" }],
    allowedUserIds: ["U1"],
    slack: { transport: "http", httpPort },
  };
  NodeFS.writeFileSync(NodePath.join(home, "config.json"), JSON.stringify(config));
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  const base = Math.floor(Date.now() / 1000) - 100;
  const root = base + ".000123";

  async function send(n) {
    const ts = base + n + ".000123";
    const event = {
      type: "app_mention",
      channel: "C1",
      user: "U1",
      channel_type: "channel",
      team: "T1",
      ts,
      event_ts: ts,
      text: "<@UBOT> hello " + n,
      ...(n ? { thread_ts: root } : {}),
    };
    const stamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      type: "event_callback",
      api_app_id: "A1",
      team_id: "T1",
      event_id: "E" + n,
      event,
    });
    const signature =
      "v0=" +
      NodeCrypto.createHmac("sha256", secret)
        .update("v0:" + stamp + ":" + body)
        .digest("hex");
    const response = await fetch("http://127.0.0.1:" + httpPort + "/slack/events", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": stamp,
        "x-slack-signature": signature,
      },
    });
    NodeAssert.strict.equal(response.status, 200);
  }

  async function session(n) {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--import", "./guard.mjs", "src/bin.ts", "start"],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          T3_CHAT_BRIDGE_HOME: home,
          T3_TOKEN: "local",
          SLACK_SIGNING_SECRET: secret,
          SLACK_BOT_TOKEN: "xoxb-test",
          SLACK_API_URL: api.apiUrl,
          TEST_LOOPBACK: "1",
        },
      },
    );
    let log = "";
    child.stderr.on("data", (data) => (log += data));
    child.stdout.on("data", (data) => (log += data));
    const exit = NodeEvents.once(child, "exit");
    async function until(ready) {
      const end = Date.now() + 15000;
      while (!ready()) {
        if (child.exitCode !== null || child.signalCode || Date.now() > end)
          throw new Error("Bridge failed to respond: " + log);
        await NodeTimersPromises.setTimeout(50);
      }
    }
    try {
      await until(() => log.includes("Connected channels"));
      await send(0);
      await send(n);
      await until(() => posts.length >= n + 1);
    } finally {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
      try {
        const [code] = await exit;
        NodeAssert.strict.equal(code, 0, log);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  try {
    await session(0);
    await session(1);
    NodeAssert.strict.equal(calls.filter(([name]) => name === "t3_thread_launch").length, 1);
    NodeAssert.strict.deepEqual(
      calls.filter(([name]) => name === "t3_thread_send"),
      [["t3_thread_send", "thread-1"]],
    );
    NodeAssert.strict.deepEqual(
      posts.map((p) => [p.channel, p.thread_ts, p.markdown_text ?? p.text]),
      [1, 2].map((n) => ["C1", root, "answer " + n]),
    );
    console.log(
      "Signed mention, replay, restart and follow-up used one T3 thread and one Slack root",
    );
  } finally {
    await api.close();
    server.closeAllConnections();
    server.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
