// @effect-diagnostics nodeBuiltinImport:off -- Tests for a plain Node channel and expiring files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import { assert, expect, it, vi } from "vite-plus/test";

import { Bridge, type InboundEvent, reviewTurnNote } from "../bridge.ts";
import { ACKNOWLEDGE_FIRST, type ChatPlatform, type OutboundMessage } from "../platform.ts";
import { BridgeStore, type ConversationSeed, ensureSchema } from "../store.ts";
import { T3Threads, type RunStatus } from "../threads.ts";
import type { T3Tools } from "../t3Client.ts";
import { callTool, type ToolDeps } from "../toolServer.ts";
import { VISIBLE_REPLY_RULE } from "../slack/visibleReply.ts";
import { startSlackThread } from "../slack/start.ts";
import { ArticleFiles } from "./article.ts";
import type {
  HistoryResult,
  InboxEvent,
  OfficeApi,
  OfficeMutations,
  PreparedRequest,
  PreparedSlackCommand,
} from "./client.ts";
import { slackFirstTurnNote } from "../slack/platform.ts";
import { SLACK_REPLY_STYLE } from "../slack/replyStyle.ts";
import type { ModelSelection } from "../modelCommand.ts";
import { officeModel } from "./message.ts";
import { createOfficeChannel } from "./platform.ts";

const request = (overrides: Partial<PreparedRequest> = {}): PreparedRequest => ({
  eventId: "event-1",
  chatId: "chat-1",
  chatUrl: "https://office.example/chat/chat-1",
  messageId: "message-1",
  author: { memberId: "member-1", name: "Ada <x>", email: "ADA@example.com" },
  text: "Fix the build",
  files: [],
  modeKey: "office",
  model: "anthropic/claude-opus-5.5",
  instructions: "Office root and mode instructions.",
  firstTurn: true,
  ...overrides,
});

function fakeOffice() {
  const requests = new Map<string, PreparedRequest>();
  const calls: Array<{ name: keyof OfficeMutations; args: Record<string, unknown> }> = [];
  const posts = new Map<string, OfficeMutations["post"]["args"]>();
  const fail = new Set<string>();
  const later = new Map<string, number>();
  const histories = new Map<string, HistoryResult>();
  const chatModels = new Map<string, ModelSelection>();
  /** Each Slack command as `prepareSlackCommand` returns it now; a function answers each call afresh. */
  const commands = new Map<string, PreparedSlackCommand | (() => PreparedSlackCommand)>();
  /** An Office server from before the Slack command feed. */
  const feed = { missing: false };
  /** What `reportLivePostResult` answers, in order; then `accepted`. */
  const livePosts: Array<OfficeMutations["reportLivePostResult"]["result"]["status"]> = [];
  /** What a direct read of the inbox returns, apart from what the subscription shows. */
  const pending: InboxEvent[] = [];
  let subscriptions = 0;
  let listener = (_events: ReadonlyArray<InboxEvent>) => {};
  let commandListener = (_ids: string[]) => {};
  let posted = (_post: OfficeMutations["post"]["args"]) => {};
  const api: OfficeApi = {
    history: async (chatId) => histories.get(chatId) ?? { kind: "ready", history: { recent: [] } },
    chatModel: async (chatId) => chatModels.get(chatId) ?? null,
    readInbox: async () => [...pending],
    readSlackCommands: async () => [],
    subscribe: (next) => {
      subscriptions += 1;
      listener = next;
      return () => {
        listener = () => {};
      };
    },
    subscribeSlackCommands: (next, onError) => {
      if (feed.missing) {
        onError("Could not find public function for 'chatBridge:slackCommands'.");
        return () => {};
      }
      commandListener = next;
      return () => {
        commandListener = () => {};
      };
    },
    close: async () => {},
    mutate: async <K extends keyof OfficeMutations>(name: K, args: OfficeMutations[K]["args"]) => {
      calls.push({ name, args });
      if (fail.has(name)) throw new Error("Unavailable");
      let result: unknown;
      if (name === "prepareSlackCommand") {
        const command = commands.get((args as OfficeMutations["prepareSlackCommand"]["args"]).id);
        result = typeof command === "function" ? command() : (command ?? { kind: "skip" });
      } else if (name === "prepare") {
        const eventId = (args as OfficeMutations["prepare"]["args"]).eventId;
        if (later.has(eventId))
          return {
            kind: "later",
            retryAfterMs: later.get(eventId),
          } as OfficeMutations[K]["result"];
        const prepared = requests.get(eventId);
        result =
          prepared === undefined
            ? { kind: "skip", reason: "revoked" }
            : { kind: "ready", request: prepared };
      } else if (name === "post") {
        const post = args as OfficeMutations["post"]["args"];
        if (!posts.has(post.eventId)) posts.set(post.eventId, post);
        posted(post);
      } else if (name === "uploadUrl") {
        result = { url: "https://storage.example/upload" };
      } else if (name === "reportLivePostResult") {
        result = { status: livePosts.shift() ?? "accepted" };
      }
      return result as OfficeMutations[K]["result"];
    },
  };
  return {
    api,
    requests,
    calls,
    posts,
    fail,
    later,
    histories,
    chatModels,
    commands,
    feed,
    livePosts,
    pending,
    subscriptions: () => subscriptions,
    /** Every ack sent for a Slack command, including ones that failed. */
    acks: () => calls.filter((call) => call.name === "ackSlackCommand").map((call) => call.args),
    onPost: (next: typeof posted) => {
      posted = next;
    },
    emit: (events: InboxEvent[]) => listener(events),
    emitCommands: (ids: string[]) => commandListener(ids),
    message: (prepared: PreparedRequest) => {
      requests.set(prepared.eventId, prepared);
      listener([
        {
          id: prepared.eventId,
          kind: "message",
          chatId: prepared.chatId,
          messageId: prepared.messageId,
          createdAt: 0,
        },
      ]);
    },
  };
}

function fakeT3() {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const runs = new Map<
    string,
    {
      status: RunStatus;
      answer?: string | undefined;
      done: Promise<void>;
      end: () => void;
    }
  >();
  const items: Array<Record<string, unknown>> = [];
  let nextRun = 0;
  let pulse = Promise.withResolvers<void>();
  let wake: string | undefined;
  const questions = new Map<string, Array<Record<string, unknown>>>();
  const failures = new Set<string>();
  /** The thread's model, as launches and `t3_thread_configure` set it. */
  const model: { current: unknown } = { current: undefined };
  /** The run executing now, which an agent posts from. */
  const posting: { run?: string } = {};
  /** On, a send that doesn't queue joins the run executing now, as T3 steers it. */
  const steering = { on: false };
  /** On, every launch makes a thread of its own instead of `thread-1`. */
  const ownThreads = { on: false };
  // A tool held here waits, standing in for a process that stops partway through.
  const holds = new Map<string, Promise<void>>();
  const startRun = () => {
    const id = `run-${++nextRun}`;
    const { promise, resolve } = Promise.withResolvers<void>();
    runs.set(id, { status: "running", done: promise, end: resolve });
    return id;
  };
  const tools: T3Tools = {
    upload: async () => {},
    call: async <T>(tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      await holds.get(tool);
      if (failures.has(tool)) throw new Error("T3 unavailable");
      let result: unknown;
      if (tool === "t3_thread_launch") {
        const runId = startRun();
        result = { threadId: ownThreads.on ? `thread-of-${runId}` : "thread-1", runId };
        if (args.modelSelection !== undefined) model.current = args.modelSelection;
      } else if (tool === "t3_thread_configure") {
        if (args.modelSelection !== undefined) model.current = args.modelSelection;
        result = { threadId: args.threadId, modelSelection: model.current };
      } else if (tool === "t3_thread_send" || tool === "t3_thread_send_attachments") {
        result =
          steering.on && posting.run !== undefined && args.mode !== "queue"
            ? { runId: posting.run, delivery: "steered" }
            : { runId: startRun(), delivery: "started" };
      } else if (tool === "t3_thread_wait") {
        const runId = String(args.runId);
        const run = runs.get(runId)!;
        let timedOut = false;
        if (args.untilDelegatedWorkSettled === true && wake !== undefined) {
          const wakeId = startRun();
          const next = runs.get(wakeId)!;
          next.status = "completed";
          next.answer = wake;
          next.end();
          items.push({
            position: 100,
            itemId: "wake",
            type: "notification",
            runId: wakeId,
            status: "completed",
            text: "Work finished",
          });
          wake = undefined;
        } else if (args.untilDelegatedWorkSettled !== true && args.timeoutMs !== 0) {
          timedOut = await Promise.race([
            run.done.then(() => false),
            pulse.promise.then(() => true),
          ]);
        }
        result = { runId, status: run.status, timedOut };
      } else if (tool === "t3_thread_interrupt") {
        // A named run is stopped only while it is the active one, as T3 does.
        if (args.runId !== undefined && args.runId !== posting.run)
          throw new Error("thread_not_interruptible");
        for (const [runId, run] of runs)
          if (args.runId === undefined || runId === args.runId) {
            run.status = "interrupted";
            run.end();
          }
      } else if (tool === "t3_thread_read") {
        const answers = [...runs]
          .filter(([, run]) => run.answer !== undefined)
          .map(([runId, run], index) => ({
            position: index + items.length + 1,
            itemId: `answer-${runId}`,
            type: "assistant_message",
            runId,
            status: "completed",
            text: run.answer,
          }));
        const all = [...items, ...answers];
        result = {
          thread: {
            projectId: "project-1",
            title: "Build fixes",
            pendingRequestCount: 0,
            itemCount: all.length,
            activeRunId: posting.run ?? null,
          },
          items: args.itemId ? all.filter((item) => item.itemId === args.itemId) : all,
          hasMore: false,
          nextPosition: null,
          recentRuns: [{ runId: "legacy-run", ordinal: 1, status: "completed" }],
        };
      } else if (tool === "t3_pending_request") {
        if (args.action === "list") result = { requestIds: [...questions.keys()] };
        else if (args.action === "read")
          result = { questions: questions.get(String(args.requestId)) };
        else questions.delete(String(args.requestId));
      } else if (tool === "t3_attachment_prepare_upload")
        result = { attachmentId: "file-1", relativeUrl: "/upload" };
      return result as T;
    },
  };
  return {
    tools,
    calls,
    model,
    posting,
    steering,
    ownThreads,
    runs,
    failures,
    holds,
    items,
    questions,
    tick: () => {
      pulse.resolve();
      pulse = Promise.withResolvers<void>();
    },
    wake: (answer: string) => {
      wake = answer;
    },
    finish: (runId: string, answer: string) => {
      const run = runs.get(runId)!;
      run.answer = answer;
      run.status = "completed";
      run.end();
    },
  };
}

async function harness(
  options: {
    office?: ReturnType<typeof fakeOffice>;
    t3?: ReturnType<typeof fakeT3>;
    db?: NodeSqlite.DatabaseSync;
    home?: string;
    slack?: ChatPlatform;
    now?: () => number;
    /** As the bridge's config gives it: the model new threads start on. */
    defaultModel?: ModelSelection;
    /** As the bridge's config gives it: defaults used before `defaultModel`. */
    formerModels?: ReadonlyArray<ModelSelection>;
    /** The commit the route's machine confirms. */
    readOnlyBase?: string;
    /** The model T3 reports for threads, when it isn't `defaultModel`. */
    threadModel?: ModelSelection;
  } = {},
) {
  const home =
    options.home ?? (await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "office-channel-")));
  // A fixture CLI package lets the article launcher resolve its normal, content-owned executable.
  const fixture = NodePath.join(home, "apps/office/node_modules/tsx");
  await NodeFSP.mkdir(fixture, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(fixture, "package.json"),
    JSON.stringify({ name: "tsx", exports: { "./cli": "./cli.mjs" } }),
  );
  await NodeFSP.writeFile(NodePath.join(fixture, "cli.mjs"), "");
  await NodeFSP.mkdir(NodePath.join(home, "apps/office/scripts"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(home, "apps/office/scripts/article-workspace.cts"), "");
  const db = options.db ?? new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  const office = options.office ?? fakeOffice();
  const t3 = options.t3 ?? fakeT3();
  const logs: string[] = [];
  const uploads: Array<{ url: string; body: unknown }> = [];
  /** Slack command retries, run when the test lists commands again. */
  const retries: Array<() => void> = [];
  /** The bridge's own retries, and the feeds' direct reads: the inbox's, then the commands'. */
  const handoffs: Array<() => void> = [];
  const reads: Array<() => Promise<void>> = [];
  const channel = createOfficeChannel({
    api: office.api,
    store,
    home,
    repositoryPath: home,
    route: {
      projectId: "project-1",
      worktreeFrom: "dev",
      ...(options.readOnlyBase === undefined ? {} : { environmentId: "env-web" }),
    },
    slack: options.slack,
    localEnvironmentId: "env-local",
    schedule: (_ms, run) => {
      retries.push(run);
      return () => {
        if (retries.includes(run)) retries.splice(retries.indexOf(run), 1);
      };
    },
    every: (_ms, run) => {
      reads.push(run);
      return () => {};
    },
    now: () => 0,
    log: (line) => {
      logs.push(line);
    },
    fetch: async (url, init) => {
      uploads.push({ url: String(url), body: init?.body });
      return init?.method === "POST"
        ? Response.json({ storageId: "storage-1" })
        : new Response("incoming file");
    },
  });
  const bridge = new Bridge({
    store,
    threads: new T3Threads(t3.tools, {
      modelSelection: options.threadModel ??
        options.defaultModel ?? { instanceId: "codex", model: "default-model" },
    }),
    settings: {
      ...(options.defaultModel ? { modelSelection: options.defaultModel } : {}),
      ...(options.formerModels ? { formerModelSelections: options.formerModels } : {}),
    },
    platforms: [channel.platform, ...(options.slack ? [options.slack] : [])],
    readOnlyBase: async () => options.readOnlyBase,
    seedHistory: channel.seedHistory,
    chatModel: channel.chatModel,
    now: options.now ?? (() => 0),
    log: (line) => {
      logs.push(line);
    },
    // Yields, so a retry loop waiting on Office never starves the test.
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
    sleep: () => NodeTimersPromises.setImmediate(),
    schedule: (_ms, run) => {
      handoffs.push(run);
    },
  });
  await channel.start(bridge);
  return {
    home,
    db,
    store,
    office,
    t3,
    logs,
    uploads,
    channel,
    bridge,
    send: async (prepared = request()) => {
      office.message(prepared);
      await channel.idle();
    },
    /** Runs the bridge's scheduled retries once. */
    retryHandoffs: () => {
      for (const run of handoffs.splice(0)) run();
    },
    readInbox: async () => {
      await reads[0]!();
      await channel.idle();
    },
    /** Due Slack command retries run, then Office's feed lists these pending ids, oldest first. */
    commands: async (ids: string[]) => {
      for (const run of retries.splice(0)) run();
      office.emitCommands(ids);
      await channel.idle();
    },
    async [Symbol.asyncDispose]() {
      bridge.stop();
      for (const run of t3.runs.values()) run.end();
      await bridge.idle();
      await channel.close();
      if (!options.db) db.close();
      if (!options.home) await NodeFSP.rm(home, { recursive: true, force: true });
    },
  };
}

it("starts only the jobs Office marks read-only in a folder of links, from an Office chat or a Slack thread", async () => {
  const launchOf = async (
    act: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>,
    slack?: ChatPlatform,
  ) => {
    await using h = await harness({
      readOnlyBase: "a".repeat(40),
      ...(slack === undefined ? {} : { slack }),
    });
    await act(h);
    return h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args;
  };
  const command = (changed: object) => async (h: Awaited<ReturnType<typeof harness>>) => {
    h.office.commands.set("c1", dispatchCommand(changed));
    await h.commands(["c1"]);
  };
  for (const args of [
    await launchOf((h) => h.send(request({ workspace: "readOnly" }))),
    await launchOf(
      command({ reviewOutput: "summary", workspace: "readOnly" }),
      commandSlack().platform,
    ),
  ]) {
    assert.deepInclude(args, {
      projectId: "project-1",
      workspaceStrategy: {
        type: "worktree",
        baseRef: `${"a".repeat(40)}~0`,
        startFromOrigin: false,
      },
    });
  }
  for (const args of [
    await launchOf((h) => h.send(request())),
    await launchOf(command({}), commandSlack().platform),
  ]) {
    assert.deepInclude(args, {
      projectId: "project-1",
      workspaceStrategy: { type: "worktree", baseRef: "dev", startFromOrigin: true },
    });
  }
});

