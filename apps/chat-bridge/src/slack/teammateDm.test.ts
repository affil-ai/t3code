import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import { Bridge, type InboundEvent } from "../bridge.ts";
import type { ChatPlatform, DirectSend, OutboundMessage } from "../platform.ts";
import { BridgeStore, ensureSchema } from "../store.ts";
import type { T3Tools } from "../t3Client.ts";
import { T3Threads } from "../threads.ts";
import { callTool, type ToolDeps } from "../toolServer.ts";
import { sendTeammateDm } from "./teammateDm.ts";

const WORKER = "worker";
const ROOT = "500.1";
const DM = `slack:DJEN:${ROOT}`;
const JEN = { userId: "UJEN", userName: "jen", fullName: "Jen" };

type Item = Record<string, unknown>;

/** A bridge with one chat, `origin`, bound to WORKER, and Slack's DM side faked. */
function setup(origin = "slack:C1:100.1", sent: () => DirectSend | Promise<DirectSend> = ok) {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const items: Array<Item> = [];
  const state: { active: string | null; finals: Record<string, string>; failSends: number } = {
    active: null,
    finals: {},
    failSends: 0,
  };
  let runs = 0;
  const tools: T3Tools = {
    upload: async () => {},
    call: async <T>(tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      const result = () => {
        if (tool === "t3_thread_send") {
          if (state.failSends-- > 0) throw new Error("T3 is unavailable");
          return args.mode === "queue"
            ? { runId: `run-${++runs}`, delivery: "queued" }
            : { runId: state.active ?? `run-${++runs}`, delivery: "steered" };
        }
        if (tool === "t3_thread_wait")
          return { runId: args.runId, status: "completed", timedOut: false };
        if (tool === "t3_thread_list") {
          const updatedAt = "2999-01-01T00:00:00.000Z";
          return { threads: [{ threadId: WORKER, latestRunId: null, updatedAt }], total: 1 };
        }
        if (tool === "t3_pending_request") return { requestIds: [] };
        if (tool === "t3_thread_read") {
          if (args.itemId !== undefined)
            return { thread: {}, items: [{ itemId: args.itemId, text: "PRIVATE FINAL" }] };
          const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
          return {
            thread: { title: "t", itemCount: items.length, activeRunId: state.active },
            recentRuns: [],
            items: items.map((item, position) => ({ position, ...item })).slice(after + 1),
            nextPosition: null,
            hasMore: false,
          };
        }
        return {};
      };
      return result() as T;
    },
  };
  const threads = new T3Threads(tools, {}, undefined, store);
  const posts: Array<OutboundMessage> = [];
  const direct: Array<{ userId: string; text: string; tag: string }> = [];
  const staff = new Set(["UJEN", "UBO"]);
  const tags = new Map<string, string>();
  const tagReads: Array<string> = [];
  const common = {
    place: "chat",
    access: { allowedUserIds: ["UASK", "UJEN", "UBO"] },
    person: (userId: string, name: string) => `${name} (<@${userId}>)`,
    firstTurnNote: () => "",
    refusal: () => "no",
    post: async (message: OutboundMessage) => void posts.push(message),
  };
  const slack: ChatPlatform = {
    ...common,
    id: "slack",
    name: "Slack",
    silentByDefault: true,
    directRoute: { projectId: "dm-project" },
    channelRoutes: [{ channelId: "C1", projectId: "p" }],
    teammateDms: {
      isTeammate: async (userId) => staff.has(userId),
      send: async (message) => {
        direct.push(message);
        return sent();
      },
      tagOf: async (key) => {
        tagReads.push(key);
        return tags.get(key);
      },
    },
  };
  const office: ChatPlatform = { ...common, id: "office", name: "Office" };
  const bridge = new Bridge({
    store,
    threads,
    settings: {},
    platforms: [slack, office],
    schedule: () => {},
    sleep: async () => {},
  });
  const bind = (chatThreadKey: string, chatKey: string) =>
    store.insertBinding({
      chatThreadKey,
      channelId: chatThreadKey.split(":")[1]!,
      projectId: "p",
      threadId: WORKER,
      chatKey,
      createdByUserId: "UASK",
    });
  bind(origin, "key-1");
  const deps = {
    bindingByChatKey: (key: string) => store.bindingByChatKey(key),
    dmTeammate: (request) => sendTeammateDm({ store, core: bridge, platform: slack }, request),
  } as Partial<ToolDeps> as ToolDeps;
  const dm = async (overrides: Record<string, unknown> = {}) => {
    const result = await callTool(deps, "slack_dm_teammate", {
      chatKey: "key-1",
      recipient: "UJEN",
      text: "Ada asks: is the copy final?",
      requestId: "ask-1",
      authorization: "Ada: ask Jen if the copy is final",
      ...overrides,
    });
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    return { error: result.isError === true, text };
  };
  return {
    store,
    bridge,
    calls,
    items,
    state,
    posts,
    direct,
    staff,
    tags,
    tagReads,
    bind,
    dm,
    deps,
    sends: () => calls.filter((call) => call.tool === "t3_thread_send"),
    launches: () => calls.filter((call) => call.tool === "t3_thread_launch"),
  };
}

