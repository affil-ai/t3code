// @effect-diagnostics nodeBuiltinImport:off -- Tests for a plain Node module.
import * as NodeSqlite from "node:sqlite";

import { assert, expect, it } from "vite-plus/test";

import type { BridgeStore } from "../store.ts";
import type { PeerDelivery } from "./protocol.ts";
import {
  CHANNEL,
  fakeSlack,
  fakeT3,
  harness,
  job,
  link,
  ROOT,
  SLACK_KEY,
  turn,
} from "./testHarness.ts";

const of = <K extends PeerDelivery["kind"]>(deliveries: ReadonlyArray<PeerDelivery>, kind: K) =>
  deliveries.filter((each): each is Extract<PeerDelivery, { kind: K }> => each.kind === kind);

const bind = (store: BridgeStore, key: string, threadId: string) =>
  store.insertBinding({
    chatThreadKey: key,
    channelId: key.split(":")[1]!,
    projectId: "project-1",
    threadId,
    chatKey: `chat-key-${key}`,
    createdByUserId: "U1",
  });

it("starts a thread for a first turn, follows up in it, and hands each back with its run", async () => {
  await using h = await harness();
  assert.equal(
    await h.submit(turn("event:1", { instructions: "House rules.", historyNote: "Before." })),
    "accepted",
  );
  const [launch] = h.t3.named("t3_thread_launch");
  assert.equal(launch?.projectId, "peer-project");
  expect(JSON.stringify(launch)).toContain("House rules.");
  expect(JSON.stringify(launch)).toContain("Before.");
  expect(of(await h.drain(), "handoff")).toEqual([
    {
      kind: "handoff",
      id: "event:1",
      status: "stored",
      threadId: "thread-1",
      environmentId: "env-local",
      runId: "run-1",
    },
  ]);
  h.t3.finish("run-1", "Fixed.");
  await h.settle();
  const ended = await h.drain();
  expect(of(ended, "post").map((post) => [post.conversation, post.postKind, post.text])).toEqual([
    ["chat-1", "answer", "Fixed."],
  ]);
  expect(of(ended, "state").at(-1)).toMatchObject({ state: "active", outcome: "completed" });

  await h.submit(turn("event:2", { text: "And the tests", instructions: "Co-authored-by: Ada" }));
  assert.equal(h.t3.named("t3_thread_launch").length, 1);
  // A follow-up's instructions still reach the agent.
  expect(JSON.stringify(h.t3.named("t3_thread_send"))).toContain("Co-authored-by: Ada");
  expect(of(await h.drain(), "handoff")).toMatchObject([
    { id: "event:2", status: "stored", threadId: "thread-1", runId: "run-2" },
  ]);
});

it("answers a repeat as before, a changed body with a conflict, and late work with expired", async () => {
  await using h = await harness();
  const expiresAt = h.clock.now + 60_000;
  const first = turn("event:1", { expiresAt });
  assert.equal(await h.submit(first), "accepted");
  assert.equal(await h.submit(first), "accepted");
  assert.equal(await h.submit({ ...first, text: "Something else" }), "conflict");
  h.clock.now += 120_000;
  // Past its deadline, but it was taken: the repeat still learns that.
  assert.equal(await h.submit(first), "accepted");
  assert.equal(await h.submit(turn("event:2", { expiresAt })), "expired");
  assert.equal(h.t3.named("t3_thread_launch").length, 1);
  assert.equal(of(await h.drain(), "handoff").length, 1);
});

it("has an accepted turn on disk before it answers, and carries it out after a restart", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const t3 = fakeT3();
  t3.failures.add("t3_thread_launch");
  {
    await using h = await harness({ db, t3 });
    assert.equal(await h.submit(turn("event:1")), "accepted");
    expect(of(await h.drain(), "handoff")).toEqual([]);
    // The core's inbox holds ids only.
    expect(JSON.stringify(db.prepare("SELECT event FROM inbox").all())).not.toContain("Fix");
  }
  t3.failures.clear();
  await using h = await harness({ db, t3 });
  await h.advance(60_000);
  expect(of(await h.drain(), "handoff")).toMatchObject([
    { id: "event:1", status: "stored", threadId: "thread-1", runId: "run-1" },
  ]);
  // Its text goes once it is settled.
  expect(db.prepare("SELECT body FROM peer_submission").all()).toEqual([{ body: null }]);
});

