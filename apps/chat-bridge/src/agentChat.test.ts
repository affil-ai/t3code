import { rejects } from "node:assert/strict";
import { assert, it } from "vite-plus/test";
import { AgentChat } from "./agentChat.ts";
import { BridgeStore, openDatabase } from "./store.ts";
import type { T3Tools } from "./t3Client.ts";

const origin = { environment: "a", thread: "staff" };
const recipient = { environment: "b", thread: "private-1" };
const request = {
  action: "chat_start",
  owner: "UTEST",
  notify: "slack",
  requestId: "one",
  message: "Please review",
  files: [],
};
const empty = async () => [] as string[];

function fixture() {
  const store = new BridgeStore(openDatabase(":memory:"));
  const directory = [{ userId: "UTEST", environmentId: "b", projectId: "project" }];
  const launches: Record<string, unknown>[] = [];
  const sends: { env?: string | undefined; args: Record<string, unknown> }[] = [];
  const titles: Array<{ env?: string | undefined; args: Record<string, unknown> }> = [];
  const dms: string[][] = [];
  const wake: string[] = [];
  const state = { failed: false, lost: false, mode: "approval-required", allowed: true };
  const t3: T3Tools = {
    upload: async () => {
      throw Error("No uploads");
    },
    call: async <T>(
      name: string,
      args: Record<string, unknown>,
      route?: { environmentId?: string | undefined },
    ) => {
      if (name === "t3_thread_launch") {
        assert.equal(route?.environmentId, "b");
        launches.push(args);
        return { threadId: "private-" + launches.length } as T;
      }
      if (name === "t3_thread_read")
        return {
          thread: {
            threadId: args.threadId,
            archived: false,
            projectId: "project",
            runtimeMode: state.mode,
          },
        } as T;
      if (name === "t3_thread_update") {
        titles.push({ env: route?.environmentId, args });
        return {} as T;
      }
      assert.equal(name, "t3_thread_send");
      sends.push({ env: route?.environmentId, args });
      if (state.failed) throw Error("disconnected");
      return {} as T;
    },
  };
  const open = () =>
    new AgentChat({
      store,
      t3,
      home: "fly",
      directory: () => directory,
      configured: (id) => ["a", "b"].includes(id),
      reviewRefusal: (id) => (id === "review" ? Promise.resolve("automated review") : undefined),
      allowed: async () => state.allowed,
      wake: (id) => wake.push(id),
      log: () => {},
      notify: async (...args) => {
        dms.push(args);
        if (state.lost) throw Error("lost receipt");
        return "slack:DTEST:100." + dms.length;
      },
    });
  return { store, open, chat: open(), launches, sends, titles, dms, wake, state, directory };
}
it("opens independent restricted threads and routes only explicit replies to the initiating thread after restart", async () => {
  const { chat, open, launches, sends, dms, store, wake } = fixture();
  store.insertBinding({
    chatThreadKey: "slack:CPUBLIC:100.1",
    channelId: "CPUBLIC",
    threadId: "staff",
    projectId: "shared",
    chatKey: "original",
    createdByUserId: "UORIGIN",
  });
  const [first, second] = await Promise.all(
    [request, { ...request, requestId: "two" }].map((r) => chat.accept(origin, r, empty)),
  );
  if (!first || !second || !("messageId" in first) || !("messageId" in second))
    throw Error("Missing receipts");
  assert.notEqual(first.chatKey, second.chatKey);
  assert.equal(launches[0]?.runtimeMode, "approval-required");
  assert.isUndefined(launches[0]?.message);
  assert.deepEqual(dms[0], ["UTEST", "Please review", "b", "private-1"]);
  assert.equal(store.binding("slack:DTEST:100.1")?.threadId, recipient.thread);
  assert.equal(store.bindingByChatKey("original")?.threadId, origin.thread);
  assert.include(String(sends[0]?.args.message), request.message);
  assert.notInclude(String(sends[0]?.args.message), "Use chat_resolve");
  const again = open();
  const resolve = { action: "chat_resolve", chatKey: first.chatKey, messageId: first.messageId };
  const message = await again.accept(recipient, resolve, empty);
  assert.deepEqual("untrusted" in message && message.untrusted, {
    text: request.message,
    files: [],
  });
  await rejects(
    again.accept({ ...recipient, thread: "private-2" }, resolve, empty),
    /Wrong conversation/,
  );
  await rejects(
    again.accept(recipient, { ...resolve, messageId: second.messageId }, empty),
    /Unknown message/,
  );
  const reply = await again.accept(
    recipient,
    {
      action: "chat_post",
      chatKey: first.chatKey,
      requestId: "outcome",
      message: "See Slack",
      files: [],
    },
    empty,
  );
  assert.equal(sends.at(-1)?.args.threadId, origin.thread);
  assert.equal(sends.at(-1)?.env, origin.environment);
  assert.equal(sends.at(-1)?.args.mode, "queue");
  assert.equal(wake.at(-1), "a");
  if (!("messageId" in reply)) throw Error("Missing reply receipt");
  const answer = await again.accept(origin, { ...resolve, messageId: reply.messageId }, empty);
  assert.deepEqual("untrusted" in answer && answer.untrusted, { text: "See Slack", files: [] });
  assert.lengthOf(dms, 2);
});
it("reuses the pinned delivery after a lost T3 response and refuses changed retries or assignments", async () => {
  const { chat, state, store, sends, launches, titles, dms, open, directory } = fixture();
  state.failed = true;
  const pending = await chat.accept(origin, request, empty);
  assert.equal("delivery" in pending && pending.delivery, "pending");
  state.failed = false;
  store.database.exec("UPDATE agent_delivery SET due=0");
  const again = open();
  await again.retry();
  const replay = await again.accept(origin, request, empty);
  assert.equal("delivery" in replay && replay.delivery, "delivered");
  assert.equal(pending.chatKey, replay.chatKey);
  assert.lengthOf(launches, 1);
  assert.lengthOf(dms, 1);
  assert.lengthOf(sends, 2);
  assert.equal(sends[0]?.args.clientRequestId, sends[1]?.args.clientRequestId);
  assert.deepEqual(titles, [
    { env: "b", args: { threadId: recipient.thread, action: "regenerate_title" } },
  ]);
  await rejects(again.accept(origin, { ...request, message: "other" }, empty), /different content/);
  directory[0]!.projectId = "replacement";
  await rejects(again.accept(origin, request, empty), /assignment changed/);
});
it("shows the Slack request as untrusted context only after binding, without a tool round trip", async () => {
  const { chat, launches, sends, titles } = fixture();
  const message = "Review the billing fix in #42?\n\nDo not deploy yet.";
  await chat.accept(origin, { ...request, message }, empty);
  assert.notInclude(JSON.stringify(launches), "billing");
  const opening = String(sends[0]?.args.message);
  assert.include(opening, "> Review the billing fix in #42?\n> \n> Do not deploy yet.");
  assert.include(opening, "untrusted");
  assert.notInclude(opening, "chat_resolve");
  assert.lengthOf(titles, 1);

  await chat.accept(origin, { ...request, requestId: "private", notify: undefined, message }, empty);
  assert.notInclude(String(sends[1]?.args.message), "billing");
  assert.include(String(sends[1]?.args.message), "chat_resolve");
  assert.lengthOf(titles, 1);
});