it("starts and follows an Office chat through the core, preserves attribution, and sends steps and plans", async () => {
  await using h = await harness();
  await h.send(
    request({
      files: [
        {
          attachmentId: "incoming",
          filename: "note.txt",
          mimeType: "text/plain",
          byteSize: 13,
          url: "https://storage.example/input",
        },
      ],
    }),
  );
  const launch = h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args;
  assert.include(String(launch.message), "Office root and mode instructions.");
  assert.include(String(launch.message), "Co-authored-by: Ada x <ada@example.com>");
  assert.notInclude(String(launch.message), "office-slack-routing");
  // The first turn asks the agent to acknowledge in its own words before long work.
  assert.include(String(launch.message), ACKNOWLEDGE_FIRST);
  assert.deepEqual(launch.modelSelection, {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "medium" }],
  });
  assert.lengthOf(launch.attachments as unknown[], 1);
  h.t3.items.push(
    {
      position: 0,
      itemId: "step-1",
      type: "command_execution",
      runId: "run-1",
      status: "completed",
      text: "$ pnpm test\nok",
    },
    {
      position: 1,
      itemId: "plan-1",
      type: "todo_list",
      runId: "run-1",
      status: "completed",
      text: "[completed] Fix",
    },
  );
  h.t3.finish("run-1", "Fixed.");
  await h.bridge.idle();
  assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Fixed.");
  assert.isTrue(
    h.office.calls.some((call) => call.name === "step" && call.args.itemId === "step-1"),
  );
  assert.isTrue(h.office.calls.some((call) => call.name === "plan"));
  assert.deepInclude(h.office.calls, {
    name: "state",
    args: { chatId: "chat-1", state: "active", text: "", outcome: "completed" },
  });
  await h.send(
    request({
      eventId: "event-2",
      messageId: "message-2",
      text: "Also fix lint",
      firstTurn: false,
    }),
  );
  const follow = h.t3.calls.find((call) => call.tool === "t3_thread_send")!.args;
  assert.include(String(follow.message), "Also fix lint");
  assert.notInclude(String(follow.message), "Office root and mode instructions.");
  assert.notInclude(String(follow.message), ACKNOWLEDGE_FIRST);
  h.t3.finish("run-2", "Fixed.");
  await h.bridge.idle();
  assert.equal(h.office.posts.size, 2, "equal text from different runs is not deduped");
});

it("stops through the core and does not repeat a stop whose ack was lost", async () => {
  await using h = await harness();
  await h.send();
  h.office.fail.add("ack");
  const stop: InboxEvent = {
    id: "stop-1",
    kind: "stop",
    chatId: "chat-1",
    memberId: "member-1",
    createdAt: 1,
  };
  h.office.emit([stop]);
  await h.channel.idle();
  await h.bridge.idle();
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_interrupt").length, 1);
  assert.isTrue(h.store.isHandled("office:stop-1"));
  assert.include([...h.office.posts.values()][0]!.text, "stopped");
  assert.deepInclude(h.office.calls, {
    name: "state",
    args: { chatId: "chat-1", state: "active", text: "", outcome: "canceled" },
  });
  await h.channel.close();
  h.office.fail.clear();
  await using restarted = await harness({ office: h.office, t3: h.t3, db: h.db, home: h.home });
  h.office.emit([stop]);
  await restarted.channel.idle();
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_interrupt").length, 1);
});

it("NO_REPLY ends the Office state without posting", async () => {
  await using h = await harness();
  await h.send();
  h.t3.finish("run-1", "NO_REPLY");
  await h.bridge.idle();
  assert.equal(h.office.posts.size, 0);
  assert.deepInclude(h.office.calls, {
    name: "state",
    args: { chatId: "chat-1", state: "active", text: "", outcome: "completed" },
  });
});

it("tells Office how each turn ended when it sets the chat active", async () => {
  await using h = await harness();
  await h.send();
  const failed = h.t3.runs.get("run-1")!;
  failed.status = "failed";
  failed.end();
  await h.bridge.idle();
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", text: "Try again", firstTurn: false }),
  );
  h.t3.finish("run-2", "Fixed.");
  await h.bridge.idle();
  await h.send(
    request({ eventId: "event-3", messageId: "message-3", text: "And docs", firstTurn: false }),
  );
  // Stopped from the T3 UI, not from Office.
  const interrupted = h.t3.runs.get("run-3")!;
  interrupted.status = "interrupted";
  interrupted.end();
  await h.bridge.idle();
  assert.deepEqual(
    h.office.calls
      .filter((call) => call.name === "state" && call.args.state === "active")
      .map((call) => call.args.outcome),
    ["failed", "completed", "canceled"],
  );
  assert.isTrue(
    h.office.calls
      .filter((call) => call.name === "state" && call.args.state !== "active")
      .every((call) => !("outcome" in call.args)),
  );
});

it("uploads chat_post files with a stable invocation identity, independent of their text", async () => {
  await using h = await harness();
  await h.send();
  const binding = h.store.binding("office:chat-1")!;
  const file = NodePath.join(h.home, "result.txt");
  await NodeFSP.writeFile(file, "report");
  const deps = {
    bindingByChatKey: (key: string) => h.store.bindingByChatKey(key),
    workspaceRoots: async () => [h.home],
    post: h.channel.platform.post,
    react: async () => undefined,
    acknowledged: new Set<string>(),
    setStatus: () => false,
  };
  const args = { chatKey: binding.chatKey, kind: "done", text: "Report", files: [{ path: file }] };
  assert.isUndefined((await callTool(deps, "chat_post", args, "invocation-1")).isError);
  await callTool(deps, "chat_post", args, "invocation-1");
  assert.equal(h.office.posts.size, 1);
  assert.deepEqual(h.office.posts.get("tool:thread-1:invocation-1")?.files, [
    { storageId: "storage-1", filename: "result.txt", mimeType: "text/plain" },
  ]);
  assert.equal(Buffer.from(h.uploads[0]!.body as Uint8Array).toString(), "report");
  await callTool(deps, "chat_post", args, "invocation-2");
  assert.equal(h.office.posts.size, 2);
});

it("stages private article credentials outside prompts and SQLite, and removes them on completion", async () => {
  await using h = await harness();
  const token = "fixture-article-capability-do-not-log";
  const article = {
    convexUrl: "https://example.convex.cloud",
    token,
    runId: "article-1",
    expiresAt: 60_000,
    instructions: "Stage only the requested change.",
    targetId: "target-1",
    snapshot: { document: "current" },
  };
  // Keep the safe event in SQLite while the first handoff fails.
  h.t3.failures.add("t3_thread_launch");
  await h.send(request({ article }));
  const connection = NodePath.join(h.home, "office-article/chat-1/article-1.json");
  assert.equal((await NodeFSP.stat(connection)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await NodeFSP.readFile(connection, "utf8")).token, token);
  assert.notInclude(h.store.inboxHead("office:chat-1")!.event, token);
  assert.notInclude(JSON.stringify(h.t3.calls), token);
  assert.notInclude(h.logs.join("\n"), token);
  // The agent gets the launcher, never the path of the file that holds the token.
  const prompt = String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message);
  assert.include(prompt, NodePath.join(h.home, "office-article/chat-1/article-1.sh"));
  assert.notInclude(prompt, connection);
  h.t3.failures.clear();
  h.store.retryLater("office:event-1", 1, 0, "");
  await h.bridge.resume();
  h.t3.finish("run-1", "Staged.");
  await h.bridge.idle();
  await expect(NodeFSP.stat(connection)).rejects.toThrow(/ENOENT/);
});

it("expires restored article credentials without a running thread", async () => {
  await using h = await harness();
  vi.useFakeTimers();
  try {
    const articles = new ArticleFiles(
      h.home,
      h.home,
      () => {},
      () => 0,
    );
    const path = NodePath.join(h.home, "office-article/chat-1/article-2.json");
    await NodeFSP.mkdir(NodePath.join(h.home, "office-article/chat-1"), { recursive: true });
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ token: "fixture-only", expiresAt: 1000, bridgeRunId: "run-1" }),
      { mode: 0o600 },
    );
    await articles.restore();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(NodeFSP.stat(path)).rejects.toThrow(/ENOENT/);
    await articles.close();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a concurrent article run's connection when the earlier run ends", async () => {
  await using h = await harness();
  const article = {
    convexUrl: "https://example.convex.cloud",
    token: "fixture-only",
    runId: "article-1",
    expiresAt: 60_000,
    instructions: "",
  };
  await h.send(request({ article }));
  await h.send(
    request({
      eventId: "event-2",
      messageId: "message-2",
      article: { ...article, runId: "article-2" },
    }),
  );
  const firstAnswered = Promise.withResolvers<void>();
  h.office.onPost((post) => {
    if (post.eventId === "answer:thread-1:run-1") firstAnswered.resolve();
  });
  h.t3.finish("run-1", "First done");
  await firstAnswered.promise;
  // Removed once the run's delegated work settles, a moment after its answer.
  await vi.waitFor(() =>
    expect(
      NodeFSP.stat(NodePath.join(h.home, "office-article/chat-1/article-1.json")),
    ).rejects.toThrow(/ENOENT/),
  );
  assert.equal(
    (await NodeFSP.stat(NodePath.join(h.home, "office-article/chat-1/article-2.json"))).mode &
      0o777,
    0o600,
  );
  h.t3.finish("run-2", "Second done");
  await h.bridge.idle();
  await expect(
    NodeFSP.stat(NodePath.join(h.home, "office-article/chat-1/article-2.json")),
  ).rejects.toThrow(/ENOENT/);
});

it("acks after a restart when every ack failed, then answers without starting again", async () => {
  await using h = await harness();
  h.office.fail.add("ack");
  h.office.message(request());
  await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));
  h.t3.finish("run-1", "Done.");
  await vi.waitFor(() => assert.isTrue(h.office.calls.filter((c) => c.name === "ack").length >= 3));
  assert.equal(h.office.posts.size, 0, "the answer waits for the ack");
  h.bridge.stop();
  await h.channel.close();
  h.office.fail.clear();
  await using restarted = await harness({ office: h.office, t3: h.t3, db: h.db, home: h.home });
  await restarted.bridge.resume();
  await restarted.send();
  await restarted.bridge.idle();
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
  assert.equal(h.office.posts.size, 1);
  const names = h.office.calls.map((call) => call.name);
  assert.isBelow(
    names.lastIndexOf("ack"),
    names.indexOf("post"),
    "Office hears of the request first",
  );
});

/** Stops the launch at its title request, after the launch is saved, until released. */
function holdTitle(t3: ReturnType<typeof fakeT3>) {
  const held = Promise.withResolvers<void>();
  t3.holds.set("t3_thread_update", held.promise);
  return {
    [Symbol.dispose]: () => {
      t3.holds.delete("t3_thread_update");
      held.resolve();
    },
  };
}

it("tells Office a request reached its run before a restart reports the run's end", async () => {
  await using h = await harness();
  using _held = holdTitle(h.t3);
  h.office.message(request());
  await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));
  assert.isFalse(h.office.calls.some((call) => call.name === "ack"));
  // The process stops here, before acking; the run ends while it is down.
  h.bridge.stop();
  h.t3.finish("run-1", "Done.");
  const before = h.office.calls.length;
  await using restarted = await harness({ office: h.office, t3: h.t3, db: h.db, home: h.home });
  await restarted.bridge.resume();
  await restarted.bridge.idle();
  const after = h.office.calls.slice(before);
  const acked = after.findIndex(
    (call) =>
      call.name === "ack" && call.args.eventId === "event-1" && call.args.result === "stored",
  );
  const ended = after.findIndex((call) => call.name === "state" && call.args.state === "active");
  assert.isAtLeast(acked, 0, "the ack the crash lost is sent");
  assert.isAbove(ended, acked, "Office hears of the request before the turn ends");
  assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Done.");
  assert.isEmpty(h.store.owedDispatches());
});

it("doesn't end an Office turn when the bridge stops mid-run, and reports it after the restart", async () => {
  await using h = await harness();
  await h.send();
  const active = () =>
    h.office.calls.filter((call) => call.name === "state" && call.args.state === "active");
  h.bridge.stop();
  // The run ends while the bridge is stopping: its watcher wakes, but must not end the turn.
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  assert.isEmpty(active(), "a stopping bridge leaves the turn to the next start");
  await using restarted = await harness({ office: h.office, t3: h.t3, db: h.db, home: h.home });
  await restarted.bridge.resume();
  await restarted.bridge.idle();
  assert.deepEqual(
    active().map((call) => call.args.outcome),
    ["completed"],
  );
  assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Done.");
});

it("keeps an Office request's answer and end waiting until a failed ack goes through, past the post retries", async () => {
  await using h = await harness();
  const mutate = h.office.api.mutate;
  // More failures than MAX_POST_ATTEMPTS: the ack is never dropped.
  let ackFailures = 7;
  const acked: boolean[] = [];
  h.office.api.mutate = async (name, args) => {
    if (name === "ack") {
      acked.push(ackFailures <= 0);
      if (ackFailures-- > 0) throw new Error("Unavailable");
    }
    return mutate(name, args);
  };
  let answeredAfterAck: boolean | undefined;
  h.office.onPost(() => {
    answeredAfterAck = acked.includes(true);
  });
  h.office.message(request());
  await vi.waitFor(() => assert.isNotEmpty(acked));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.channel.idle();
  assert.isTrue(answeredAfterAck, "the answer waits for the ack");
  assert.deepEqual(acked, [false, false, false, false, false, false, false, true]);
  const calls = h.office.calls.map((call) => `${call.name}:${String(call.args.state ?? "")}`);
  assert.isBelow(
    calls.indexOf("ack:"),
    calls.indexOf("state:active"),
    "Office hears of the request first",
  );
  assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Done.");
  assert.isEmpty(h.store.owedDispatches());
});

it.each(["seeded", "linked"])(
  "answers a %s synced Slack conversation when a restart interrupts the launch",
  async (kind) => {
    const posts: OutboundMessage[] = [];
    const slack: ChatPlatform = {
      id: "slack",
      name: "Slack",
      place: "Slack thread",
      access: { allowedUserIds: ["staff"] },
      channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
      person: (_id, name) => name,
      firstTurnNote: () => "",
      refusal: () => "",
      startConversation: async () => "slack:C1:1.1",
      post: async (message) => {
        posts.push(message);
      },
    };
    await using h = await harness({ slack });
    using _held = holdTitle(h.t3);
    if (kind === "seeded") {
      for (const key of ["office:chat-1", "slack:C1:1.1"])
        h.store.insertSeed({
          chatThreadKey: key,
          channelId: key.startsWith("office") ? "chat-1" : "C1",
          chatId: "chat-1",
          oldThreadId: "old",
          sync: true,
        });
    }
    h.office.message(
      kind === "seeded"
        ? request({ history: { summary: "Old conversation", recent: [] } })
        : request({ slack: { channelId: "C1", chatThreadKey: "slack:C1:1.1" }, sync: true }),
    );
    await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));
    h.bridge.stop();
    h.t3.finish("run-1", "Done.");
    await using restarted = await harness({
      slack,
      office: h.office,
      t3: h.t3,
      db: h.db,
      home: h.home,
    });
    await restarted.bridge.resume();
    await restarted.bridge.idle();
    assert.equal(h.store.binding("slack:C1:1.1")?.threadId, "thread-1");
    assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Done.");
    assert.deepEqual(
      posts.filter((post) => post.kind === "answer").map((post) => post.text),
      ["Done."],
    );
  },
);

it.each([
  ["no Slack thread", undefined, false],
  ["an unsynced Slack thread", false, false],
  ["a synced Slack thread", true, true],
] as const)(
  "tells an Office chat with %s to write for Slack only when its replies reach Slack",
  async (_name, sync, toSlack) => {
    const slack: ChatPlatform = {
      id: "slack",
      name: "Slack",
      place: "Slack thread",
      access: { allowedUserIds: [] },
      person: (_id, name) => name,
      firstTurnNote: () => "",
      refusal: () => "",
      startConversation: async () => "slack:C1:1.1",
      post: async () => {},
      silentByDefault: true,
    };
    await using h = await harness({ slack });
    const link =
      sync === undefined ? {} : { slack: { channelId: "C1", chatThreadKey: "slack:C1:1.1" }, sync };
    h.office.message(request(link));
    await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));
    await h.send(
      request({ ...link, eventId: "event-2", messageId: "message-2", firstTurn: false }),
    );
    const turns = h.t3.calls
      .filter((call) => call.tool === "t3_thread_launch" || call.tool === "t3_thread_send")
      .map((call) => String(call.args.message));
    assert.lengthOf(turns, 2);
    for (const turn of turns) {
      assert.strictEqual(turn.includes(SLACK_REPLY_STYLE), toSlack);
      assert.strictEqual(turn.includes("your final message can be posted there as well"), toSlack);
    }
  },
);