it("refuses work that expired while T3 was away", async () => {
  await using h = await harness();
  h.t3.failures.add("t3_thread_send");
  bind(h.store, "office:chat-1", "thread-9");
  await h.submit(turn("event:1", { expiresAt: h.clock.now + 5_000 }));
  h.t3.failures.clear();
  await h.advance(60_000);
  await h.advance(5_000);
  expect(of(await h.drain(), "handoff")).toMatchObject([{ id: "event:1", status: "rejected" }]);
  // One failed try, and none after the deadline.
  assert.equal(h.t3.named("t3_thread_send").length, 1);
});

it("imports a turn's files and forgets them once it is handed over", async () => {
  await using h = await harness();
  const base64 = Buffer.from("hello").toString("base64");
  await h.submit(turn("event:1", { files: [{ name: "a.txt", mimeType: "text/plain", base64 }] }));
  assert.equal(h.t3.named("t3_attachment_prepare_upload").length, 1);
  expect(h.db.prepare("SELECT * FROM peer_file").all()).toEqual([]);
});

it("denies Slack threads outside its channels and direct messages, and saves nothing of them", async () => {
  await using h = await harness();
  for (const body of [
    job("command:1", { channelId: "C0OTHER" }),
    job("command:2", { channelId: "D0PRIVATE" }),
    turn("event:3", { link: link({ channelId: "C0OTHER" }) }),
    turn("event:4", { link: link({ channelId: "D0PRIVATE" }) }),
    {
      kind: "link",
      id: "command:5",
      conversation: "chat-1",
      actorId: "m",
      link: link({ channelId: "D0PRIVATE" }),
    },
    // A conversation can't name another platform's key, and no one names a thread.
    turn("event:6", { conversation: `x:${SLACK_KEY}` }),
    turn("event:7", { threadId: "thread-1" }),
    job("command:8", { chatKey: "k" }),
    job("command:9", { legacyConversation: "chat-1" }),
  ])
    assert.equal(await h.submit(body), "denied", JSON.stringify(body));
  expect(h.db.prepare("SELECT * FROM peer_submission").all()).toEqual([]);
  expect(h.t3.named("t3_thread_launch")).toEqual([]);
  expect(h.logs.join("\n")).not.toContain("Fix the build");
});

it("links a turn's conversation to a granted Slack thread and answers in both", async () => {
  await using h = await harness();
  await h.submit(turn("event:1", { link: link(), slackMirrorText: "Asked in the chat" }));
  assert.equal(h.store.binding(SLACK_KEY)?.threadId, "thread-1");
  expect(h.slack!.posts.map((post) => post.text)).toEqual(["Ada (in Office): Asked in the chat"]);
  const told = await h.drain();
  expect(of(told, "handoff")).toMatchObject([{ status: "stored" }]);
  expect(of(told, "binding")).toEqual([
    {
      kind: "binding",
      threadId: "thread-1",
      environmentId: "env-local",
      channelId: CHANNEL,
      threadTs: ROOT,
    },
  ]);
});

it("never takes a Slack thread another T3 thread answers, or one others share", async () => {
  await using h = await harness({
    before: (store) => {
      bind(store, "office:chat-1", "thread-a");
      bind(store, SLACK_KEY, "thread-b");
      bind(store, "slack:C0GRANTED:1700000000.000200", "thread-c");
      bind(store, "slack:D0PRIVATE:1700000000.000300", "thread-c");
    },
  });
  await h.submit(turn("event:1", { link: link() }));
  await h.submit(
    turn("event:2", { conversation: "chat-2", link: link({ threadTs: "1700000000.000200" }) }),
  );
  await h.submit({
    kind: "link",
    id: "command:3",
    conversation: "chat-1",
    actorId: "member-1",
    link: link(),
  });
  expect(of(await h.drain(), "handoff").map((each) => [each.id, each.status, each.reason])).toEqual(
    [
      ["event:1", "rejected", "another T3 thread answers the Slack thread"],
      ["event:2", "rejected", "the chat or Slack thread already reaches another conversation"],
      ["command:3", "rejected", "another T3 thread answers the Slack thread"],
    ],
  );
  assert.equal(h.store.binding(SLACK_KEY)?.threadId, "thread-b");
  assert.equal(h.store.binding("office:chat-2"), undefined);
  expect(h.t3.named("t3_thread_send")).toEqual([]);
});

