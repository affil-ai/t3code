// @effect-diagnostics nodeBuiltinImport:off -- Test support for a plain Node module.
/** A real core, store and peer over a fake T3, with the peer's timers in the test's hands. */
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import { Bridge } from "../bridge.ts";
import type { ChatPlatform, OutboundMessage } from "../platform.ts";
import { BridgeStore, ensureSchema } from "../store.ts";
import type { T3Tools } from "../t3Client.ts";
import { type RunStatus, T3Threads } from "../threads.ts";
import { createPeer, type Peer, type PeerConfig, parsePeerConfig } from "./index.ts";
import type { JournalLimits } from "./journal.ts";
import type { PeerDelivery } from "./protocol.ts";

export const TOKEN = "test-token-that-is-long-enough-0123456789";
export const CHANNEL = "C0GRANTED";
export const ROOT = "1700000000.000100";
export const SLACK_KEY = `slack:${CHANNEL}:${ROOT}`;

export function fakeT3() {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const runs = new Map<
    string,
    { status: RunStatus; threadId: string; answer?: string; done: Promise<void>; end: () => void }
  >();
  const failures = new Set<string>();
  /** A tool held here waits, such as a machine slow to answer. */
  const holds = new Map<string, Promise<void>>();
  /** Launches by request id: T3 answers a repeat with the thread it already made. */
  const launched = new Map<string, { threadId: string; runId: string }>();
  const startRun = (threadId: string) => {
    const id = `run-${runs.size + 1}`;
    const { promise, resolve } = Promise.withResolvers<void>();
    runs.set(id, { status: "running", threadId, done: promise, end: resolve });
    return id;
  };
  const answer = (tool: string, args: Record<string, unknown>): unknown => {
    const threadId = String(args.threadId);
    switch (tool) {
      case "t3_thread_launch": {
        const key = String(args.clientRequestId ?? args.requestId ?? launched.size);
        const known = launched.get(key);
        if (known !== undefined) return known;
        const id = `thread-${launched.size + 1}`;
        const result = { threadId: id, runId: startRun(id) };
        launched.set(key, result);
        return result;
      }
      case "t3_thread_send":
      case "t3_thread_send_attachments":
        return { runId: startRun(threadId), delivery: "started" };
      case "t3_thread_interrupt":
        for (const run of runs.values())
          if (run.threadId === threadId && run.status === "running") {
            run.status = "interrupted";
            run.end();
          }
        return {};
      case "t3_thread_read": {
        const items = [...runs].flatMap(([runId, run], index) =>
          run.threadId === threadId && run.answer !== undefined
            ? [
                {
                  position: index + 1,
                  itemId: `answer-${runId}`,
                  type: "assistant_message",
                  runId,
                  status: "completed",
                  text: run.answer,
                },
              ]
            : [],
        );
        const live = [...runs].find(
          ([, run]) => run.threadId === threadId && run.status === "running",
        );
        return {
          thread: {
            projectId: "project-1",
            title: "A thread",
            pendingRequestCount: 0,
            itemCount: items.length,
            activeRunId: live?.[0] ?? null,
          },
          items: args.itemId ? items.filter((item) => item.itemId === args.itemId) : items,
          hasMore: false,
          nextPosition: null,
          recentRuns: [],
        };
      }
      case "t3_pending_request":
        return { requestIds: [] };
      case "t3_attachment_prepare_upload":
        return { attachmentId: "file-1", relativeUrl: "/upload" };
      default:
        return {};
    }
  };
  const tools: T3Tools = {
    upload: async () => {},
    call: async <T>(tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      await holds.get(tool);
      if (failures.has(tool)) throw new Error("T3 unavailable");
      if (tool === "t3_thread_wait") {
        const runId = String(args.runId);
        const run = runs.get(runId)!;
        if (args.timeoutMs !== 0 && args.untilDelegatedWorkSettled !== true) await run.done;
        return { runId, status: run.status, timedOut: false } as T;
      }
      return answer(tool, args) as T;
    },
  };
  return {
    tools,
    calls,
    runs,
    failures,
    holds,
    named: (tool: string) => calls.filter((call) => call.tool === tool).map((call) => call.args),
    finish: (runId: string, text: string) => {
      const run = runs.get(runId)!;
      run.answer = text;
      run.status = "completed";
      run.end();
    },
  };
}

export function fakeSlack(overrides: Partial<ChatPlatform> = {}) {
  const posts: Array<OutboundMessage> = [];
  const platform: ChatPlatform = {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: { allowEveryone: true, allowedUserIds: [] },
    channelRoutes: [{ channelId: CHANNEL, projectId: "slack-project" }],
    directRoute: { projectId: "dm-project" },
    person: (_id, name) => name,
    firstTurnNote: (chatKey) => `Slack note ${chatKey}`,
    refusal: () => "No.",
    silentByDefault: true,
    post: async (message) => {
      posts.push(message);
    },
    ...overrides,
  };
  return { platform, posts };
}

export const configOf = (socketPath: string, extra: Record<string, unknown> = {}): PeerConfig =>
  parsePeerConfig({
    name: "office",
    socketPath,
    route: { projectId: "peer-project" },
    channels: [CHANNEL],
    ...extra,
  })!;