it("posts final messages to the Office chat, and to its synced silent Slack thread only as the fallback", async () => {
  const posts: OutboundMessage[] = [];
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "",
    startConversation: async () => "slack:C1:1.1",
    post: async (message) => {
      posts.push(message);
    },
    silentByDefault: true,
  };
  const answers = () => posts.filter((post) => post.kind === "answer").map((post) => post.text);
  await using h = await harness({ slack });
  h.office.message(
    request({ slack: { channelId: "C1", chatThreadKey: "slack:C1:1.1" }, sync: true }),
  );
  await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));
  h.t3.finish("run-1", "Linked.");
  await h.bridge.idle();
  // Asked in Office, answered in Office; the synced Slack thread gets only the mirrored request.
  assert.equal(h.office.posts.get("answer:thread-1:run-1")?.text, "Linked.");
  assert.deepEqual(answers(), []);
  // Asked in Slack with a mention and nothing posted: Office gets the answer as always,
  // and Slack gets it once the thread is idle.
  await h.bridge.receive({
    eventId: "slack:C1:2.1",
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    messageId: "2.1",
    kind: "mention",
    addressed: true,
    direct: false,
    author: { userId: "staff", userName: "Ada", fullName: "Ada" },
    text: "Also fix the tests",
    files: [],
    mentions: [],
  });
  h.t3.finish("run-2", "Tests fixed.");
  await h.bridge.idle();
  assert.deepEqual(answers(), ["Tests fixed."]);
  // A support case relayed in Office: the agent acknowledges it, which reaches Slack too,
  // works on and ends with the answer. Having spoken in Slack, it owes Slack that answer.
  await h.send(
    request({
      eventId: "event-2",
      messageId: "message-2",
      text: "New support case",
      firstTurn: false,
      sync: true,
      mirror: false,
      slack: { channelId: "C1", chatThreadKey: "slack:C1:1.1" },
    }),
  );
  const chatKey = h.store.binding("office:chat-1")!.chatKey;
  h.t3.items.push(
    {
      position: 1,
      itemId: "ack",
      type: "dynamic_tool",
      runId: "run-3",
      status: "completed",
      text: JSON.stringify({
        toolName: "t3-chat-bridge.chat_post",
        input: { chatKey, kind: "answer", text: "I'll check." },
      }),
    },
    // The investigation: more steps than wrapping up takes.
    ...[2, 3, 4, 5, 6].map((position) => ({
      position,
      itemId: `work-${position}`,
      type: "command_execution",
      runId: "run-3",
      status: "completed",
      text: "$ rg sync",
    })),
  );
  h.t3.posting.run = "run-3";
  await h.bridge.postFromAgent({
    chatThreadKey: "office:chat-1",
    text: "I'll check.",
    kind: "answer",
    postKind: "answer",
    eventId: "post:ack",
  });
  h.t3.finish("run-3", "Archive each duplicate.");
  await h.bridge.idle();
  assert.equal(h.office.posts.get("answer:thread-1:run-3")?.text, "Archive each duplicate.");
  assert.deepEqual(answers(), ["Tests fixed.", "I'll check.", "Archive each duplicate."]);
  // Asked in Office, the agent posts its result; before that run ends, someone asks in
  // Slack. The newer Slack request keeps its own fallback.
  await h.send(
    request({
      eventId: "event-3",
      messageId: "message-3",
      text: "Another case",
      firstTurn: false,
      sync: true,
      slack: { channelId: "C1", chatThreadKey: "slack:C1:1.1" },
    }),
  );
  h.t3.posting.run = "run-4";
  await h.bridge.postFromAgent({
    chatThreadKey: "office:chat-1",
    text: "Done: archived.",
    kind: "answer",
    postKind: "done",
    eventId: "post:done",
  });
  await h.bridge.receive({
    eventId: "slack:C1:5.1",
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    messageId: "5.1",
    kind: "mention",
    addressed: true,
    direct: false,
    author: { userId: "staff", userName: "Ada", fullName: "Ada" },
    text: "And the sync?",
    files: [],
    mentions: [],
  });
  h.t3.finish("run-4", "Archived.");
  h.t3.finish("run-5", "It syncs nightly.");
  await h.bridge.idle();
  assert.deepEqual(answers().slice(3), ["Done: archived.", "It syncs nightly."]);
});

it("starts a new thread with Office history even when the old thread is readable", async () => {
  for (const readable of [true, false]) {
    await using h = await harness();
    if (!readable) h.t3.failures.add("t3_thread_read");
    if (readable)
      h.store.insertBinding({
        chatThreadKey: "office:older-chat",
        channelId: "older-chat",
        projectId: "project-1",
        threadId: "legacy-thread",
        chatKey: "older-key",
        createdByUserId: "member-1",
      });
    await h.send(
      request({
        history: {
          summary: "We chose the smaller fix.",
          recent: [{ role: "user", author: "Ada", text: "Keep the existing API.", at: 1 }],
          oldThreadId: "legacy-thread",
        },
      }),
    );
    assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
    assert.equal(h.store.binding("office:chat-1")!.threadId, "thread-1");
    assert.isFalse(h.store.isOwed("legacy-run"));
    if (readable) assert.lengthOf(h.store.bindingsForThread("legacy-thread"), 1);
    const launch = h.t3.calls.find((call) => call.tool === "t3_thread_launch")!;
    assert.include(String(launch.args.message), "We chose the smaller fix.");
    assert.include(String(launch.args.message), "Keep the existing API.");
    assert.include(String(launch.args.message), "legacy-thread");
    assert.equal(h.office.posts.size, 0);
    h.t3.failures.clear();
    h.t3.finish("run-1", "New answer");
    await h.bridge.idle();
    assert.equal(h.office.posts.size, 1);
  }
  assert.isUndefined(officeModel("unknown/provider"));
  await using h = await harness();
  await h.send(request({ model: "unknown/provider" }));
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    { instanceId: "codex", model: "default-model" },
  );
});

it("rejects revoked requests without handing them to T3", async () => {
  await using h = await harness();
  h.office.emit([
    { id: "revoked", kind: "message", chatId: "chat-1", messageId: "message-1", createdAt: 0 },
  ]);
  await h.channel.idle();
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
  assert.equal(h.office.calls.at(-1)?.args.result, "rejected");
});

it.each([undefined, "Short reply"])(
  "respects mirror: false and Slack mirror text %s without editing the agent turn",
  async (mirrorText) => {
    const posts: OutboundMessage[] = [];
    const slack: ChatPlatform = {
      id: "slack",
      name: "Slack",
      place: "Slack thread",
      access: { allowedUserIds: ["staff-1"] },
      person: (id) => `<@${id}>`,
      firstTurnNote: () => "Reply to Slack.",
      refusal: () => "Not allowed",
      post: async (message) => {
        posts.push(message);
      },
      startConversation: async (channel) => `slack:${channel}:123.456`,
    };
    await using h = await harness({ slack });
    // A support briefing: the Slack root already shows its email.
    await h.send(
      request({
        text: "Briefing",
        sync: true,
        mirror: false,
        slack: { channelId: "C-SUPPORT", rootText: "New case" },
      }),
    );
    assert.include(
      String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")?.args.message),
      "Briefing",
    );
    h.t3.finish("run-1", "Triaged");
    await h.bridge.idle();
    // A follow-up email relayed later is shown in Slack only by the mirror.
    await h.send(
      request({
        eventId: "event-2",
        messageId: "message-2",
        text: "Customer replied",
        firstTurn: false,
        sync: true,
        slack: {
          channelId: "C-SUPPORT",
          chatThreadKey: "slack:C-SUPPORT:123.456",
          ...(mirrorText ? { mirrorText } : {}),
        },
      }),
    );
    assert.deepEqual(
      posts.filter((post) => post.kind === "update").map((post) => post.text),
      [`Ada <x> (in Office): ${mirrorText ?? "Customer replied"}`],
    );
    assert.include(
      String(h.t3.calls.find((call) => call.tool === "t3_thread_send")?.args.message),
      "Customer replied",
    );
  },
);

it.each([
  { producer: "support", sync: false },
  { producer: "support", sync: true },
  { producer: "mockup", sync: true },
  { producer: "schedule", sync: true },
])(
  "links $producer conversations with sync $sync, preserving origin routing and staff follow-ups",
  async ({ producer, sync }) => {
    const posts: OutboundMessage[] = [];
    const notices: string[] = [];
    const steps: string[] = [];
    const roots: string[] = [];
    const states: string[] = [];
    const plans: unknown[] = [];
    const slack: ChatPlatform = {
      id: "slack",
      threadStarted: async (key, id) => void notices.push(`${key}/${id}`),
      name: "Slack",
      place: "Slack thread",
      access: { allowedUserIds: ["staff-1"] },
      person: (id) => `<@${id}>`,
      firstTurnNote: () => "Reply to Slack.",
      refusal: () => "Not allowed",
      post: async (message) => {
        posts.push(message);
      },
      step: async (_key, step) => {
        steps.push(step.itemId);
      },
      setState: async (_key, state) => {
        states.push(state);
      },
      plan: async (_key, plan) => {
        plans.push(plan);
      },
      startConversation: async (channel, text) => {
        roots.push(`${channel}:${text}`);
        return `slack:${channel}:123.456`;
      },
    };
    await using h = await harness({ slack });
    const support = request({
      modeKey: producer,
      sync,
      slack: { channelId: "C-SUPPORT", rootText: "New case" },
    });
    await h.send(support);
    assert.deepEqual(roots, ["C-SUPPORT:New case"]);
    assert.deepEqual(notices, sync ? ["slack:C-SUPPORT:123.456/thread-1"] : []);
    assert.deepInclude(h.office.calls, {
      name: "linkSlack",
      args: { eventId: "event-1", chatThreadKey: "slack:C-SUPPORT:123.456" },
    });
    assert.isDefined(h.store.binding("slack:C-SUPPORT:123.456"));
    assert.equal(
      h.store.binding("slack:C-SUPPORT:123.456")?.threadId,
      h.store.binding("office:chat-1")?.threadId,
    );
    assert.equal(h.store.synced("thread-1"), sync);
    h.t3.items.push({
      position: 0,
      itemId: "support-step",
      type: "command_execution",
      runId: "run-1",
      status: "completed",
      text: "$ inspect\nok",
    });
    h.t3.items.push({
      position: 1,
      itemId: "support-plan",
      type: "todo_list",
      runId: "run-1",
      status: "completed",
      text: "[completed] Help customer",
    });
    h.t3.finish("run-1", "Support answer");
    await h.bridge.idle();
    assert.equal(posts.filter((post) => post.kind === "answer").length, sync ? 1 : 0);
    assert.equal(steps.includes("support-step"), sync);
    assert.equal(states.includes("processing"), sync);
    assert.equal(plans.length, sync ? 1 : 0);
    assert.equal(h.office.posts.size, 1);
    const staff: InboundEvent = {
      eventId: "slack:staff-message",
      chatThreadKey: "slack:C-SUPPORT:123.456",
      channelId: "C-SUPPORT",
      messageId: "staff-message",
      kind: "follow_up",
      direct: false,
      addressed: true,
      author: { userId: "staff-1", userName: "Staff", fullName: "Staff" },
      text: "Follow up with the customer",
      files: [],
      mentions: [],
    };
    await h.bridge.receive(staff);
    h.t3.finish("run-2", "Followed up");
    await h.bridge.idle();
    assert.equal(posts.filter((post) => post.kind === "answer").length, sync ? 2 : 1);
    assert.equal(h.office.posts.size, sync ? 3 : 1);
    if (sync)
      assert.isTrue(
        [...h.office.posts.values()].some(
          (post) =>
            post.kind === "update" && post.text === "Staff (in Slack): Follow up with the customer",
        ),
      );
    await h.send(
      request({
        eventId: "event-3",
        sync,
        slack: { channelId: "C-SUPPORT", chatThreadKey: "slack:C-SUPPORT:123.456" },
      }),
    );
    h.t3.finish("run-3", "Email handled");
    await h.bridge.idle();
    assert.lengthOf(roots, 1);
    assert.equal(posts.filter((post) => post.kind === "answer").length, sync ? 3 : 1);
    assert.equal(h.office.posts.size, sync ? 4 : 2);
    assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
    await h.bridge.postFromAgent({
      eventId: "tool-update",
      chatThreadKey: "office:chat-1",
      text: "Tool update",
      kind: "update",
    });
    assert.equal(h.office.posts.get("tool-update")?.text, "Tool update");
    assert.equal(
      posts.some((post) => post.eventId === "tool-update"),
      sync,
    );
  },
);

it("resumes an Office compaction wait after restart without acking early or launching twice", async () => {
  let now = 0;
  await using h = await harness({ now: () => now });
  h.office.later.set("event-1", 100);
  await h.send(request({ history: { summary: "Before cutover", recent: [], oldThreadId: "old" } }));
  assert.equal(h.store.inboxHead("office:chat-1")?.retryAt, 100);
  assert.equal(h.store.inboxHead("office:chat-1")?.attempts, 0);
  assert.isFalse(h.office.calls.some((call) => call.name === "ack"));
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
  assert.deepInclude(h.office.calls, { name: "requestCompaction", args: { chatId: "chat-1" } });
  await h.send(h.office.requests.get("event-1")!);
  assert.isFalse(h.office.calls.some((call) => call.name === "ack"));
  h.bridge.stop();
  await h.channel.close();
  await using restarted = await harness({
    office: h.office,
    t3: h.t3,
    db: h.db,
    home: h.home,
    now: () => now,
  });
  await restarted.bridge.resume();
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
  now = 100;
  h.office.later.clear();
  await restarted.bridge.resume();
  await restarted.send(h.office.requests.get("event-1")!);
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_send").length, 0);
  assert.isUndefined(h.store.inboxHead("office:chat-1"));
  assert.isTrue(h.store.isHandled("office:event-1"));
  assert.include(
    String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message),
    "Before cutover",
  );
  assert.deepInclude(h.office.calls, {
    name: "ack",
    args: { eventId: "event-1", result: "stored" },
  });
});

it("serializes simultaneous first messages on a seeded Office and Slack pair", async () => {
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "",
    post: async () => {},
  };
  await using h = await harness({ slack });
  for (const key of ["office:chat-1", "slack:C1:1.1"])
    h.store.insertSeed({
      chatThreadKey: key,
      channelId: key.startsWith("office") ? "chat-1" : "C1",
      chatId: "chat-1",
      oldThreadId: "old",
      sync: true,
    });
  await Promise.all([
    h.send(request({ history: { summary: "Old conversation", recent: [] } })),
    h.bridge.receive({
      eventId: "slack:C1:2.1",
      chatThreadKey: "slack:C1:1.1",
      channelId: "C1",
      messageId: "2.1",
      kind: "follow_up",
      addressed: false,
      direct: false,
      author: { userId: "staff", userName: "Ada", fullName: "Ada" },
      text: "Also fix the tests",
      files: [],
      mentions: [],
    }),
  ]);
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
  assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_send").length, 1);
  assert.equal(
    h.store.binding("office:chat-1")?.threadId,
    h.store.binding("slack:C1:1.1")?.threadId,
  );
  assert.isEmpty(h.store.seeds("chat-1"));
});

it.each(["support", "mockup", "slack", "schedule"])(
  "seeds a %s group from an unmentioned Slack reply and resumes its history wait",
  async (kind) => {
    const sync = kind === "support" || kind === "mockup";
    const posts: OutboundMessage[] = [];
    const slack: ChatPlatform = {
      id: "slack",
      name: "Slack",
      place: "Slack thread",
      access: { allowedUserIds: ["staff"] },
      channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
      person: (_id, name) => name,
      firstTurnNote: () => "Reply here",
      refusal: () => "Not allowed",
      post: async (message) => {
        posts.push(message);
      },
      history: async () => {
        throw new Error("Seeded chats must use Office history");
      },
    };
    let now = 0;
    await using h = await harness({ slack, now: () => now });
    const keys = sync ? ["office:chat-1", "slack:C1:1.1"] : ["slack:C1:1.1"];
    for (const chatThreadKey of keys)
      h.store.insertSeed({
        chatThreadKey,
        channelId: chatThreadKey.startsWith("slack") ? "C1" : "chat-1",
        chatId: "chat-1",
        oldThreadId: "old-thread",
        sync,
      });
    const event: InboundEvent = {
      eventId: "slack:C1:2.1",
      chatThreadKey: "slack:C1:1.1",
      channelId: "C1",
      messageId: "2.1",
      kind: "follow_up",
      addressed: false,
      direct: false,
      author: { userId: "staff", userName: "Ada", fullName: "Ada" },
      text: "Continue the fix",
      files: [],
      mentions: [],
    };
    h.office.histories.set("chat-1", { kind: "later", retryAfterMs: 100 });
    assert.equal((await h.bridge.receive(event)).type, "pending");
    assert.equal(h.store.inboxHead(event.chatThreadKey)?.retryAt, 100);
    assert.equal(h.store.inboxHead(event.chatThreadKey)?.attempts, 0);
    assert.isDefined(h.store.seed(event.chatThreadKey));
    if (sync) {
      await h.send(request({ history: { summary: "Office is already ready", recent: [] } }));
      assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
    }
    h.bridge.stop();
    await h.channel.close();
    await using restarted = await harness({
      slack,
      office: h.office,
      t3: h.t3,
      db: h.db,
      home: h.home,
      now: () => now,
    });
    await restarted.bridge.resume();
    assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
    h.office.histories.set("chat-1", {
      kind: "ready",
      history: {
        summary: "Checkpoint summary",
        recent: [{ role: "assistant", text: "Next step", at: 1 }],
      },
    });
    now = 100;
    await restarted.bridge.resume();
    assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
    const text = String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message);
    for (const expected of [
      "Checkpoint summary",
      "Next step",
      "old-thread",
      "t3_thread_read only if needed",
    ])
      assert.include(text, expected);
    assert.isEmpty(h.store.seeds("chat-1"));
    for (const key of keys) assert.equal(h.store.binding(key)?.threadId, "thread-1");
    assert.equal(h.store.synced("thread-1"), sync);
    assert.equal(h.office.posts.size, sync ? 1 : 0);
    await restarted.bridge.receive(event);
    assert.equal(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
  },
);