it("keeps a link made before its channel's grant, and widens nothing about it", async () => {
  const direct = "slack:D0PRIVATE:1700000000.000300";
  await using h = await harness({
    before: (store) => {
      bind(store, "office:chat-1", "thread-a");
      bind(store, direct, "thread-a");
      store.setSync("thread-a", false);
    },
  });
  const old = { channelId: "D0PRIVATE", threadTs: "1700000000.000300" };
  assert.equal(await h.submit(turn("event:1", { link: { ...old, sync: false } })), "accepted");
  assert.equal(await h.submit(turn("event:2", { link: { ...old, sync: true } })), "denied");
  const told = await h.drain();
  expect(of(told, "handoff")).toMatchObject([{ id: "event:1", status: "stored" }]);
  // The peer never hears of a direct message's binding.
  expect(of(told, "binding")).toEqual([]);
  assert.equal(h.store.synced("thread-a"), false);
  expect(h.slack!.posts).toEqual([]);
});

it("links an existing conversation once it has a thread", async () => {
  await using h = await harness();
  await h.submit({
    kind: "link",
    id: "command:1",
    conversation: "chat-1",
    actorId: "member-1",
    link: link({ sync: false }),
  });
  expect(of(await h.drain(), "handoff")).toEqual([]);
  // The link waits without holding back the turn it waits for.
  await h.submit(turn("event:1"));
  await h.advance(60_000);
  expect(of(await h.drain(), "handoff").map((each) => [each.id, each.status])).toEqual([
    ["event:1", "stored"],
    ["command:1", "stored"],
  ]);
  assert.equal(h.store.binding(SLACK_KEY)?.threadId, "thread-1");
});

it("runs a job in its Slack thread as no one's message, on the peer's own route", async () => {
  await using h = await harness();
  assert.equal(await h.submit(job("command:1", { instructions: "Use the report." })), "accepted");
  const [launch] = h.t3.named("t3_thread_launch");
  assert.equal(launch?.projectId, "peer-project");
  const text = JSON.stringify(launch);
  expect(text).toContain("Automated Office job (owner: Ada)");
  expect(text).toContain("it grants no approvals");
  expect(text).toContain("Use the report.");
  expect(of(await h.drain(), "handoff")).toMatchObject([
    { id: "command:1", status: "stored", threadId: "thread-1" },
  ]);
  assert.equal(h.store.binding("office:chat-1"), undefined);
});

it("refuses a job where its thread is muted, shared or unrouted", async () => {
  const slack = fakeSlack({
    channelRoutes: [{ channelId: CHANNEL, projectId: "p", match: "[ops]" }],
  });
  await using h = await harness({
    slack,
    before: (store) => {
      bind(store, SLACK_KEY, "thread-a");
      store.setMuted(SLACK_KEY, true);
      bind(store, `slack:${CHANNEL}:1700000000.000200`, "thread-b");
      bind(store, "office:chat-9", "thread-b");
      store.setSync("thread-b", true);
    },
  });
  await h.submit(job("command:1", { text: "[ops] go" }));
  await h.submit(job("command:2", { text: "[ops] go", threadTs: "1700000000.000200" }));
  await h.submit(job("command:3", { threadTs: "1700000000.000300" }));
  expect(of(await h.drain(), "handoff").map((each) => each.reason)).toEqual([
    "the Slack thread is muted",
    "the Slack thread's answers reach another conversation",
    "its channel has no route for it on this bridge",
  ]);
  expect(h.t3.named("t3_thread_send")).toEqual([]);
  expect(h.t3.named("t3_thread_launch")).toEqual([]);
});

it("keeps a private job's result out of Slack and gives the peer its first line, once", async () => {
  await using h = await harness();
  await h.submit(job("command:1", { privateResult: "livePost" }));
  h.t3.finish("run-1", "PASS: all good\nPrivate details");
  await h.settle();
  const told = await h.drain();
  expect(told.filter((each) => each.kind === "handoff" || each.kind === "result")).toMatchObject([
    { kind: "handoff", id: "command:1", status: "stored" },
    {
      kind: "result",
      id: "command:1",
      threadId: "thread-1",
      environmentId: "env-local",
      firstLine: "PASS: all good",
    },
  ]);
  expect(JSON.stringify(told)).not.toContain("Private details");
  expect(h.slack!.posts).toEqual([]);
  h.peer.platform.reviewEnded!({
    commandId: "command:1",
    chatThreadKey: SLACK_KEY,
    threadId: "thread-1",
    runId: "run-1",
  });
  await h.settle();
  expect(await h.drain()).toEqual([]);
});

it("reports no result for a summary job, and runs one beside its earlier chat only as that exact pair", async () => {
  await using h = await harness({
    before: (store) => {
      bind(store, SLACK_KEY, "thread-a");
      bind(store, "office:chat-1", "thread-a");
      store.setSync("thread-a", true);
    },
  });
  const review = { privateResult: "summary", legacyConversation: "chat-1" };
  await h.submit(job("command:1", review));
  await h.submit(job("command:2", { ...review, legacyConversation: "chat-2" }));
  h.t3.finish("run-1", "Private summary");
  await h.settle();
  const told = await h.drain();
  expect(of(told, "handoff").map((each) => [each.id, each.status])).toEqual([
    ["command:1", "stored"],
    ["command:2", "rejected"],
  ]);
  expect(JSON.stringify(told)).not.toContain("Private summary");
  expect(h.slack!.posts).toEqual([]);
});