function ok(): DirectSend {
  return { kind: "sent", chatThreadKey: DM };
}

const reply = (ts: string, overrides: Partial<InboundEvent> = {}): InboundEvent => ({
  eventId: `slack:DJEN:${ts}`,
  chatThreadKey: DM,
  channelId: "DJEN",
  messageId: ts,
  kind: "mention",
  addressed: true,
  direct: true,
  author: JEN,
  text: "Not yet, legal is reviewing",
  files: [],
  mentions: [],
  ...overrides,
});

it("sends one DM per request, keeps the chat's binding, and posts nothing in the chat", async () => {
  const t = setup();
  const before = t.store.bindingsForThread(WORKER);
  assert.isFalse((await t.dm()).error);
  assert.include(t.direct[0]!.text, "is the copy final?");
  assert.notInclude(t.direct[0]!.text, "Ada: ask Jen");
  assert.include((await t.dm()).text, "Already sent");
  assert.include((await t.dm({ text: "Something else" })).text, "different DM");
  assert.include((await t.dm({ recipient: "UBO" })).text, "different DM");
  assert.lengthOf(t.direct, 1);
  assert.deepStrictEqual(t.store.bindingsForThread(WORKER), before);
  assert.isUndefined(t.store.binding(DM));
  assert.isFalse(t.store.synced(WORKER));
  assert.deepStrictEqual(t.posts, []);
});

it("needs an authorization, a member id, a known chat and an Office or Slack chat", async () => {
  const t = setup();
  assert.include((await t.dm({ authorization: " " })).text, "explicitly asked");
  assert.include((await t.dm({ authorization: undefined })).text, "explicitly asked");
  for (const recipient of ["C1", "DJEN", "jen", "UJEN,UBO", ""])
    assert.isTrue((await t.dm({ recipient })).error, recipient);
  assert.isTrue((await t.dm({ requestId: undefined })).error);
  assert.include((await t.dm({ text: "use key-1" })).text, "chat key");
  assert.include((await t.dm({ chatKey: "nope" })).text, "Unknown chat key");
  const linear = setup("linear:issue");
  assert.include((await linear.dm()).text, "Only a Slack or Office chat");
  const off = await callTool({ ...t.deps, dmTeammate: undefined }, "slack_dm_teammate", {
    chatKey: "key-1",
  });
  assert.isTrue(off.isError);
  assert.lengthOf([...t.direct, ...linear.direct], 0);
});

it("refuses anyone not verified, and fails closed when the check fails", async () => {
  const t = setup();
  assert.include((await t.dm({ recipient: "UGUEST" })).text, "isn't verified");
  const failing = setup();
  const text = await sendTeammateDm(
    {
      store: failing.store,
      core: failing.bridge,
      platform: {
        teammateDms: {
          isTeammate: async () => {
            throw new Error("users.info failed");
          },
          send: async () => assert.fail("sent unverified"),
          tagOf: async () => undefined,
        },
      },
    },
    {
      binding: failing.store.binding("slack:C1:100.1")!,
      recipient: "UJEN",
      text: "x",
      requestId: "r",
      authorization: "a",
    },
  ).catch((error: Error) => error.message);
  assert.include(text, "Couldn't verify");
  assert.lengthOf(t.direct, 0);
});

it("never resends an ambiguous DM, and retries one Slack refused", async () => {
  for (const outcome of [
    () => ({ kind: "unknown" }) as const,
    () => Promise.reject<DirectSend>(new Error("socket hang up")),
  ]) {
    const t = setup(undefined, outcome);
    assert.include((await t.dm()).text, "unconfirmed");
    assert.include((await t.dm()).text, "unconfirmed");
    assert.lengthOf(t.direct, 1);
  }
  let refused = true;
  const t = setup(undefined, () =>
    refused ? { kind: "refused", code: "ratelimited" } : { kind: "sent", chatThreadKey: DM },
  );
  assert.include((await t.dm()).text, "Nothing was sent");
  refused = false;
  assert.isFalse((await t.dm()).error);
  assert.lengthOf(t.direct, 2);
});

it("sends once when the same request is made twice at once", async () => {
  const t = setup();
  const both = await Promise.all([t.dm(), t.dm()]);
  assert.lengthOf(t.direct, 1);
  assert.lengthOf(
    both.filter((each) => !each.error),
    1,
  );
});