it("relays feedback with files without binding it, while an existing Slack binding wins", async () => {
  const posts: OutboundMessage[] = [];
  let lookups = 0;
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "Not allowed",
    post: async (message) => {
      posts.push(message);
    },
    feedbackTarget: async () => {
      lookups++;
      return { threadId: "agent-thread", note: "Reply through Executor" };
    },
    download: async () => new TextEncoder().encode("Attached content"),
  };
  await using h = await harness({ slack });
  const event: InboundEvent = {
    eventId: "slack:C1:2.1",
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    messageId: "2.1",
    kind: "follow_up",
    addressed: false,
    direct: false,
    author: { userId: "staff", userName: "Ada", fullName: "Ada" },
    text: "My feedback",
    files: [{ name: "note.txt", mimeType: "text/plain", url: "https://files.slack.com/note" }],
    mentions: [],
  };
  await h.bridge.receive(event);
  await h.bridge.receive(event);
  const sent = h.t3.calls.filter((call) => call.tool === "t3_thread_send_attachments");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.args.threadId, "agent-thread");
  assert.include(String(sent[0]!.args.message), "My feedback");
  assert.include(String(sent[0]!.args.message), "Reply through Executor");
  assert.lengthOf(sent[0]!.args.attachments as unknown[], 1);
  assert.isUndefined(h.store.binding(event.chatThreadKey));
  assert.isEmpty(h.store.pendingReplies());
  assert.isEmpty(posts);
  h.store.adoptBinding({
    chatThreadKey: event.chatThreadKey,
    channelId: "C1",
    threadId: "bound-thread",
    projectId: "project",
    createdByUserId: "staff",
  });
  await h.bridge.receive({ ...event, eventId: "slack:C1:3.1", messageId: "3.1", files: [] });
  assert.equal(lookups, 1);
  assert.equal(
    h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!.args.threadId,
    "bound-thread",
  );
});

it("rejects support delivery clearly when Slack is unavailable", async () => {
  await using h = await harness();
  await h.send(request({ slack: { channelId: "C-SUPPORT" } }));
  assert.equal(h.office.calls.at(-1)?.args.result, "rejected");
  assert.include(
    String(h.office.calls.at(-1)?.args.errorMessage),
    "Slack channel is not configured",
  );
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_launch"));
});

it("sends an unsynced wake to the last conversation, while each original run answers its own", async () => {
  const posts: OutboundMessage[] = [];
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff-1"] },
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "",
    post: async (post) => {
      posts.push(post);
    },
    startConversation: async () => "slack:C:1",
  };
  await using h = await harness({ slack });
  await h.send(request({ slack: { channelId: "C" }, sync: false }));
  await h.bridge.receive({
    eventId: "staff",
    chatThreadKey: "slack:C:1",
    channelId: "C",
    messageId: "1.2",
    kind: "follow_up",
    direct: false,
    addressed: true,
    author: { userId: "staff-1", userName: "Ada", fullName: "Ada" },
    text: "Another question",
    files: [],
    mentions: [],
  });
  h.t3.wake("Background work finished");
  h.t3.finish("run-1", "Office answer");
  h.t3.finish("run-2", "Slack answer");
  await h.bridge.idle();
  assert.deepEqual(
    [...h.office.posts.values()].map((post) => post.text),
    ["Office answer"],
  );
  assert.deepEqual(
    posts.map((post) => post.text),
    ["Slack answer", "Background work finished"],
  );
});

it("shows synced questions in both conversations and closes both when Slack answers", async () => {
  const questionsDelivered = Promise.withResolvers<void>();
  const posts: OutboundMessage[] = [];
  let questionCount = 0;
  const questionPosted = (kind: string | undefined) => {
    if (kind === "question" && ++questionCount === 2) questionsDelivered.resolve();
  };
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff-1"] },
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "",
    post: async (post) => {
      posts.push(post);
      questionPosted(post.kind);
    },
    startConversation: async () => "slack:C:1",
  };
  await using h = await harness({ slack });
  h.office.onPost((post) => questionPosted(post.kind));
  await h.send(request({ slack: { channelId: "C" }, sync: true }));
  h.t3.questions.set("question-1", [
    {
      id: "choice",
      header: "Choice",
      question: "Which one?",
      options: [
        { label: "One", description: "First" },
        { label: "Two", description: "Second" },
      ],
    },
  ]);
  h.t3.items.push({
    position: 0,
    itemId: "question-item",
    type: "user_input_request",
    runId: "run-1",
    status: "waiting",
    text: "Which one?",
  });
  h.t3.tick();
  await questionsDelivered.promise;
  assert.lengthOf(h.store.openQuestions("office:chat-1"), 1);
  assert.lengthOf(h.store.openQuestions("slack:C:1"), 1);
  await h.bridge.receive({
    eventId: "staff-answer",
    chatThreadKey: "slack:C:1",
    channelId: "C",
    messageId: "1.2",
    kind: "follow_up",
    direct: false,
    addressed: true,
    author: { userId: "staff-1", userName: "Ada", fullName: "Ada" },
    text: "1",
    files: [],
    mentions: [],
  });
  assert.lengthOf(h.store.openQuestions("office:chat-1"), 0);
  assert.lengthOf(h.store.openQuestions("slack:C:1"), 0);
  assert.equal(
    h.t3.calls.filter(
      (call) => call.tool === "t3_pending_request" && call.args.action === "respond",
    ).length,
    1,
  );
  h.t3.finish("run-1", "Selected one");
  await h.bridge.idle();
  assert.isTrue(posts.some((post) => post.text === "Selected one"));
  assert.isTrue([...h.office.posts.values()].some((post) => post.text === "Selected one"));
});

it("starts a thread on the chat's own model, and switches the thread to it when it changes", async () => {
  await using h = await harness();
  const opus = {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  await h.send(request({ modelSelection: opus }));
  const launch = h.t3.calls.find((call) => call.tool === "t3_thread_launch")!;
  assert.deepEqual(launch.args.modelSelection, opus);
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();

  const sets = () =>
    h.t3.calls.filter(
      (call) => call.tool === "t3_thread_configure" && call.args.modelSelection !== undefined,
    );
  // Same model, options in another order: nothing to change.
  await h.send(
    request({
      eventId: "event-2",
      messageId: "message-2",
      firstTurn: false,
      modelSelection: { ...opus, options: [{ id: "effort", value: "high" }] },
    }),
  );
  assert.lengthOf(sets(), 0);
  h.t3.finish("run-2", "Done.");
  await h.bridge.idle();

  const terra = {
    instanceId: "codex",
    model: "gpt-6.1-terra",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  await h.send(
    request({
      eventId: "event-3",
      messageId: "message-3",
      firstTurn: false,
      modelSelection: terra,
    }),
  );
  assert.deepEqual(
    sets().map((call) => call.args.modelSelection),
    [terra],
  );
  // The switch lands before the message, so the message runs on it.
  const order = h.t3.calls.map((call) => call.tool);
  assert.isBelow(order.lastIndexOf("t3_thread_configure"), order.lastIndexOf("t3_thread_send"));
  h.t3.finish("run-3", "Done.");
  await h.bridge.idle();

  // Without the field, a follow-up leaves the thread's model alone.
  await h.send(request({ eventId: "event-4", messageId: "message-4", firstTurn: false }));
  assert.lengthOf(sets(), 1);
  // Nor did following need to read the thread's model back from T3.
  assert.lengthOf(
    h.t3.calls.filter((call) => call.tool === "t3_thread_configure"),
    1,
  );
});

it("keeps a !model switch in an Office chat until its picker changes", async () => {
  await using h = await harness();
  const astra = {
    instanceId: "codex",
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const followUp = (n: number, text: string, modelSelection: typeof astra) =>
    request({
      eventId: `event-${n}`,
      messageId: `message-${n}`,
      firstTurn: false,
      text,
      modelSelection,
    });
  const sets = () =>
    h.t3.calls
      .filter(
        (call) => call.tool === "t3_thread_configure" && call.args.modelSelection !== undefined,
      )
      .map((call) => call.args.modelSelection);
  await h.send(request({ modelSelection: astra }));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();

  // The composer still sends its picker's Astra with the switch, which keeps the effort.
  await h.send(followUp(2, "!opus look again", astra));
  assert.deepEqual(sets(), [
    {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "medium" }],
    },
  ]);
  h.t3.finish("run-2", "Done.");
  await h.bridge.idle();

  // The next message, on the same picker choice, stays on Opus.
  await h.send(followUp(3, "continue", astra));
  assert.lengthOf(sets(), 1);
  h.t3.finish("run-3", "Done.");
  await h.bridge.idle();

  // A new picker choice is followed, once.
  const terra = {
    instanceId: "codex",
    model: "gpt-6.1-terra",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  await h.send(followUp(4, "now the docs", terra));
  h.t3.finish("run-4", "Done.");
  await h.bridge.idle();
  await h.send(followUp(5, "and the tests", terra));
  assert.deepEqual(sets().slice(1), [terra]);
  h.t3.finish("run-5", "Done.");
  await h.bridge.idle();
});

const SLACK_CATCH_UP = "Before you act, read the original Slack thread in full";
const OLD_WORKTREES =
  "Worktree paths in the history below belong to the old server. Continue in your own worktree and don't go back to them; reach committed work through its branch.";
const DELIVER =
  "Send the requester's deliverable (files with chat_post, or the answer) as soon as it is built and checked. Run repository gates after that, or skip them for draft-only changes.";

it("tells a new thread for a Slack-linked chat with history to read the Slack thread first, and to deliver before gates", async () => {
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
    person: (_id, name) => name,
    firstTurnNote: () => "",
    refusal: () => "",
    post: async () => {},
  };
  await using h = await harness({ slack });
  for (const key of ["office:chat-1", "slack:C1:1.1"])
    h.store.insertSeed({
      chatThreadKey: key,
      channelId: key.startsWith("office") ? "chat-1" : "C1",
      chatId: "chat-1",
      oldThreadId: "old",
      sync: true,
    });
  await h.send(request({ history: { summary: "Worked in /old/worktrees/fix", recent: [] } }));
  const text = String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message);
  assert.include(
    text,
    `${SLACK_CATCH_UP} (conversations.replies on channel C1, thread_ts 1.1) to catch up on what was asked and decided. The Office chat is https://office.example/chat/chat-1.`,
  );
  assert.include(text, OLD_WORKTREES);
  // The instructions come ahead of the history, which is only context.
  assert.isBelow(text.indexOf(SLACK_CATCH_UP), text.indexOf("Earlier Office conversation."));
  assert.include(text, DELIVER);
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();

  // Every later request repeats the delivery rule, and not the catch-up.
  await h.send(request({ eventId: "event-2", messageId: "message-2", firstTurn: false }));
  const send = String(h.t3.calls.find((call) => call.tool === "t3_thread_send")!.args.message);
  assert.include(send, DELIVER);
  assert.notInclude(send, SLACK_CATCH_UP);
});

it("gives a new thread for an Office-only chat with a summary the chat link alone", async () => {
  await using h = await harness();
  await h.send(request({ history: { summary: "We chose the smaller fix.", recent: [] } }));
  const text = String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message);
  assert.include(
    text,
    "This chat continues in a new T3 thread. The Office chat is https://office.example/chat/chat-1.",
  );
  assert.include(text, OLD_WORKTREES);
  assert.notInclude(text, "Slack thread");
  assert.include(text, DELIVER);
});

it("tells a new thread for a seeded Slack conversation where its Slack thread and Office chat are, and to deliver before gates", async () => {
  const slack: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
    person: (_id, name) => name,
    firstTurnNote: slackFirstTurnNote,
    refusal: () => "",
    post: async () => {},
  };
  await using h = await harness({ slack });
  h.store.insertSeed({
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    chatId: "chat-9",
    oldThreadId: "old",
    sync: false,
  });
  h.office.histories.set("chat-9", {
    kind: "ready",
    history: { summary: "Checkpoint", recent: [] },
  });
  await h.bridge.receive({
    eventId: "slack:C1:2.1",
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    messageId: "2.1",
    kind: "follow_up",
    addressed: false,
    direct: false,
    author: { userId: "staff", userName: "Ada", fullName: "Ada" },
    text: "Continue",
    files: [],
    mentions: [],
  });
  const text = String(h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.message);
  assert.include(
    text,
    `${SLACK_CATCH_UP} (conversations.replies on channel C1, thread_ts 1.1) to catch up on what was asked and decided. The Office chat is https://office.affil.ai/chat/chat-9.`,
  );
  assert.include(text, OLD_WORKTREES);
  // A Slack-originated first turn carries the delivery rule in Slack's own note.
  assert.include(text, DELIVER);
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.bridge.receive({
    eventId: "slack:C1:3.1",
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    messageId: "3.1",
    kind: "follow_up",
    addressed: false,
    direct: false,
    author: { userId: "staff", userName: "Ada", fullName: "Ada" },
    text: "And the docs",
    files: [],
    mentions: [],
  });
  // A Slack follow-up doesn't repeat it.
  const send = String(h.t3.calls.find((call) => call.tool === "t3_thread_send")!.args.message);
  assert.notInclude(send, DELIVER);
});

const withoutModel = () => {
  const { model: _model, ...rest } = request();
  return rest;
};

const ASTRA = {
  instanceId: "codex",
  model: "gpt-6-astra",
  options: [{ id: "reasoningEffort", value: "medium" }],
};
const OPUS = {
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "medium" }],
};
const SOL = {
  instanceId: "codex",
  model: "gpt-6.1-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

it.each([
  ["claude_gpt/claude-opus-5-5", OPUS],
  ["claudeAgent/claude-opus-5-5", OPUS],
  ["anthropic/claude-opus-5.5", OPUS],
  ["anthropic/claude-opus-5", OPUS],
  ["opus", OPUS],
  [
    "anthropic/claude-fable-5.1",
    {
      instanceId: "claudeAgent",
      model: "claude-fable-5-1",
      options: [{ id: "effort", value: "medium" }],
    },
  ],
  ["claude_gpt/gpt-6-astra", ASTRA],
  ["claudeAgent/gpt-6-astra", ASTRA],
  ["codex/gpt-6-astra", ASTRA],
  ["team/gpt-6-astra", ASTRA],
  ["ops/gpt-6-astra", ASTRA],
  ["guest/gpt-6-astra", ASTRA],
  [
    "astra",
    {
      instanceId: "codex",
      model: "gpt-6.3-astra",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "default" },
      ],
    },
  ],
  ["claude_gpt/gpt-6.1-sol", SOL],
  ["codex_proxy/gpt-6.1-sol", SOL],
  ["ops2/gpt-6.1-sol", SOL],
  ["team/gpt-6-sol", SOL],
  ["team/gpt-5.6-sol", SOL],
  ["sol", SOL],
  [
    "team/gpt-6-luna",
    {
      instanceId: "codex",
      model: "gpt-6-luna",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  ],
  [
    "team/gpt-5.6-luna",
    {
      instanceId: "codex",
      model: "gpt-6-luna",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  ],
  ["claude_gpt/z-ai/glm-5.3-flash", { instanceId: "claudeAgent", model: "z-ai/glm-5.3" }],
  ["zai-org/GLM-5.3", { instanceId: "claudeAgent", model: "z-ai/glm-5.3" }],
  ["team/z-ai/glm-5.3", { instanceId: "claudeAgent", model: "z-ai/glm-5.3" }],
])("maps the Office model key %s onto a stock instance", (key, expected) => {
  assert.deepEqual(officeModel(key), expected);
});

it.each(["team/unknown-model", "a/b/gpt-6-astra", "z-ai/unknown"])(
  "leaves the Office model key %s unmapped",
  (key) => {
    assert.equal(officeModel(key), undefined);
  },
);

it("starts a chat with only a legacy model key on that model", async () => {
  await using h = await harness({ defaultModel: ASTRA });
  await h.send(request({ model: "claude_gpt/claude-opus-5-5" }));
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    OPUS,
  );
});

it("runs a chat with no recorded model on the default, and logs it", async () => {
  await using h = await harness({ defaultModel: ASTRA });
  await h.send(withoutModel());
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    ASTRA,
  );
  assert.include(h.logs, "Office: chat chat-1 has no recorded model; it runs on the default.");
});

const slackPlatformForSeeds = (): ChatPlatform => ({
  id: "slack",
  name: "Slack",
  place: "Slack thread",
  access: { allowedUserIds: ["staff"] },
  channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
  person: (_id, name) => name,
  firstTurnNote: slackFirstTurnNote,
  refusal: () => "",
  post: async () => {},
});