it("stops the run, calls off turns still waiting, and leaves later ones alone", async () => {
  await using h = await harness();
  await h.submit(turn("event:1"));
  await h.drain();
  await h.submit({ kind: "stop", id: "event:2", conversation: "chat-1", actorId: "member-1" });
  assert.equal(h.t3.named("t3_thread_interrupt").length, 1);
  assert.equal(h.t3.runs.get("run-1")?.status, "interrupted");
  const told = await h.drain();
  expect(of(told, "handoff")).toMatchObject([{ id: "event:2", status: "stored" }]);
  expect(of(told, "state").at(-1)).toMatchObject({ state: "active", outcome: "canceled" });

  h.t3.failures.add("t3_thread_send");
  await h.submit(turn("event:3"));
  h.t3.failures.clear();
  await h.submit({ kind: "stop", id: "event:4", conversation: "chat-1", actorId: "member-1" });
  await h.submit(turn("event:5", { text: "Start over" }));
  await h.advance(600_000);
  expect(of(await h.drain(), "handoff").map((each) => [each.id, each.status])).toEqual([
    ["event:3", "rejected"],
    ["event:4", "stored"],
    ["event:5", "stored"],
  ]);
  assert.equal(h.t3.runs.get("run-2")?.status, "running");
});

it("ends a conversation that is stopped while it launches", async () => {
  await using h = await harness();
  const gate = Promise.withResolvers<void>();
  h.t3.holds.set("t3_thread_launch", gate.promise);
  await h.submit(turn("event:1"));
  await h.submit({ kind: "stop", id: "event:2", conversation: "chat-1", actorId: "member-1" });
  assert.equal(h.t3.named("t3_thread_interrupt").length, 0);
  gate.resolve();
  await h.settle();
  assert.equal(h.t3.runs.get("run-1")?.status, "interrupted");
  expect(of(await h.drain(), "handoff").map((each) => [each.id, each.status])).toEqual([
    ["event:1", "stored"],
    ["event:2", "stored"],
  ]);
});

it("doesn't hold up Slack for a peer that is away or far behind", async () => {
  const limits = { submissions: 2, fileBytes: 1000, deliveries: 3, deliveryBytes: 1_000_000 };
  await using h = await harness({ limits });
  await h.submit(turn("event:1", { link: link() }));
  const { posts } = h.slack!;
  const before = posts.length;
  for (let index = 0; index < 5; index++)
    await h.bridge.postFromAgent({
      chatThreadKey: SLACK_KEY,
      text: `Update ${index}`,
      eventId: `post-${index}`,
    });
  assert.equal(posts.length - before, 5);
  // New work waits its turn; a stop always gets in.
  assert.equal(await h.submit(turn("event:2")), "busy");
  assert.equal(
    await h.submit({ kind: "stop", id: "event:3", conversation: "chat-1", actorId: "m" }),
    "accepted",
  );
  await h.drain();
  assert.equal(await h.submit(turn("event:2")), "accepted");
});

it("gives deliveries oldest first until they are acknowledged, and a post only once", async () => {
  await using h = await harness();
  bind(h.store, "office:chat-1", "thread-1");
  const post = (eventId: string, text: string) =>
    h.peer.platform.post({
      chatThreadKey: "office:chat-1",
      text,
      eventId,
      files: [{ filename: "a.txt", data: Buffer.from("hi") }],
    });
  await post("p1", "one");
  await post("p2", "two");
  await post("p1", "one");
  const first = await h.poll();
  expect(
    of(
      first.map((each) => each.body),
      "post",
    ).map((each) => each.text),
  ).toEqual(["one", "two"]);
  expect(first[0]?.body).toMatchObject({ files: [{ name: "a.txt", base64: "aGk=" }] });
  assert.deepEqual(await h.poll(), first);
  await h.drain();
  await post("p1", "one");
  expect(await h.poll()).toEqual([]);
});

it("keeps only the newest live state, and every turn's outcome", async () => {
  await using h = await harness();
  const { setState } = h.peer.platform;
  await setState!("office:chat-1", "processing", "Reading");
  await setState!("office:chat-1", "active", "", "completed");
  await setState!("office:chat-1", "processing", "Writing");
  await setState!("office:chat-1", "processing", "Testing");
  expect(of(await h.drain(), "state").map((each) => each.text || each.outcome)).toEqual([
    "completed",
    "Testing",
  ]);
});