it("hands the recipient's threaded reply privately to the worker, in a run of its own", async () => {
  const t = setup();
  await t.dm();
  t.state.active = "chat-run";
  assert.deepStrictEqual(await t.bridge.receive(reply("500.2")), {
    type: "followed_up",
    threadId: WORKER,
    delivery: "queued",
  });
  await t.bridge.receive(reply("500.2"));
  const [send, ...more] = t.sends();
  assert.lengthOf(more, 0);
  assert.strictEqual(send!.args.threadId, WORKER);
  assert.strictEqual(send!.args.mode, "queue");
  assert.include(String(send!.args.message), "legal is reviewing");
  assert.include(String(send!.args.message), "never approves a release");
  assert.isUndefined(t.store.binding(DM));
  assert.isFalse(t.store.isOwed("run-1"));
  assert.lengthOf(t.launches(), 0);
  assert.deepStrictEqual(t.posts, []);
});

it("retries a reply T3 couldn't take, under the same request", async () => {
  const t = setup();
  await t.dm();
  t.state.failSends = 1;
  assert.deepStrictEqual(await t.bridge.receive(reply("500.2")), { type: "pending" });
  assert.lengthOf(t.store.inbox(DM), 1);
  assert.strictEqual(t.sends()[0]!.args.clientRequestId, "chat-bridge:slack:DJEN:500.2");
});

it("takes commands in a reply as text", async () => {
  const t = setup();
  await t.dm();
  for (const [index, text] of ["stop", "!opus", "mute"].entries())
    await t.bridge.receive(reply(`500.${index + 2}`, { text }));
  assert.lengthOf(t.sends(), 3);
  assert.isFalse(t.calls.some((call) => /interrupt|configure/.test(call.tool)));
  assert.isFalse(t.store.binding("slack:C1:100.1")!.muted);
});

it("ignores anyone else in the DM thread, and the recipient once no longer staff", async () => {
  const t = setup();
  await t.dm();
  for (const [index, overrides] of [
    { author: { userId: "UBO", userName: "bo", fullName: "Bo" } },
    { author: { ...JEN, isBot: true } },
    { preparedBy: "office" as const },
    { automated: true },
  ].entries())
    assert.deepStrictEqual(await t.bridge.receive(reply(`600.${index}`, overrides)), {
      type: "ignored",
      reason: "not_allowed",
    });
  assert.deepStrictEqual(t.posts, []);
  t.staff.delete("UJEN");
  await t.bridge.receive(reply("500.9"));
  assert.deepStrictEqual(
    t.posts.map((post) => post.chatThreadKey),
    [DM],
  );
  assert.lengthOf([...t.sends(), ...t.launches()], 0);
});

it("leaves a new top-level DM on its usual route", async () => {
  const t = setup();
  await t.dm();
  await t.bridge.receive(reply("700.1", { chatThreadKey: "slack:DJEN:700.1" })).catch(() => {});
  assert.lengthOf(t.launches(), 1);
  assert.lengthOf(t.sends(), 0);
  assert.lengthOf(t.tagReads, 0);
});

it("recognizes a reply to a DM whose send was never confirmed", async () => {
  const t = setup(undefined, () => ({ kind: "unknown" }));
  await t.dm();
  t.tags.set(DM, t.direct[0]!.tag);
  await t.bridge.receive(reply("500.2"));
  assert.lengthOf(t.sends(), 1);
  assert.lengthOf(t.launches(), 0);
  assert.include((await t.dm()).text, "Already sent");
});

it("keeps a slack_start from taking over the DM's thread", async () => {
  const t = setup();
  await t.dm();
  assert.strictEqual(t.bridge.slackDmThread(ROOT), DM);
  assert.include(
    (await t.bridge.attachRefusal({ threadId: "other", chatThreadKey: DM, replace: true }))!,
    "private DM",
  );
});

it("queues an Office message behind the private run, and never posts that run in Office", async () => {
  const t = setup("office:chat");
  await t.dm();
  await t.bridge.receive(reply("500.2"));
  t.state.active = "run-1";
  const asked = (id: string): InboundEvent => ({
    ...reply(id),
    eventId: `office:${id}`,
    chatThreadKey: "office:chat",
    channelId: "chat",
    direct: false,
    author: { userId: "UASK", userName: "ada", fullName: "Ada" },
    text: "any news?",
  });
  await t.bridge.receive(asked("1"));
  assert.strictEqual(t.sends().at(-1)!.args.mode, "queue");
  await t.bridge.idle();
  // Only the Office message's own run is owed there.
  assert.isFalse(t.store.isOwed("run-1"));
  assert.isTrue(t.store.isOwed("run-2"));
});

it("owes no chat a run that a private run's own work starts", async () => {
  const t = setup("office:chat");
  await t.dm();
  await t.bridge.receive(reply("500.2"));
  t.store.startNotificationCursor(WORKER, -1);
  t.items.push(
    { itemId: "a", type: "user_message", runId: "run-1", status: "completed" },
    { itemId: "b", type: "notification", runId: "run-wake", status: "completed" },
    { itemId: "c", type: "assistant_message", runId: "run-wake", text: "PRIVATE FINAL" },
  );
  await t.bridge.resume();
  await t.bridge.idle();
  assert.strictEqual(t.store.meta("private_run:run-wake"), "1");
  assert.isFalse(t.store.isOwed("run-wake"));
  assert.deepStrictEqual(t.posts, []);
});