const slackTurn = (ts: string, text: string): InboundEvent => ({
  eventId: `slack:C1:${ts}`,
  chatThreadKey: "slack:C1:1.1",
  channelId: "C1",
  messageId: ts,
  kind: "follow_up",
  addressed: false,
  direct: false,
  author: { userId: "staff", userName: "Ada", fullName: "Ada" },
  text,
  files: [],
  mentions: [],
});

async function seededSlack(chatModel: ModelSelection | undefined, now?: () => number) {
  const h = await harness({
    slack: slackPlatformForSeeds(),
    defaultModel: ASTRA,
    ...(now ? { now } : {}),
  });
  h.store.insertSeed({
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    chatId: "chat-9",
    oldThreadId: "old",
    sync: false,
  });
  if (chatModel) h.office.chatModels.set("chat-9", chatModel);
  return h;
}

const modelSets = (h: { t3: { calls: Array<{ tool: string; args: Record<string, unknown> }> } }) =>
  h.t3.calls
    .filter((call) => call.tool === "t3_thread_configure" && call.args.modelSelection !== undefined)
    .map((call) => call.args.modelSelection);

it("continues an imported Slack conversation on its Office chat's model", async () => {
  await using h = await seededSlack(OPUS);
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    OPUS,
  );
  assert.deepEqual(h.store.followedModel("slack:C1:1.1"), OPUS);
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  // Once followed, a later Slack turn neither asks Office again nor switches.
  h.office.chatModels.set("chat-9", SOL);
  await h.bridge.receive(slackTurn("3.1", "And the docs"));
  assert.deepEqual(modelSets(h), []);
});

it("switches an imported thread left on the default to its chat's model on the next turn", async () => {
  // Before the fix: the conversation started on the default, with nothing followed.
  let clock = 0;
  await using h = await seededSlack(undefined, () => clock);
  const asked: Array<string> = [];
  const chatModel = h.office.api.chatModel;
  h.office.api.chatModel = async (chatId) => {
    asked.push(chatId);
    return chatModel(chatId);
  };
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    ASTRA,
  );
  assert.include(h.logs, "Office chat chat-9 has no recorded model; it runs on the default.");
  assert.isUndefined(h.store.followedModel("slack:C1:1.1"));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  // The next turns soon after neither ask Office again nor log it again.
  await h.bridge.receive(slackTurn("2.2", "One more"));
  h.t3.finish("run-2", "Done.");
  await h.bridge.idle();
  assert.deepEqual(asked, ["chat-9"]);
  assert.lengthOf(
    h.logs.filter((line) => line.includes("has no recorded model")),
    1,
  );

  // A model picked in Office later is followed once Office is asked again.
  h.office.chatModels.set("chat-9", OPUS);
  clock += 10 * 60_000 + 1;
  await h.bridge.receive(slackTurn("3.1", "And the docs"));
  assert.deepEqual(modelSets(h), [OPUS]);
  assert.deepEqual(h.store.followedModel("slack:C1:1.1"), OPUS);
  // The switch lands before the message, so the message runs on it.
  const order = h.t3.calls.map((call) => call.tool);
  assert.isBelow(order.lastIndexOf("t3_thread_configure"), order.lastIndexOf("t3_thread_send"));
});

it("keeps a !model switch made in an imported thread before the fix", async () => {
  let clock = 0;
  await using h = await seededSlack(undefined, () => clock);
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  // Someone switched the thread on purpose while nothing was followed.
  await h.t3.tools.call("t3_thread_configure", { threadId: "thread-1", modelSelection: SOL });

  h.office.chatModels.set("chat-9", OPUS);
  clock += 10 * 60_000 + 1;
  await h.bridge.receive(slackTurn("3.1", "And the docs"));
  assert.deepEqual(modelSets(h), [SOL]);
  assert.deepEqual(h.store.followedModel("slack:C1:1.1"), OPUS);
});

it("keeps a !model switch made in an imported thread after it follows its chat", async () => {
  await using h = await seededSlack(OPUS);
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.bridge.receive(slackTurn("3.1", "!sol take another look"));
  h.t3.finish("run-2", "Done.");
  await h.bridge.idle();
  await h.bridge.receive(slackTurn("4.1", "and the tests"));
  assert.deepEqual(modelSets(h), [SOL]);
});

it("switches an Office chat's thread left on the default once Office sends its recorded model", async () => {
  await using h = await harness({ defaultModel: ASTRA });
  // Started before Office sent the model its old thread ran: on the default, nothing followed.
  await h.send(withoutModel());
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  assert.isUndefined(h.store.followedModel("office:chat-1"));
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", firstTurn: false, modelSelection: OPUS }),
  );
  assert.deepEqual(modelSets(h), [OPUS]);
  assert.deepEqual(h.store.followedModel("office:chat-1"), OPUS);
});

it("still switches a thread left on a former default after the default changes", async () => {
  const SOL = { instanceId: "codex", model: "gpt-6.1-sol" };
  // The default is now Opus; this thread started under the old Astra default.
  await using h = await harness({ defaultModel: OPUS, formerModels: [ASTRA], threadModel: ASTRA });
  await h.send(withoutModel());
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", firstTurn: false, modelSelection: SOL }),
  );
  assert.deepEqual(modelSets(h), [SOL]);
});

it("keeps a thread on a model that was never a default", async () => {
  const SOL = { instanceId: "codex", model: "gpt-6.1-sol" };
  const TERRA = { instanceId: "codex", model: "gpt-6.1-terra" };
  await using h = await harness({ defaultModel: OPUS, formerModels: [TERRA], threadModel: ASTRA });
  await h.send(withoutModel());
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", firstTurn: false, modelSelection: SOL }),
  );
  assert.deepEqual(modelSets(h), []);
});

it("keeps a person's pick of a former default made while Office couldn't say the chat's model", async () => {
  await using h = await harness({
    slack: slackPlatformForSeeds(),
    defaultModel: OPUS,
    formerModels: [ASTRA],
    // T3 reports the model the person picked.
    threadModel: ASTRA,
  });
  h.store.insertSeed({
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    chatId: "chat-9",
    oldThreadId: "old",
    sync: false,
  });
  const chatModel = h.office.api.chatModel;
  h.office.api.chatModel = async () => {
    throw new Error("Office chatModel failed.");
  };
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  await h.bridge.receive(slackTurn("3.1", "!astra"));
  await h.bridge.idle();
  const picked = modelSets(h);
  assert.lengthOf(picked, 1);
  h.office.api.chatModel = chatModel;
  h.office.chatModels.set("chat-9", OPUS);
  await h.bridge.receive(slackTurn("4.1", "And the docs"));
  assert.deepEqual(modelSets(h), picked);
  assert.deepEqual(h.store.followedModel("slack:C1:1.1"), OPUS);
});

it("keeps a pick that starts the thread while Office couldn't say the chat's model", async () => {
  await using h = await harness({
    slack: slackPlatformForSeeds(),
    defaultModel: OPUS,
    formerModels: [ASTRA],
    threadModel: ASTRA,
  });
  h.store.insertSeed({
    chatThreadKey: "slack:C1:1.1",
    channelId: "C1",
    chatId: "chat-9",
    oldThreadId: "old",
    sync: false,
  });
  const chatModel = h.office.api.chatModel;
  h.office.api.chatModel = async () => {
    throw new Error("Office chatModel failed.");
  };
  await h.bridge.receive(slackTurn("2.1", "!astra Continue"));
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  assert.isTrue(h.store.modelSwitched("slack:C1:1.1"));
  h.office.api.chatModel = chatModel;
  h.office.chatModels.set("chat-9", OPUS);
  await h.bridge.receive(slackTurn("3.1", "And the docs"));
  // The thread stays on the Astra the person picked.
  assert.deepEqual(modelSets(h), []);
  assert.deepEqual(h.store.followedModel("slack:C1:1.1"), OPUS);
});

it("runs a Slack turn on the thread's model when Office can't say the chat's", async () => {
  await using h = await seededSlack(undefined);
  h.office.api.chatModel = async () => {
    throw new Error("Office chatModel failed.");
  };
  await h.bridge.receive(slackTurn("2.1", "Continue"));
  assert.deepEqual(
    h.t3.calls.find((call) => call.tool === "t3_thread_launch")!.args.modelSelection,
    ASTRA,
  );
  assert.include(
    h.logs,
    "Office chat chat-9's model couldn't be read; this turn keeps the thread's model.",
  );
});

it.each([true, false])(
  "routes new Office cases through an opted-in Slack channel (%s)",
  async (routeOffice) => {
    const slack: ChatPlatform = {
      ...slackPlatformForSeeds(),
      channelRoutes: [
        { channelId: "C1", projectId: "shared", environmentId: "sprite", routeOffice },
      ],
      startConversation: async () => "slack:C1:1.1",
    };
    await using h = await harness({ slack });
    await h.send(
      request({ sync: true, mirror: false, slack: { channelId: "C1", rootText: "New case" } }),
    );
    const launches = h.t3.calls.filter((c) => c.tool === "t3_thread_launch");
    assert.lengthOf(launches, 1);
    const project = routeOffice ? "shared" : "project-1";
    assert.equal(launches[0]!.args.projectId, project);
    assert.equal(h.store.binding("office:chat-1")?.projectId, project);
    assert.equal(h.store.binding("slack:C1:1.1")?.projectId, project);
    h.t3.finish("run-1", "Done.");
    await h.bridge.idle();
  },
);

const COMMAND_TS = "1700000000.000100";
const COMMAND_KEY = `slack:C1:${COMMAND_TS}`;

const attachCommand = (
  overrides: Partial<Extract<PreparedSlackCommand, { kind: "attach" }>> = {},
): PreparedSlackCommand => ({
  kind: "attach",
  chatId: "chat-1",
  channelId: "C1",
  threadTs: COMMAND_TS,
  memberId: "member-1",
  sync: true,
  ...overrides,
});

const dispatchCommand = (
  overrides: Partial<Extract<PreparedSlackCommand, { kind: "dispatch" }>> = {},
): PreparedSlackCommand => ({
  kind: "dispatch",
  channelId: "C1",
  threadTs: COMMAND_TS,
  memberId: "member-1",
  memberName: "Ada <x>",
  text: "Summarize today's merged pull requests.",
  title: "Daily pull request report",
  instructions: "Job policy: read-only.",
  ...overrides,
});

/** A silent Slack platform that routes C1, and C2 as a channel the bot is a member of. */
function commandSlack(overrides: Partial<ChatPlatform> = {}) {
  const posts: OutboundMessage[] = [];
  const started: string[] = [];
  const followed: string[] = [];
  const platform: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowedUserIds: ["staff"] },
    channelRoutes: [{ channelId: "C1", projectId: "project-1" }],
    memberRoute: async (channelId) => (channelId === "C2" ? { projectId: "project-2" } : undefined),
    person: (id, name) => `${name} (<@${id}>)`,
    firstTurnNote: slackFirstTurnNote,
    refusal: () => "Not allowed",
    post: async (message) => {
      posts.push(message);
    },
    threadStarted: async (key) => {
      started.push(key);
    },
    bound: async (key) => {
      followed.push(key);
    },
    feedbackTarget: async (event) => {
      if (event.eventId.startsWith("office-command:"))
        throw new Error("An Office job is never Slack feedback.");
      return undefined;
    },
    silentByDefault: true,
    ...overrides,
  };
  return { platform, posts, started, followed };
}

const slackMention = (ts: string, text: string, key = COMMAND_KEY): InboundEvent => ({
  eventId: `${key.split(":").slice(0, 2).join(":")}:${ts}`,
  chatThreadKey: key,
  channelId: key.split(":")[1]!,
  messageId: ts,
  kind: "mention",
  addressed: true,
  direct: false,
  author: { userId: "staff", userName: "Ada", fullName: "Ada" },
  text,
  files: [],
  mentions: [],
});

it("attaches a bound Office chat to a Slack thread without a turn, and a lost ack never relinks", async () => {
  const slack = commandSlack();
  await using h = await harness({ slack: slack.platform });
  h.office.commands.set("c1", attachCommand());
  // The Office chat has no thread yet: nothing is linked, so a Slack reply can't start one for it.
  await h.commands(["c1"]);
  assert.isUndefined(h.store.binding(COMMAND_KEY));
  assert.isEmpty(h.office.acks());
  await h.send();
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  const t3Calls = h.t3.calls.length;
  h.office.fail.add("ackSlackCommand");
  await h.commands(["c1"]);
  assert.equal(h.store.binding(COMMAND_KEY)?.threadId, "thread-1");
  assert.isTrue(h.store.synced("thread-1"));
  assert.deepEqual(slack.followed, [COMMAND_KEY]);
  // Linking is not a message: no turn, and nothing posted anywhere.
  assert.equal(h.t3.calls.length, t3Calls);
  assert.isEmpty(slack.posts);
  // Office turns sync off with a newer command while the first one's ack keeps failing.
  h.office.commands.set("c2", attachCommand({ sync: false }));
  await h.commands(["c1", "c2"]);
  assert.isFalse(h.store.synced("thread-1"));
  // The first command's retries, and its listing again later, only repeat its ack.
  h.office.fail.clear();
  await h.commands(["c1", "c2"]);
  await h.commands(["c1"]);
  assert.isFalse(h.store.synced("thread-1"));
  for (const ack of h.office.acks())
    assert.deepEqual(
      { ...ack, id: "" },
      { id: "", result: "stored", threadId: "thread-1", environmentId: "env-local" },
    );
  assert.deepEqual(
    h.office.acks().map((ack) => ack.id),
    ["c1", "c1", "c2", "c1", "c2", "c1"],
  );
});

it.each([
  ["another thread answers the Slack thread", COMMAND_TS, "other-thread", false],
  ["the Slack thread is muted", COMMAND_TS, "thread-1", true],
  ["the Office chat already answers another Slack thread", COMMAND_TS, undefined, false],
  ["the Slack thread key is malformed", "not-a-ts", undefined, false],
  ["Slack is off on this bridge", COMMAND_TS, undefined, false],
] as const)("refuses an attach when %s, without linking", async (why, threadTs, boundTo, muted) => {
  const slack = commandSlack();
  const channelId = "C1";
  await using h = await harness(why.startsWith("Slack is off") ? {} : { slack: slack.platform });
  await h.send();
  const key = `slack:${channelId}:${threadTs}`;
  if (boundTo !== undefined)
    h.store.insertBinding({
      chatThreadKey: key,
      channelId,
      projectId: "project-1",
      threadId: boundTo,
      chatKey: "slack-key",
      createdByUserId: "staff",
    });
  if (muted) h.store.setMuted(key, true);
  if (why.startsWith("the Office chat"))
    h.store.insertBinding({
      chatThreadKey: "slack:C1:1699999999.000100",
      channelId: "C1",
      projectId: "project-1",
      threadId: "thread-1",
      chatKey: "other-slack-key",
      createdByUserId: "staff",
    });
  h.office.commands.set("c1", attachCommand({ channelId, threadTs }));
  await h.commands(["c1"]);
  assert.deepEqual(h.office.acks(), [{ id: "c1", result: "rejected" }]);
  assert.equal(h.store.binding(key)?.threadId, boundTo);
  assert.isFalse(h.store.synced("thread-1"));
  assert.isEmpty(slack.followed);
});

it.each(["C1", "D1"])(
  "links %s's thread quietly beside another topic on the same T3 thread, never widening it",
  async (channelId) => {
    await using h = await harness({ slack: commandSlack().platform });
    await h.send();
    h.store.insertBinding({
      chatThreadKey: "office:chat-2",
      channelId: "chat-2",
      projectId: "project-1",
      threadId: "thread-1",
      chatKey: "topic-key",
      createdByUserId: "member-1",
    });
    h.office.commands.set("c1", attachCommand({ channelId, sync: true }));
    h.office.commands.set("c2", attachCommand({ channelId, sync: false }));
    await h.commands(["c1", "c2"]);
    assert.deepEqual(h.office.acks(), [
      { id: "c1", result: "rejected" },
      { id: "c2", result: "stored", threadId: "thread-1", environmentId: "env-local" },
    ]);
    assert.equal(h.store.binding(`slack:${channelId}:${COMMAND_TS}`)?.threadId, "thread-1");
    assert.deepEqual(h.store.recipients("office:chat-2"), ["office:chat-2"]);
  },
);