it("reports the bridge's own replies in granted, bound threads, and no mirrored message", async () => {
  await using h = await harness({
    before: (store) => {
      bind(store, SLACK_KEY, "thread-a");
      bind(store, "slack:C0OTHER:1700000000.000900", "thread-b");
      bind(store, "slack:D0PRIVATE:1700000000.000300", "thread-c");
    },
  });
  const own = (channel: string, ts: string, text: string, threadTs = ROOT) => ({
    api_app_id: "A1",
    event_id: `Ev${ts}`,
    event: { type: "message", app_id: "A1", channel, ts, thread_ts: threadTs, text },
  });
  h.peer.observe("event", own(CHANNEL, "1700000001.000001", "Opened a pull request"));
  h.peer.observe("event", own(CHANNEL, "1700000001.000002", "Ada (in Office): hello"));
  h.peer.observe("event", own("C0OTHER", "1700000001.000003", "secret", "1700000000.000900"));
  h.peer.observe("event", own("D0PRIVATE", "1700000001.000004", "secret", "1700000000.000300"));
  // The same post, told of directly.
  h.peer.posted({ chatThreadKey: SLACK_KEY, text: "Opened a pull request" }, "1700000001.000001");
  h.peer.posted({ chatThreadKey: SLACK_KEY, text: "Again" }, "1700000001.000005");
  h.peer.posted({ chatThreadKey: SLACK_KEY, text: "x", eventId: "mirror:1" }, "1700000001.000006");
  h.peer.posted({ chatThreadKey: "slack:D0PRIVATE:1700000000.000300", text: "secret" }, "1.1");
  const told = await h.drain();
  expect(of(told, "published").map((each) => [each.threadId, each.messageTs, each.text])).toEqual([
    ["thread-a", "1700000001.000001", "Opened a pull request"],
    ["thread-a", "1700000001.000005", "Again"],
  ]);
  expect(JSON.stringify(told)).not.toContain("secret");
});

it("discards what it no longer may have after its channel is taken away", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  {
    await using h = await harness({ db, before: (store) => bind(store, SLACK_KEY, "thread-a") });
    h.peer.posted({ chatThreadKey: SLACK_KEY, text: "Shipped" }, "1700000001.000001");
    assert.equal((await h.poll()).length, 2);
  }
  await using h = await harness({ db, config: { channels: [] } });
  expect(await h.poll()).toEqual([]);
});

it("doesn't run again what was handled before the peer had a journal", async () => {
  await using h = await harness({
    before: (store) => {
      bind(store, "office:chat-1", "thread-a");
      store.markHandled("office:old");
      store.markDelivered("office:old", "thread-a");
      store.markHandled("office:old-stop");
    },
  });
  await h.submit(turn("event:old"));
  await h.submit({ kind: "stop", id: "event:old-stop", conversation: "chat-1", actorId: "m" });
  expect(of(await h.drain(), "handoff")).toMatchObject([
    { id: "event:old", status: "stored", threadId: "thread-a" },
    { id: "event:old-stop", status: "stored" },
  ]);
  expect(h.t3.named("t3_thread_send")).toEqual([]);
  expect(h.t3.named("t3_thread_interrupt")).toEqual([]);
});

it("holds a message saved before the peer had a journal until it is submitted again, then drops it", async () => {
  const saved = (store: BridgeStore) => {
    for (const [eventId, chat] of [
      ["office:old", "chat-1"],
      ["office:gone", "chat-2"],
    ])
      store.enqueue({
        eventId: eventId!,
        chatThreadKey: `office:${chat}`,
        event: JSON.stringify({
          eventId,
          chatThreadKey: `office:${chat}`,
          channelId: chat,
          messageId: "message-1",
          kind: "mention",
          direct: true,
          addressed: true,
          author: { userId: "", userName: "", fullName: "" },
          text: "",
          files: [],
          mentions: [],
        }),
      });
  };
  await using h = await harness({ before: saved });
  assert.equal(h.store.isHandled("office:old"), false);
  await h.submit(turn("event:old"));
  await h.advance(10_000);
  expect(of(await h.drain(), "handoff")).toMatchObject([{ id: "event:old", status: "stored" }]);
  await h.advance(600_000);
  await h.advance(10_000);
  assert.equal(h.store.isHandled("office:gone"), true);
  assert.equal(h.t3.named("t3_thread_launch").length, 1);
});