/** One request over the peer's socket. */
export function request(
  socketPath: string,
  path: string,
  body: unknown,
  options: { token?: string; method?: string; type?: string; raw?: string } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const sent = NodeHttp.request(
      {
        socketPath,
        path,
        method: options.method ?? "POST",
        headers: {
          "content-type": options.type ?? "application/json",
          ...(options.token === "" ? {} : { authorization: `Bearer ${options.token ?? TOKEN}` }),
        },
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
          }),
        );
      },
    );
    sent.on("error", reject);
    sent.end(options.raw ?? JSON.stringify(body));
  });
}

export interface HarnessOptions {
  readonly db?: NodeSqlite.DatabaseSync;
  readonly t3?: ReturnType<typeof fakeT3>;
  readonly slack?: ReturnType<typeof fakeSlack> | null;
  readonly config?: Record<string, unknown>;
  readonly limits?: JournalLimits;
  /** Changes the store before the peer starts, as an earlier process left it. */
  readonly before?: (store: BridgeStore) => void;
}

export async function harness(options: HarnessOptions = {}) {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "peer-"));
  const socketPath = NodePath.join(home, "private", "peer.sock");
  const db = options.db ?? new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const clock = { now: 1_800_000_000_000 };
  const store = new BridgeStore(db, () => clock.now);
  options.before?.(store);
  const t3 = options.t3 ?? fakeT3();
  const slack = options.slack === null ? undefined : (options.slack ?? fakeSlack());
  const logs: Array<string> = [];
  const timers = new Set<{ at: number; run: () => void }>();
  const schedule = (ms: number, run: () => void) => {
    const entry = { at: clock.now + ms, run };
    timers.add(entry);
    return () => {
      timers.delete(entry);
    };
  };
  const config = configOf(socketPath, options.config);
  const peer: Peer = createPeer({
    config,
    store,
    slack: slack?.platform,
    localEnvironmentId: "env-local",
    log: (line) => {
      logs.push(line);
    },
    token: TOKEN,
    now: () => clock.now,
    schedule,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const bridge = new Bridge({
    store,
    threads: new T3Threads(
      t3.tools,
      { modelSelection: { instanceId: "codex", model: "default-model" } },
      () => {},
      store,
    ),
    settings: {},
    platforms: [peer.platform, ...(slack === undefined ? [] : [slack.platform])],
    now: () => clock.now,
    log: (line) => {
      logs.push(line);
    },
    // Yields, so a retry loop never starves the test.
    sleep: () => NodeTimersPromises.setImmediate(),
    schedule: (ms, run) => {
      schedule(ms, run);
    },
  });
  await peer.start(bridge);
  await bridge.resume();

  /** Lets everything due by now run, and what it starts. */
  const settle = async () => {
    for (let idle = 0; idle < 12; idle++) {
      for (const entry of timers)
        if (entry.at <= clock.now) {
          timers.delete(entry);
          entry.run();
          idle = 0;
        }
      await NodeTimersPromises.setImmediate();
    }
  };
  const advance = async (ms: number) => {
    clock.now += ms;
    await settle();
  };
  const submit = async (body: Record<string, unknown>): Promise<string> => {
    const answer = await request(socketPath, "/v1/submit", {
      expiresAt: clock.now + 3_600_000,
      ...body,
    });
    await settle();
    return (answer.body as { status: string }).status;
  };
  const poll = async () => {
    const answer = await request(socketPath, "/v1/poll", {});
    return (answer.body as { deliveries: Array<{ id: string; body: PeerDelivery }> }).deliveries;
  };
  /** Everything waiting for the peer, acknowledged as it is read. */
  const drain = async (): Promise<Array<PeerDelivery>> => {
    const read: Array<PeerDelivery> = [];
    for (let page = await poll(); page.length > 0; page = await poll())
      for (const each of page) {
        read.push(each.body);
        await request(socketPath, "/v1/ack", { id: each.id });
      }
    return read;
  };
  const stop = async () => {
    bridge.stop();
    for (const run of t3.runs.values()) run.end();
    await peer.close();
    await bridge.idle();
    await NodeFSP.rm(home, { recursive: true, force: true });
  };
  return {
    db,
    store,
    t3,
    slack,
    logs,
    clock,
    config,
    socketPath,
    peer,
    bridge,
    settle,
    advance,
    submit,
    poll,
    drain,
    stop,
    async [Symbol.asyncDispose]() {
      await stop();
    },
  };
}

export const turn = (id: string, overrides: Record<string, unknown> = {}) => ({
  kind: "turn",
  id,
  conversation: "chat-1",
  messageId: "message-1",
  actor: { id: "member-1", name: "Ada" },
  text: "Fix the build",
  ...overrides,
});

export const job = (id: string, overrides: Record<string, unknown> = {}) => ({
  kind: "job",
  id,
  channelId: CHANNEL,
  threadTs: ROOT,
  actor: { id: "member-1", name: "Ada" },
  text: "Check the nightly numbers",
  ...overrides,
});

export const link = (overrides: Record<string, unknown> = {}) => ({
  channelId: CHANNEL,
  threadTs: ROOT,
  sync: true,
  ...overrides,
});