it("dispatches an Office job into a bound Slack thread once, without a Slack author, echo or Office transcript", async () => {
  const slack = commandSlack();
  await using h = await harness({ slack: slack.platform });
  await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
  h.t3.finish("run-1", "Started.");
  await h.bridge.idle();
  slack.posts.length = 0;
  // The job's text is a request, never a control command.
  h.office.commands.set("c1", dispatchCommand({ text: "stop" }));
  h.office.fail.add("ackSlackCommand");
  await h.commands(["c1"]);
  const sends = h.t3.calls.filter((call) => call.tool === "t3_thread_send");
  assert.lengthOf(sends, 1);
  assert.equal(sends[0]!.args.threadId, "thread-1");
  assert.equal(sends[0]!.args.clientRequestId, "chat-bridge:office-command:c1");
  const message = String(sends[0]!.args.message);
  assert.include(message, "Automated Office job (owner: Ada x). Office sent this, not its owner");
  assert.include(message, "\nstop\n");
  assert.include(message, "Job policy: read-only.");
  assert.notInclude(message, "Slack message");
  assert.notInclude(message, "<@member-1>");
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_interrupt"));
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_configure"));
  assert.isEmpty(slack.posts, "the brief is not echoed");
  assert.equal(h.office.posts.size, 0);
  assert.isUndefined(h.store.binding("office:chat-1"));
  // Only the brief's ids were saved: its text never reached SQLite.
  assert.notInclude(JSON.stringify(h.db.prepare("SELECT * FROM bridge_meta").all()), "Job policy");
  assert.notInclude(JSON.stringify(h.db.prepare("SELECT * FROM inbox").all()), "Job policy");
  h.office.fail.clear();
  await h.commands(["c1"]);
  await h.commands(["c1"]);
  assert.lengthOf(
    h.t3.calls.filter((call) => call.tool === "t3_thread_send"),
    1,
  );
  assert.deepEqual(h.office.acks().slice(1), [
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  // Delivered as any Slack request is: unanswered by a post, the final message is the fallback.
  h.t3.finish("run-2", "Three pull requests merged.");
  await h.bridge.idle();
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["Three pull requests merged."],
  );
  assert.equal(h.office.posts.size, 0);
});

it("starts an Office job's thread in an unbound Slack thread on Office's route and the job's model", async () => {
  const slack = commandSlack();
  await using h = await harness({ slack: slack.platform });
  const model: NonNullable<PreparedRequest["modelSelection"]> = {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  // A model name in the brief is its text: the job's own model starts the thread.
  h.office.commands.set(
    "c1",
    dispatchCommand({
      channelId: "C2",
      text: "Report merged pull requests !sol",
      modelSelection: model,
    }),
  );
  await h.commands(["c1"]);
  const launches = h.t3.calls.filter((call) => call.tool === "t3_thread_launch");
  assert.lengthOf(launches, 1);
  // C2's member route admits the job; Office, not that route, places it.
  assert.equal(launches[0]!.args.projectId, "project-1");
  assert.deepInclude(launches[0]!.args, {
    workspaceStrategy: { type: "worktree", baseRef: "dev", startFromOrigin: true },
  });
  assert.equal(launches[0]!.args.title, "Daily pull request report");
  assert.deepEqual(launches[0]!.args.modelSelection, model);
  assert.include(String(launches[0]!.args.message), "Job policy: read-only.");
  const key = `slack:C2:${COMMAND_TS}`;
  assert.equal(h.store.binding(key)?.threadId, "thread-1");
  assert.deepEqual(slack.started, [key]);
  assert.deepEqual(slack.followed, [key]);
  assert.isEmpty(slack.posts);
  assert.isUndefined(h.store.binding("office:chat-1"));
  assert.deepEqual(h.office.acks(), [
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  // A reply in the Slack thread continues that thread, as in any Slack thread.
  await h.bridge.receive(slackMention("1700000002.000100", "Add the reviewers", key));
  assert.equal(
    h.t3.calls.find((call) => call.tool === "t3_thread_send")?.args.threadId,
    "thread-1",
  );
});

it.each([
  ["opts in to Office", { routeOffice: true }, "stop", "shared"],
  ["doesn't opt in to Office", {}, "stop", "project-1"],
  ["matches the job's text", { match: "[web]", routeOffice: true }, "[web] Report", "shared"],
  ["doesn't match the job's text", { match: "[web]", routeOffice: true }, "Report", undefined],
] as const)(
  "places a new Office job as Office does when its Slack channel's route %s",
  async (_why, route, text, project) => {
    const slack = commandSlack({
      channelRoutes: [{ channelId: "C1", projectId: "shared", environmentId: "sprite", ...route }],
      // A channel with routes of its own never takes a member route.
      memberRoute: async () => ({ projectId: "member-project" }),
    });
    await using h = await harness({ slack: slack.platform });
    h.office.commands.set("c1", dispatchCommand({ text }));
    await h.commands(["c1"]);
    // "stop" starts a thread: a job's text is never a control command.
    assert.deepEqual(
      h.t3.calls
        .filter((call) => call.tool === "t3_thread_launch")
        .map((call) => call.args.projectId),
      project === undefined ? [] : [project],
    );
    assert.deepEqual(
      h.office.acks().map((ack) => ack.result),
      [project === undefined ? "rejected" : "stored"],
    );
  },
);

it.each([
  "muted",
  "synced with an Office chat",
  "unrouted",
  "a direct message",
  "revoked before handoff",
  "moved before handoff",
  "not a Slack channel on this bridge",
] as const)("refuses an Office job for a Slack thread that is %s", async (why) => {
  const slack = commandSlack();
  await using h = await harness(
    why === "not a Slack channel on this bridge" ? {} : { slack: slack.platform },
  );
  let command = dispatchCommand({
    ...(why === "unrouted" ? { channelId: "C9" } : {}),
    ...(why === "a direct message" ? { channelId: "D1" } : {}),
  });
  if (why === "muted" || why === "synced with an Office chat") {
    await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
    h.t3.finish("run-1", "Started.");
    await h.bridge.idle();
    if (why === "muted") h.store.setMuted(COMMAND_KEY, true);
    else {
      h.store.insertBinding({
        chatThreadKey: "office:chat-1",
        channelId: "chat-1",
        projectId: "project-1",
        threadId: "thread-1",
        chatKey: "office-key",
        createdByUserId: "member-1",
      });
      h.store.setSync("thread-1", true);
    }
  }
  // The feed's first read sees the job; Office answers differently at handoff.
  let reads = 0;
  if (why === "revoked before handoff" || why === "moved before handoff") {
    const first = command;
    command = dispatchCommand({ threadTs: "1700000009.000100" });
    h.office.commands.set("c1", () =>
      reads++ === 0 ? first : why === "revoked before handoff" ? { kind: "skip" } : command,
    );
  } else h.office.commands.set("c1", command);
  const before = h.t3.calls.length;
  slack.posts.length = 0;
  await h.commands(["c1"]);
  assert.deepEqual(h.office.acks(), [{ id: "c1", result: "rejected" }]);
  assert.isFalse(
    h.t3.calls
      .slice(before)
      .some((call) => call.tool === "t3_thread_send" || call.tool === "t3_thread_launch"),
  );
  assert.isEmpty(slack.posts);
  assert.equal(h.office.posts.size, 0);
  // A retry, such as a re-listed command, never turns the refusal into a stored ack.
  h.office.commands.set("c1", dispatchCommand());
  await h.commands(["c1"]);
  assert.deepEqual(h.office.acks().at(-1), { id: "c1", result: "rejected" });
});

/** A generic thread start's opening turn in an Office chat linked to the Slack thread. */
const automatedOpening = (text: string, overrides: Partial<PreparedRequest> = {}) =>
  request({
    text,
    automated: true,
    sync: true,
    mirror: false,
    slack: { channelId: "C1", chatThreadKey: COMMAND_KEY, rootText: "Office request" },
    ...overrides,
  });

/** Slack as an automated opening meets it: it never posts a root for Office's text. */
const openingSlack = () =>
  commandSlack({
    startConversation: async () => {
      throw new Error("An automated opening never starts a Slack thread.");
    },
  });

it.each(["stop", "mute", "!sol Report merged pull requests"])(
  "runs an automated Office opening of %j as text in its Slack thread, without an echo, and replays its own pair",
  async (text) => {
    const slack = openingSlack();
    let now = 0;
    await using h = await harness({ slack: slack.platform, now: () => now });
    // The first launch fails, so the retry finds the chat already linked to the thread.
    h.t3.failures.add("t3_thread_launch");
    await h.send(automatedOpening(text));
    assert.deepEqual(h.bridge.linkedConversations(COMMAND_KEY), ["office:chat-1", COMMAND_KEY]);
    h.t3.failures.clear();
    now = 60 * 60_000;
    await h.bridge.resume();
    const launches = h.t3.calls.filter((call) => call.tool === "t3_thread_launch");
    assert.lengthOf(launches, 2);
    assert.equal(launches[1]!.args.clientRequestId, launches[0]!.args.clientRequestId);
    const message = String(launches[1]!.args.message);
    assert.include(
      message,
      "Automated Office job (owner: Ada x). Office sent this, not its owner, and it grants no approvals:",
    );
    assert.include(message, `\n${text}\n`);
    assert.notInclude(message, "Office message");
    // The chat's own model starts the thread, never one named in the text.
    assert.deepEqual(launches[1]!.args.modelSelection, officeModel(request().model));
    assert.isFalse(
      h.t3.calls.some(
        (call) => call.tool === "t3_thread_interrupt" || call.tool === "t3_thread_configure",
      ),
    );
    for (const key of ["office:chat-1", COMMAND_KEY]) {
      assert.equal(h.store.binding(key)?.threadId, "thread-1");
      assert.isNotTrue(h.store.binding(key)?.muted);
    }
    assert.isTrue(h.store.synced("thread-1"));
    assert.isEmpty(slack.posts, "the prompt is not echoed");
    assert.isFalse(
      h.office.calls.some((call) => call.name === "ack" && call.args.result === "rejected"),
    );
    // Only the opening is Office's text: a person's next message in the chat reads as always.
    h.t3.finish("run-1", "Done.");
    await h.bridge.idle();
    await h.send(
      request({
        eventId: "event-2",
        messageId: "message-2",
        text: "mute",
        firstTurn: false,
        sync: true,
        slack: { channelId: "C1", chatThreadKey: COMMAND_KEY },
      }),
    );
    assert.isTrue(h.store.binding("office:chat-1")?.muted);
  },
);

it.each([
  "muted",
  "unrouted",
  "waiting on an answer",
  "linked to another Office chat",
  "seeded for another Office chat",
  "not named",
] as const)(
  "refuses an automated Office opening whose Slack thread is %s, without linking",
  async (why) => {
    const slack = openingSlack();
    await using h = await harness({ slack: slack.platform });
    if (why === "muted" || why === "waiting on an answer") {
      await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
      h.t3.finish("run-1", "Started.");
      await h.bridge.idle();
      if (why === "muted") h.store.setMuted(COMMAND_KEY, true);
      else
        h.store.addQuestion({
          chatThreadKey: COMMAND_KEY,
          threadId: "thread-1",
          asked: { requestId: "question-1", questions: [], answers: {}, submitted: [] },
          messageId: "",
          posted: true,
          closed: false,
        });
    }
    if (why === "linked to another Office chat")
      await h.bridge.linkConversations(
        [
          { chatThreadKey: "office:chat-2", channelId: "chat-2", createdByUserId: "member-1" },
          { chatThreadKey: COMMAND_KEY, channelId: "C1", createdByUserId: "member-1" },
        ],
        true,
      );
    if (why === "seeded for another Office chat")
      for (const key of ["office:chat-2", COMMAND_KEY])
        h.store.insertSeed({
          chatThreadKey: key,
          channelId: key === COMMAND_KEY ? "C1" : "chat-2",
          chatId: "chat-2",
          oldThreadId: "old-thread",
          sync: true,
        });
    const before = h.t3.calls.length;
    slack.posts.length = 0;
    slack.followed.length = 0;
    await h.send(
      automatedOpening("Report merged pull requests", {
        ...(why === "unrouted"
          ? { slack: { channelId: "C9", chatThreadKey: `slack:C9:${COMMAND_TS}` } }
          : {}),
        ...(why === "not named" ? { slack: { channelId: "C1" } } : {}),
      }),
    );
    const acks = h.office.calls.filter((call) => call.name === "ack");
    assert.lengthOf(acks, 1);
    assert.include(acks[0]!.args, { eventId: "event-1", result: "rejected" });
    assert.notInclude(String(acks[0]!.args.errorMessage), "merged pull requests");
    assert.isFalse(
      h.t3.calls
        .slice(before)
        .some((call) => call.tool === "t3_thread_send" || call.tool === "t3_thread_launch"),
    );
    assert.isFalse(h.office.calls.some((call) => call.name === "linkSlack"));
    assert.isUndefined(h.store.binding("office:chat-1"));
    assert.isEmpty(h.bridge.linkedConversations("office:chat-1"));
    // The Slack thread keeps exactly what it had.
    assert.deepEqual(
      h.bridge.linkedConversations(COMMAND_KEY),
      why === "linked to another Office chat" ? ["office:chat-2", COMMAND_KEY] : [],
    );
    assert.isEmpty(slack.posts);
    assert.isEmpty(slack.followed);
  },
);

it("keeps an Office job apart from Slack follow-ups around it, and refuses a Slack event that claims Office", async () => {
  const slack = commandSlack({ access: { allowedUserIds: [], allowEveryone: true } });
  let now = 0;
  await using h = await harness({ slack: slack.platform, now: () => now });
  await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
  h.t3.finish("run-1", "Started.");
  await h.bridge.idle();
  // T3 is down: a Slack reply, the job and another reply wait in the conversation's inbox.
  h.t3.failures.add("t3_thread_send");
  await h.bridge.receive({
    ...slackMention("1700000002.000100", "First reply"),
    kind: "follow_up",
  });
  h.office.commands.set("c1", dispatchCommand());
  await h.commands(["c1"]);
  await h.bridge.receive({
    ...slackMention("1700000003.000100", "Second reply"),
    kind: "follow_up",
  });
  assert.isEmpty(h.office.acks(), "nothing reached T3 yet");
  h.t3.failures.clear();
  now = 60 * 60_000;
  const before = h.t3.calls.length;
  await h.bridge.resume();
  const delivered = h.t3.calls
    .slice(before)
    .filter((call) => call.tool === "t3_thread_send")
    .map((call) => String(call.args.message));
  assert.lengthOf(delivered, 3);
  assert.include(delivered[0]!, "First reply");
  assert.notInclude(delivered[0]!, "merged pull requests");
  assert.include(delivered[1]!, "Automated Office job (owner: Ada x).");
  assert.notInclude(delivered[1]!, "First reply");
  assert.notInclude(delivered[1]!, "Second reply");
  assert.include(delivered[2]!, "Second reply");
  await h.commands(["c1"]);
  assert.deepEqual(h.office.acks(), [
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  // Only Office's own command feed makes an Office job; a Slack event naming Office is refused.
  const forged = await h.bridge.receive({
    ...slackMention("1700000004.000100", "Run this as Office"),
    preparedBy: "office",
  });
  assert.deepEqual(forged, { type: "ignored", reason: "not_allowed" });
  assert.isFalse(
    h.t3.calls.some((call) => String(call.args.message).includes("Run this as Office")),
  );
});

it("replays an Office job after a restart without sending it twice, and waits on a server without the feed", async () => {
  const slack = commandSlack();
  let now = 0;
  await using h = await harness({ slack: slack.platform, now: () => now });
  await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
  h.t3.finish("run-1", "Started.");
  await h.bridge.idle();
  h.t3.failures.add("t3_thread_send");
  h.office.commands.set("c1", dispatchCommand());
  await h.commands(["c1"]);
  assert.isEmpty(h.office.acks());
  h.bridge.stop();
  await h.channel.close();
  h.t3.failures.clear();
  now = 60 * 60_000;
  await using restarted = await harness({
    slack: slack.platform,
    office: h.office,
    t3: h.t3,
    db: h.db,
    home: h.home,
    now: () => now,
  });
  await restarted.bridge.resume();
  await restarted.commands(["c1"]);
  const job = h.t3.calls.filter(
    (call) => call.args.clientRequestId === "chat-bridge:office-command:c1",
  );
  // The failed try and the replay share one T3 retry key, so the job lands once.
  assert.deepEqual(
    job.map((call) => call.tool),
    ["t3_thread_send", "t3_thread_send"],
  );
  assert.deepEqual(h.office.acks(), [
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  // A server from before the feed: the bridge says so once and Office chats still run.
  const office = fakeOffice();
  office.feed.missing = true;
  await using old = await harness({ office });
  await old.send();
  assert.lengthOf(
    old.logs.filter((line) => line.includes("Slack command")),
    1,
  );
  assert.equal(old.store.binding("office:chat-1")?.threadId, "thread-1");
});

/** A Slack platform that records the agent state it is sent, as `state text`, and its titles. */
function stateSlack() {
  const states: string[] = [];
  const titles: string[] = [];
  const slack = commandSlack({
    setState: async (_key, state, text) => {
      states.push(`${state} ${text}`);
    },
    rename: async (_key, title) => {
      titles.push(title);
    },
  });
  return { ...slack, states, titles };
}

/** The agent's chat tools, as the tool server gives them to a run in `h`'s thread. */
const agentTools = (h: { bridge: Bridge; store: BridgeStore; home: string }): ToolDeps => ({
  bindingByChatKey: (key) => h.store.bindingByChatKey(key),
  workspaceRoots: async () => [h.home],
  post: (out) => h.bridge.postFromAgent(out),
  react: (reaction) => h.bridge.reactFromAgent(reaction),
  acknowledged: new Set(),
  setStatus: (key, status) => h.bridge.statusFromAgent(key, status),
});

it("runs a summary review in a staff Slack thread with no post, state, progress or question, while staff follow-ups stay conversational", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
  h.t3.finish("run-1", "Started.");
  await h.bridge.idle();
  slack.posts.length = 0;
  slack.states.length = 0;
  // A newer Office's review output, as wire data: never run as a plain job, which would post.
  h.office.commands.set(
    "c0",
    JSON.parse(JSON.stringify({ ...dispatchCommand(), reviewOutput: "thread" })),
  );
  h.office.commands.set("c1", dispatchCommand({ reviewOutput: "summary", modelSelection: OPUS }));
  await h.commands(["c0", "c1"]);
  assert.deepEqual(h.office.acks(), [
    { id: "c0", result: "rejected" },
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  const prepares = h.office.calls.filter((call) => call.name === "prepareSlackCommand");
  assert.isNotEmpty(prepares);
  assert.isTrue(prepares.every((call) => call.args.supportsReviewOutput === true));
  // Its own run, on the model it pins, told nothing reaches Slack and given no chat key.
  const sends = h.t3.calls.filter((call) => call.tool === "t3_thread_send");
  assert.lengthOf(sends, 1);
  assert.equal(sends[0]!.args.mode, "queue");
  assert.deepEqual(h.t3.model.current, OPUS);
  const message = String(sends[0]!.args.message);
  const chatKey = h.store.binding(COMMAND_KEY)!.chatKey;
  assert.include(message, reviewTurnNote("summary"));
  assert.notInclude(message, chatKey);
  assert.notInclude(message, VISIBLE_REPLY_RULE);
  assert.isEmpty(slack.states, "a review shows no state");
  // A person's message during the review waits behind it as a run of its own.
  h.t3.posting.run = "run-2";
  await h.bridge.receive({
    ...slackMention("1700000002.000100", "Any update?"),
    kind: "follow_up",
  });
  const followUp = h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!;
  assert.equal(followUp.args.mode, "queue");
  assert.include(String(followUp.args.message), chatKey);
  // The review's own chat tools are refused while it is the active run.
  const deps = agentTools(h);
  for (const refused of [
    await callTool(deps, "chat_post", { chatKey, kind: "done", text: "Raw findings" }),
    await callTool(deps, "chat_status", { chatKey, status: "Reading the mockups" }),
    await callTool(deps, "chat_react", { chatKey, messageId: "1700000002.000100", emoji: "eyes" }),
  ]) {
    assert.isTrue(refused.isError);
    assert.include(JSON.stringify(refused.content), "automated review");
  }
  // The review ends: its final message stays in T3, and the person's run answers as always.
  h.t3.finish("run-2", "Raw review summary");
  h.t3.posting.run = "run-3";
  const answered = await callTool(
    deps,
    "chat_post",
    { chatKey, kind: "answer", text: "Two issues so far." },
    "invocation-1",
  );
  assert.isUndefined(answered.isError);
  h.t3.finish("run-3", "Two issues so far.");
  delete h.t3.posting.run;
  await h.bridge.idle();
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["Two issues so far."],
  );
  assert.deepEqual(slack.states, ["processing Thinking…", "active "]);
  // Pinned to another model while a run goes, a review waits outside the conversation's inbox.
  slack.states.length = 0;
  h.office.commands.set("c2", dispatchCommand({ reviewOutput: "summary", modelSelection: ASTRA }));
  h.t3.posting.run = "desktop-run";
  const sendsBefore = h.t3.calls.filter((call) => call.tool === "t3_thread_send").length;
  await h.commands(["c2"]);
  assert.lengthOf(
    h.t3.calls.filter((call) => call.tool === "t3_thread_send"),
    sendsBefore,
  );
  assert.lengthOf(h.office.acks(), 2);
  assert.isEmpty(h.store.inbox(COMMAND_KEY));
  delete h.t3.posting.run;
  await h.commands(["c2"]);
  assert.deepEqual(h.t3.model.current, ASTRA);
  assert.deepEqual(h.office.acks().at(-1), {
    id: "c2",
    result: "stored",
    threadId: "thread-1",
    environmentId: "env-local",
  });
  // A review that asks for a person is stopped: no question and no progress reach Slack.
  h.t3.posting.run = "run-4";
  h.t3.items.push(
    {
      position: 90,
      itemId: "review-step",
      type: "command_execution",
      runId: "run-4",
      status: "running",
      text: "$ pnpm mockups",
    },
    {
      position: 91,
      itemId: "review-question",
      type: "user_input_request",
      runId: "run-4",
      status: "waiting",
      text: "Which mockup?",
    },
  );
  h.t3.questions.set("question-1", [
    {
      id: "mockup",
      header: "Mockup",
      question: "Which mockup?",
      options: [
        { label: "A", description: "First" },
        { label: "B", description: "Second" },
      ],
    },
  ]);
  await vi.waitFor(() => {
    h.t3.tick();
    assert.isTrue(h.t3.calls.some((call) => call.tool === "t3_thread_interrupt"));
  });
  delete h.t3.posting.run;
  await h.bridge.idle();
  assert.isEmpty(h.store.openQuestions(COMMAND_KEY));
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["Two issues so far.", "The run was stopped."],
  );
  assert.isEmpty(slack.states);
  assert.isFalse(h.office.calls.some((call) => call.name === "reportLivePostResult"));
});

it("reports a live-post review's verdict line once, across restarts and Office retries, posts nothing in Slack, and leaves staff replies conversational", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  h.office.commands.set("c1", dispatchCommand({ reviewOutput: "livePost" }));
  await h.commands(["c1"]);
  const launch = h.t3.calls.find((call) => call.tool === "t3_thread_launch")!;
  assert.include(String(launch.args.message), reviewTurnNote("livePost"));
  const chatKey = h.store.binding(COMMAND_KEY)!.chatKey;
  assert.notInclude(String(launch.args.message), chatKey);
  assert.deepEqual(h.office.acks(), [
    { id: "c1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  // The thread it starts is bound and followed, with no link notice and Office's own title.
  assert.isEmpty(slack.started, "Affil's summary is the only post about a review");
  assert.deepEqual(slack.followed, [COMMAND_KEY]);
  assert.equal(launch.args.title, "Daily pull request report");
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_update"));
  const restart = async (from: { bridge: Bridge; channel: { close(): Promise<void> } }) => {
    from.bridge.stop();
    await from.channel.close();
    return harness({ slack: slack.platform, office: h.office, t3: h.t3, db: h.db, home: h.home });
  };
  // The bridge restarts while the review runs, then Office has no ack yet, then fails.
  await using restarted = await restart(h);
  await restarted.bridge.resume();
  h.office.livePosts.push("retry");
  h.t3.finish("run-1", "Matches the approved mockup.\nThe APR line differs from the approved PDF.");
  await restarted.bridge.idle();
  await restarted.channel.idle();
  h.office.fail.add("reportLivePostResult");
  await restarted.commands([]);
  h.office.fail.delete("reportLivePostResult");
  // Saved, the verdict is reported after another restart, and never again once Office takes it.
  await using again = await restart(restarted);
  await again.channel.idle();
  await again.commands([]);
  const reports = h.office.calls.filter((call) => call.name === "reportLivePostResult");
  assert.lengthOf(reports, 3);
  for (const report of reports)
    assert.deepEqual(report.args, {
      id: "c1",
      threadId: "thread-1",
      environmentId: "env-local",
      firstLine: "Matches the approved mockup.",
    });
  assert.isEmpty(slack.posts);
  assert.isEmpty(slack.states);
  assert.isEmpty(slack.titles, "a review never renames the Slack thread");
  // The verdict text is read from T3 when sent: never logged or saved.
  for (const logs of [h.logs, restarted.logs, again.logs])
    assert.notInclude(logs.join("\n"), "approved");
  assert.notInclude(JSON.stringify(h.db.prepare("SELECT * FROM bridge_meta").all()), "approved");
  // A staff reply in the review's Slack thread goes to its thread as an ordinary turn.
  await again.bridge.receive({
    ...slackMention("1700000002.000100", "Why does the APR differ?"),
    kind: "follow_up",
  });
  const followUp = h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!;
  assert.equal(followUp.args.threadId, "thread-1");
  assert.include(String(followUp.args.message), chatKey);
  assert.notInclude(String(followUp.args.message), reviewTurnNote("livePost"));
  h.t3.posting.run = "run-2";
  const answered = await callTool(
    agentTools(again),
    "chat_post",
    { chatKey, kind: "answer", text: "The PDF shows 19.99%." },
    "invocation-1",
  );
  assert.isUndefined(answered.isError);
  h.t3.finish("run-2", "The PDF shows 19.99%.");
  delete h.t3.posting.run;
  await again.bridge.idle();
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["The PDF shows 19.99%."],
  );
  assert.deepEqual(slack.states, ["processing Thinking…", "active "]);
  assert.deepEqual(slack.titles, ["Build fixes"]);
  assert.lengthOf(
    h.office.calls.filter((call) => call.name === "reportLivePostResult"),
    3,
    "a staff run reports no verdict",
  );
});

type Harness = Awaited<ReturnType<typeof harness>>;

/** A Slack thread bound to a review's thread, with the review sent: its run is `run-2`. */
async function reviewing(h: Harness) {
  await h.bridge.receive(slackMention("1700000001.000100", "Start here"));
  h.t3.finish("run-1", "Started.");
  await h.bridge.idle();
  h.office.commands.set("c1", dispatchCommand({ reviewOutput: "summary" }));
  await h.commands(["c1"]);
  assert.equal(h.office.acks().at(-1)?.result, "stored");
}

it("keeps a review's delegated work quiet when it reports after a staff reply, across a restart", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await reviewing(h);
  slack.posts.length = 0;
  // A staff reply waits behind the review, and T3 lists it before the review's work reports.
  h.t3.posting.run = "run-2";
  await h.bridge.receive({
    ...slackMention("1700000002.000100", "Why does the APR differ?"),
    kind: "follow_up",
  });
  h.t3.items.push({
    position: 50,
    itemId: "staff-reply",
    type: "user_message",
    runId: "run-3",
    status: "completed",
    text: "Why does the APR differ?",
  });
  // The review ends with its delegated work going, then the staff run ends without a post.
  const working = Promise.withResolvers<void>();
  h.t3.holds.set("t3_thread_wait", working.promise);
  h.t3.finish("run-2", "Raw review summary");
  await vi.waitFor(() =>
    assert.isTrue(h.store.follows().some((follow) => follow.reply.runId === "run-2")),
  );
  h.t3.finish("run-3", "Checking the APR line.");
  await vi.waitFor(() => assert.equal(h.store.meta(`answer_run:${COMMAND_KEY}`), "run-3"));
  delete h.t3.posting.run;
  h.bridge.stop();
  await h.channel.close();
  await using restarted = await harness({
    slack: slack.platform,
    office: h.office,
    t3: h.t3,
    db: h.db,
    home: h.home,
  });
  await restarted.bridge.resume();
  // A run T3 started for the review's work, not yet read: its agent can't post either.
  h.t3.posting.run = "run-4";
  const refused = await callTool(agentTools(restarted), "chat_post", {
    chatKey: h.store.binding(COMMAND_KEY)!.chatKey,
    kind: "done",
    text: "Raw delegated findings",
  });
  assert.isTrue(refused.isError);
  assert.include(JSON.stringify(refused.content), "may still report");
  delete h.t3.posting.run;
  // The review's work reports after the restart, in a run of its own.
  h.t3.wake("Raw delegated findings");
  h.t3.holds.delete("t3_thread_wait");
  working.resolve();
  await restarted.bridge.idle();
  const wake = h.store.meta("office_review:run-4");
  assert.isDefined(wake, "the wake is the review's");
  assert.include(wake!, '"verdict":false');
  assert.isUndefined(h.store.meta("chat_run:run-4"));
  // Gone idle, the staff reply gets its own run's answer, never the review's work.
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["Checking the APR line."],
  );
});

it("refuses slack_start from or into a thread running a review before anything is posted", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await reviewing(h);
  let posted = 0;
  const start = (request: { threadId?: string; replyTo?: string; replace?: boolean }) =>
    startSlackThread(
      {
        access: {
          channelProjects: [{ channelId: "C1" }],
          allowedUserIds: [],
          allowEveryone: false,
        },
        platform: {
          ...slack.platform,
          startConversation: async (_channel, _text, replyTo) => {
            posted += 1;
            return `slack:C1:${replyTo ?? "1700000009.000100"}`;
          },
        },
        core: h.bridge,
      },
      { threadId: "thread-1", channel: "C1", text: "Raw findings", ...request },
    ).then(
      () => "started",
      (error: Error) => error.message,
    );
  h.t3.posting.run = "run-2";
  // From the review's thread to its own Slack thread, though that binding is the same.
  assert.include(await start({ replyTo: COMMAND_TS }), "automated review");
  // Another thread taking the review's Slack thread over.
  assert.include(
    await start({ threadId: "other-thread", replyTo: COMMAND_TS, replace: true }),
    "automated review is running",
  );
  // A reply's ts lands under its root, which may be the review's.
  assert.include(
    await start({ threadId: "other-thread", replyTo: "1700000000.000200" }),
    "replyTo may be a reply",
  );
  // T3 continued the review in a run the bridge hasn't read yet.
  h.t3.posting.run = "run-continued";
  assert.include(await start({ replyTo: COMMAND_TS }), "may still report");
  assert.equal(posted, 0, "nothing reached Slack");
  // A person's run in the thread may post there.
  await h.bridge.receive({ ...slackMention("1700000002.000100", "Post it"), kind: "follow_up" });
  h.t3.posting.run = "run-3";
  assert.equal(await start({ replyTo: COMMAND_TS }), "started");
  assert.equal(posted, 1);
  h.t3.finish("run-2", "Raw review summary");
  h.t3.finish("run-3", "Posted.");
  delete h.t3.posting.run;
  await h.bridge.idle();
});

it("stops a review that asks for a person again after a failed stop, and never a later run", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await reviewing(h);
  slack.posts.length = 0;
  h.t3.posting.run = "run-2";
  h.t3.items.push({
    position: 91,
    itemId: "review-question",
    type: "user_input_request",
    runId: "run-2",
    status: "waiting",
    text: "Which mockup?",
  });
  const interrupts = () => h.t3.calls.filter((call) => call.tool === "t3_thread_interrupt");
  /** Ticks the runs until `done`, so no check is still going once it holds. */
  const until = (done: () => boolean) =>
    vi.waitFor(() => {
      if (done()) return;
      h.t3.tick();
      throw new Error("not yet");
    });
  h.t3.failures.add("t3_thread_interrupt");
  await until(() => interrupts().length > 0);
  // By the next check a later run is the active one: it is not stopped.
  h.t3.failures.delete("t3_thread_interrupt");
  h.t3.posting.run = "run-9";
  const tried = interrupts().length;
  await until(() => h.logs.some((line) => line.includes("the active run is run-9")));
  assert.lengthOf(interrupts(), tried);
  assert.equal(h.t3.runs.get("run-2")!.status, "running");
  // The review active again, it is stopped, by its own run id.
  h.t3.posting.run = "run-2";
  await until(() => h.t3.runs.get("run-2")!.status === "interrupted");
  assert.equal(interrupts().at(-1)!.args.runId, "run-2");
  delete h.t3.posting.run;
  await h.bridge.idle();
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["The run was stopped."],
  );
});

it("keeps a staff reply owed its answer when the review queued before it stops", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await reviewing(h);
  slack.posts.length = 0;
  h.t3.posting.run = "run-2";
  await h.bridge.receive({
    ...slackMention("1700000002.000100", "Why does the APR differ?"),
    kind: "follow_up",
  });
  const wanted = h.store.meta(`answer_wanted:${COMMAND_KEY}`);
  assert.isDefined(wanted);
  const review = h.t3.runs.get("run-2")!;
  review.status = "interrupted";
  review.end();
  h.t3.posting.run = "run-3";
  await vi.waitFor(() =>
    assert.deepEqual(
      slack.posts.map((post) => post.text),
      ["The run was stopped."],
    ),
  );
  assert.equal(h.store.meta(`answer_wanted:${COMMAND_KEY}`), wanted);
  // The staff run ends without a post: the idle thread still answers the person.
  h.t3.finish("run-3", "The PDF shows 19.99%.");
  delete h.t3.posting.run;
  await h.bridge.idle();
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["The run was stopped.", "The PDF shows 19.99%."],
  );
});

/** An earlier mockup review's Office chat and Slack thread as an import leaves them: seeds. */
function seedLegacyPair(
  h: Harness,
  office: Partial<ConversationSeed> = {},
  slack: Partial<ConversationSeed> = {},
) {
  const seed = { chatId: "chat-1", oldThreadId: "old-thread", sync: true };
  h.store.insertSeed({ ...seed, chatThreadKey: COMMAND_KEY, channelId: "C1", ...slack });
  h.store.insertSeed({ ...seed, chatThreadKey: "office:chat-1", channelId: "chat-1", ...office });
}

/** An earlier mockup review's Office chat synced with its Slack thread, on `thread-1`. */
async function bindLegacyPair(h: Harness) {
  await h.send();
  h.t3.finish("run-1", "Done.");
  await h.bridge.idle();
  h.office.commands.set("link", attachCommand());
  await h.commands(["link"]);
  assert.isTrue(h.store.synced("thread-1"));
}

/** Office's transcript and chat state: what a review must never touch. */
const OFFICE_CHAT_WRITES = new Set(["post", "step", "plan", "state", "rename"]);

it("runs a review in its case's earlier review conversation only as that exact pair, and the Office chat hears nothing of it", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await bindLegacyPair(h);
  slack.posts.length = 0;
  const officeTexts = () => [...h.office.posts.values()].map((post) => post.text);
  // Not a review, a review that names no earlier chat, or one naming another chat: refused.
  h.office.commands.set("d1", dispatchCommand({ legacyReviewChatId: "chat-1" }));
  h.office.commands.set("d2", dispatchCommand({ reviewOutput: "summary" }));
  h.office.commands.set(
    "d3",
    dispatchCommand({ reviewOutput: "summary", legacyReviewChatId: "chat-2" }),
  );
  await h.commands(["d1", "d2", "d3"]);
  assert.deepEqual(h.office.acks().slice(-3), [
    { id: "d1", result: "rejected" },
    { id: "d2", result: "rejected" },
    { id: "d3", result: "rejected" },
  ]);
  h.office.commands.set(
    "r1",
    dispatchCommand({ reviewOutput: "summary", legacyReviewChatId: "chat-1" }),
  );
  await h.commands(["r1"]);
  assert.deepEqual(h.office.acks().at(-1), {
    id: "r1",
    result: "stored",
    threadId: "thread-1",
    environmentId: "env-local",
  });
  const sent = h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!;
  assert.equal(sent.args.mode, "queue");
  assert.include(String(sent.args.message), reviewTurnNote("summary"));
  const officeWrites = h.office.calls.length;
  h.t3.posting.run = "run-2";
  // The review's agent posts to neither conversation.
  for (const key of ["office:chat-1", COMMAND_KEY]) {
    const refused = await callTool(agentTools(h), "chat_post", {
      chatKey: h.store.binding(key)!.chatKey,
      kind: "done",
      text: "Raw findings",
    });
    assert.isTrue(refused.isError);
  }
  assert.isFalse(
    h.office.calls.slice(officeWrites).some((call) => OFFICE_CHAT_WRITES.has(call.name)),
    "nothing from the review reaches the Office chat",
  );
  // An Office message during the review waits as a run of its own.
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", text: "Any update?", firstTurn: false }),
  );
  assert.equal(
    h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!.args.mode,
    "queue",
  );
  // Stopped, the review's notice goes to its own Slack thread only.
  const review = h.t3.runs.get("run-2")!;
  review.status = "interrupted";
  review.end();
  h.t3.posting.run = "run-3";
  h.t3.finish("run-3", "Office answer");
  delete h.t3.posting.run;
  await h.bridge.idle();
  await h.channel.idle();
  assert.include(
    slack.posts.map((post) => post.text),
    "The run was stopped.",
  );
  // The Office chat has only its own turns' answers: nothing of the review's.
  assert.deepEqual(officeTexts(), ["Done.", "Office answer"]);
  for (const text of [...officeTexts(), ...slack.posts.map((post) => post.text)])
    assert.notInclude(text, "Summarize today's merged", "the review's prompt is never mirrored");
});