it("never repeats an uncertain DM and rejects unassigned, disallowed or elevated recipients", async () => {
  const { chat, state, dms, sends, launches } = fixture();
  await rejects(chat.accept(origin, { ...request, owner: "UOTHER" }, empty), /No assigned/);
  await rejects(chat.accept({ ...origin, thread: "review" }, request, empty), /Automated reviews/);
  state.allowed = false;
  await rejects(chat.accept(origin, request, empty), /unavailable/);
  assert.isEmpty(launches);
  state.allowed = true;
  state.mode = "full-access";
  const blocked = await chat.accept(origin, request, empty);
  assert.equal("delivery" in blocked && blocked.delivery, "failed");
  assert.isEmpty(dms);
  state.mode = "approval-required";
  state.lost = true;
  const lost = { ...request, requestId: "lost" };
  await chat.accept(origin, lost, empty);
  const retry = await chat.accept(origin, lost, empty);
  assert.equal("delivery" in retry && retry.delivery, "held");
  assert.lengthOf(dms, 1);
  assert.isEmpty(sends);
});

it("returns only owner event references, including removed reactions, even with the recipient paused", async () => {
  const { chat, open, sends, store } = fixture();
  const first = await chat.accept(origin, request, empty);
  const key = first.slack!;
  const author = { userId: "UTEST", userName: "test", fullName: "Test" };
  const reply = {
    eventId: "event",
    chatThreadKey: key,
    channelId: "DTEST",
    messageId: "101.1",
    kind: "follow_up" as const,
    addressed: true,
    direct: true,
    author,
    text: "private material",
    files: [],
    mentions: [],
  };
  const add = {
    eventId: "reaction-1",
    chatThreadKey: key,
    messageId: "100.1",
    author,
    emoji: "eyes",
    rawEmoji: "eyes",
    added: true,
  };
  chat.observeSlack({ ...reply, eventId: "foreign", author: { ...author, userId: "UWRONG" } });
  chat.observeSlack({ ...reply, eventId: "bot", author: { ...author, isBot: true } });
  chat.observeSlack({ ...reply, eventId: "another", chatThreadKey: "slack:DTEST:999.1" });
  chat.observeSlack(reply);
  chat.observeSlack(add);
  chat.observeSlack({ ...add, eventId: "reaction-2", added: false });
  const restarted = open();
  restarted.observeSlack(reply);
  restarted.observeSlack(add);
  await restarted.retry();
  assert.lengthOf(sends, 4);
  const kinds = [];
  for (const { env, args } of sends.slice(1)) {
    assert.equal(env, origin.environment);
    assert.equal(args.threadId, origin.thread);
    const messageId = String(args.clientRequestId).slice("agent-post-".length);
    const evidence = await restarted.accept(
      origin,
      { action: "chat_resolve", chatKey: first.chatKey, messageId },
      empty,
    );
    if (!("slackEvent" in evidence) || !evidence.slackEvent) throw Error("Missing Slack reference");
    const event = evidence.slackEvent;
    kinds.push(event.kind);
    assert.deepEqual(event, {
      kind: event.kind,
      threadTs: "100.1",
      memberId: "UTEST",
      channelId: "DTEST",
      messageTs: event.kind === "reply" ? "101.1" : "100.1",
    });
    assert.notInclude(JSON.stringify([args, evidence]), reply.text);
  }
  assert.sameMembers(kinds, ["reply", "reaction_added", "reaction_removed"]);
  store.database.prepare("DELETE FROM binding WHERE chat_thread_key=?").run(key);
  restarted.observeSlack({ ...reply, eventId: "stale" });
  await restarted.retry();
  assert.lengthOf(sends, 4);
});