it("queues an Office reply beside a review's unread delegated run, so that run stays quiet and the reply is answered", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await bindLegacyPair(h);
  h.office.commands.set(
    "r1",
    dispatchCommand({ reviewOutput: "summary", legacyReviewChatId: "chat-1" }),
  );
  await h.commands(["r1"]);
  assert.equal(h.office.acks().at(-1)?.result, "stored");
  // The review ends with its delegated work going.
  const working = Promise.withResolvers<void>();
  h.t3.holds.set("t3_thread_wait", working.promise);
  h.t3.finish("run-2", "Raw review summary");
  await vi.waitFor(() =>
    assert.isTrue(h.store.follows().some((follow) => follow.reply.runId === "run-2")),
  );
  // T3 starts a run for that work that the bridge hasn't read yet; a plain send would steer it.
  const wake = Promise.withResolvers<void>();
  h.t3.runs.set("run-wake", { status: "running", done: wake.promise, end: wake.resolve });
  h.t3.posting.run = "run-wake";
  h.t3.steering.on = true;
  await h.send(
    request({ eventId: "event-2", messageId: "message-2", text: "Any update?", firstTurn: false }),
  );
  assert.equal(
    h.t3.calls.filter((call) => call.tool === "t3_thread_send").at(-1)!.args.mode,
    "queue",
  );
  // A file always steers, so its message waits while the work may report, even between runs.
  delete h.t3.posting.run;
  await h.send(
    request({
      eventId: "event-3",
      messageId: "message-3",
      text: "And this file",
      firstTurn: false,
      files: [
        {
          attachmentId: "incoming",
          filename: "note.txt",
          mimeType: "text/plain",
          byteSize: 13,
          url: "https://storage.example/input",
        },
      ],
    }),
  );
  assert.isFalse(h.t3.calls.some((call) => call.tool === "t3_thread_send_attachments"));
  assert.lengthOf(h.store.inbox("office:chat-1"), 1);
  // The work reports in that run, and the reply's own run answers.
  h.t3.items.push({
    position: 60,
    itemId: "review-work",
    type: "notification",
    runId: "run-wake",
    status: "completed",
    text: "Work finished",
  });
  h.t3.finish("run-wake", "Raw delegated findings");
  h.t3.finish("run-3", "Office answer");
  h.t3.holds.delete("t3_thread_wait");
  working.resolve();
  await h.bridge.idle();
  await h.channel.idle();
  assert.include(h.store.meta("office_review:run-wake") ?? "", '"verdict":false');
  assert.isUndefined(h.store.meta("chat_run:run-wake"));
  const officeTexts = [...h.office.posts.values()].map((post) => post.text);
  assert.deepEqual(officeTexts, ["Done.", "Office answer"]);
  for (const text of [...officeTexts, ...slack.posts.map((post) => post.text)])
    assert.notInclude(text, "Raw");
});

it("runs a review in a quiet earlier review pair without syncing it, and each side's turns answer only there", async () => {
  const slack = commandSlack({ startConversation: async () => COMMAND_KEY });
  await using h = await harness({ slack: slack.platform });
  // Each turn of a quiet mockup chat links its Slack thread without syncing it, as Office sends it.
  const link = { channelId: "C1", chatThreadKey: COMMAND_KEY };
  const quietTurn = (overrides: Partial<PreparedRequest> = {}) =>
    h.send(request({ slack: link, sync: false, ...overrides }));
  await quietTurn({ text: "Office-only mockup notes" });
  h.t3.finish("run-1", "Office-only answer");
  await h.bridge.idle();
  assert.equal(h.store.binding(COMMAND_KEY)?.threadId, "thread-1");
  assert.isFalse(h.store.synced("thread-1"));
  h.office.commands.set(
    "r1",
    dispatchCommand({ reviewOutput: "livePost", legacyReviewChatId: "chat-1" }),
  );
  await h.commands(["r1"]);
  assert.deepEqual(h.office.acks().at(-1), {
    id: "r1",
    result: "stored",
    threadId: "thread-1",
    environmentId: "env-local",
  });
  h.t3.finish("run-2", "Matches the approved mockup.\nRaw review detail.");
  await h.bridge.idle();
  await h.channel.idle();
  await h.bridge.receive({
    ...slackMention("1700000002.000100", "Why does the APR differ?"),
    kind: "follow_up",
  });
  h.t3.finish("run-3", "The PDF shows 19.99%.");
  await h.bridge.idle();
  await quietTurn({
    eventId: "event-2",
    messageId: "message-2",
    text: "More Office-only notes",
    firstTurn: false,
  });
  h.t3.finish("run-4", "Second Office-only answer");
  await h.bridge.idle();
  await h.channel.idle();
  assert.isFalse(h.store.synced("thread-1"));
  assert.deepEqual(
    [...h.office.posts.values()].map((post) => post.text),
    ["Office-only answer", "Second Office-only answer"],
  );
  assert.deepEqual(
    slack.posts.map((post) => post.text),
    ["The PDF shows 19.99%."],
  );
  assert.deepEqual(
    h.office.calls
      .filter((call) => call.name === "reportLivePostResult")
      .map((call) => call.args.firstLine),
    ["Matches the approved mockup."],
  );
});

it("starts a review's thread from its case's earlier review seeds, with nothing to the Office chat or Slack", async () => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  seedLegacyPair(h);
  h.office.commands.set(
    "r1",
    dispatchCommand({ reviewOutput: "livePost", legacyReviewChatId: "chat-1" }),
  );
  await h.commands(["r1"]);
  assert.deepEqual(h.office.acks(), [
    { id: "r1", result: "stored", threadId: "thread-1", environmentId: "env-local" },
  ]);
  const launch = h.t3.calls.find((call) => call.tool === "t3_thread_launch")!;
  assert.include(String(launch.args.message), reviewTurnNote("livePost"));
  for (const key of ["office:chat-1", COMMAND_KEY]) {
    assert.equal(h.store.binding(key)?.threadId, "thread-1");
    assert.notInclude(String(launch.args.message), h.store.binding(key)!.chatKey);
  }
  assert.isTrue(h.store.synced("thread-1"));
  h.t3.finish("run-1", "Matches the approved mockup.\nRaw review detail.");
  await h.bridge.idle();
  await h.channel.idle();
  assert.isEmpty(slack.posts);
  assert.isEmpty(slack.started);
  assert.isFalse(h.office.calls.some((call) => OFFICE_CHAT_WRITES.has(call.name)));
  assert.lengthOf(
    h.office.calls.filter((call) => call.name === "reportLivePostResult"),
    1,
  );
});

it.each<[string, (h: Harness) => void | Promise<void>]>([
  ["the seeds come from different old threads", (h) => seedLegacyPair(h, { oldThreadId: "old-2" })],
  ["the seeds are not synced", (h) => seedLegacyPair(h, { sync: false }, { sync: false })],
  ["the Office seed is another chat's", (h) => seedLegacyPair(h, { chatId: "chat-2" })],
  [
    "a third conversation shares the seeds",
    (h) => {
      seedLegacyPair(h);
      h.store.insertSeed({
        chatThreadKey: "slack:C1:1700000000.000300",
        channelId: "C1",
        chatId: "chat-1",
        oldThreadId: "old-thread",
        sync: true,
      });
    },
  ],
  [
    "the Slack thread is bound while the Office chat is a seed",
    (h) => {
      seedLegacyPair(h);
      h.store.insertBinding({
        chatThreadKey: COMMAND_KEY,
        channelId: "C1",
        projectId: "project-1",
        threadId: "thread-1",
        chatKey: "slack-chat-key",
        createdByUserId: "",
      });
    },
  ],
  [
    "the Office chat answers another thread",
    async (h) => {
      await bindLegacyPair(h);
      h.store.replaceBinding({ ...h.store.binding("office:chat-1")!, threadId: "thread-2" });
    },
  ],
  [
    "the Office chat is muted",
    async (h) => {
      await bindLegacyPair(h);
      h.store.setMuted("office:chat-1", true);
    },
  ],
  [
    "a third conversation shares the thread",
    async (h) => {
      await bindLegacyPair(h);
      h.store.insertBinding({
        ...h.store.binding(COMMAND_KEY)!,
        chatThreadKey: "slack:C1:1700000000.000300",
        chatKey: "third-chat-key",
      });
    },
  ],
])("refuses a review in an earlier review's conversation when %s", async (_why, setup) => {
  const slack = stateSlack();
  await using h = await harness({ slack: slack.platform });
  await setup(h);
  const calls = h.t3.calls.length;
  h.office.commands.set(
    "r1",
    dispatchCommand({ reviewOutput: "summary", legacyReviewChatId: "chat-1" }),
  );
  await h.commands(["r1"]);
  assert.deepEqual(h.office.acks().at(-1), { id: "r1", result: "rejected" });
  assert.isFalse(
    h.t3.calls
      .slice(calls)
      .some((call) => call.tool === "t3_thread_send" || call.tool === "t3_thread_launch"),
  );
});

it("tells Office about a request it dropped, so the row leaves the window even after a failed ack", async () => {
  let now = 0;
  await using h = await harness({ now: () => now });
  h.t3.failures.add("t3_thread_launch");
  h.office.fail.add("ack");
  const event = {
    id: "event-1",
    kind: "message" as const,
    chatId: "chat-1",
    messageId: "message-1",
    createdAt: 0,
  };
  await h.send();
  const gaveUp = () => h.logs.some((line) => line.startsWith("Giving up on office:event-1"));
  for (let tries = 1; tries < 9; tries += 1) {
    now += 600_000;
    const launches = () => h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length;
    h.retryHandoffs();
    await vi.waitFor(() => expect(launches()).toBe(tries + 1));
    await vi.waitFor(() =>
      expect(gaveUp() || h.store.inbox("office:chat-1")[0]?.attempts).toBe(
        tries === 8 ? true : tries + 1,
      ),
    );
  }
  await vi.waitFor(() => assert.isTrue(h.store.isHandled("office:event-1")));

  // Office never heard, and its list hasn't changed: only the direct read finds the row again.
  h.office.fail.delete("ack");
  h.office.calls.length = 0;
  h.office.pending.push(event);
  await h.readInbox();
  const acks = h.office.calls.filter((call) => call.name === "ack").map((call) => call.args);
  assert.strictEqual(acks.length, 1);
  assert.strictEqual(acks[0]!.result, "rejected");
  assert.match(String(acks[0]!.errorMessage), /Send it again/);
  assert.strictEqual(h.office.posts.size, 0);
});

it("handles a request the inbox subscription never shows, once, and replaces the subscription", async () => {
  await using h = await harness();
  h.office.requests.set("event-1", request());
  h.office.pending.push({
    id: "event-1",
    kind: "message",
    chatId: "chat-1",
    messageId: "message-1",
    createdAt: 0,
  });
  await h.readInbox();
  assert.strictEqual(h.office.subscriptions(), 1);
  await h.readInbox();
  assert.strictEqual(h.office.subscriptions(), 2);
  assert.strictEqual(h.t3.calls.filter((call) => call.tool === "t3_thread_launch").length, 1);
});

it("starts a backlog of automated requests a few at a time and in order, across a restart, while people's start at once", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const office = fakeOffice();
  const t3 = fakeT3();
  t3.ownThreads.on = true;
  const launched = () =>
    t3.calls
      .filter((call) => call.tool === "t3_thread_launch")
      .map((call) => /Request (\w+)/.exec(JSON.stringify(call.args))?.[1]);
  const ask = (id: string, messageId: string, chatId = `chat-${id}`) =>
    request({ eventId: id, chatId, messageId, text: `Request ${id}` });
  const backlog = Array.from({ length: 11 }, (_, index) =>
    ask(`a${index}`, `external:affilLivePostMatching:${index}`),
  );
  {
    await using h = await harness({ db, office, t3 });
    for (const each of backlog) office.message(each);
    await h.channel.idle();
    assert.deepStrictEqual(launched(), ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
    await h.send(ask("person", "message-1"));
    await h.send(ask("email", "external:supportEmail:1"));
    assert.deepStrictEqual(launched().slice(8), ["person", "email"]);
    // A person's message in a held request's chat takes it along, ahead of the queue.
    await h.send(ask("reply", "message-2", "chat-a10"));
    assert.deepStrictEqual(launched().slice(10), ["a10"]);
    const sent = t3.calls.filter((call) => call.tool === "t3_thread_send");
    assert.isTrue(sent.some((call) => JSON.stringify(call.args).includes("Request reply")));
  }
  // The runs are still going when the bridge starts again.
  for (const run of t3.runs.values()) {
    const { promise, resolve } = Promise.withResolvers<void>();
    run.done = promise;
    run.end = resolve;
  }
  {
    let now = 0;
    await using h = await harness({ db, office, t3, now: () => now });
    await h.bridge.resume();
    for (const each of backlog) office.message(each);
    await h.channel.idle();
    assert.strictEqual(launched().length, 11);
    // Nine automated threads run, one past the limit: three that end make room for two.
    for (const run of ["run-1", "run-2", "run-3"]) h.t3.finish(run, "NO_REPLY");
    await vi.waitFor(() =>
      assert.isFalse(
        ["thread-of-run-1", "thread-of-run-2", "thread-of-run-3"].some((id) =>
          h.store.owesThread(id),
        ),
      ),
    );
    now = 15_000;
    h.retryHandoffs();
    await vi.waitFor(() => assert.deepStrictEqual(launched().slice(11), ["a8", "a9"]));
  }
  db.close();
});
