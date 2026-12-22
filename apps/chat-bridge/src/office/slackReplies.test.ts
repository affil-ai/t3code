// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import type { OutboundMessage } from "../platform.ts";
import type { SlackChatHost } from "../slack/host.ts";
import { slackPlatform } from "../slack/platform.ts";
import { BridgeStore, ensureSchema, type Binding } from "../store.ts";
import {
  createSlackReplyReporter,
  type SlackReplyReport,
  type SlackReplyStatus,
} from "./slackReplies.ts";
import type { Timer } from "./threadChannels.ts";

const ENV = "env-1";
const KEY = "slack:C0BRIDGE01:1795463000.000001";
const PR = "https://github.com/affil-ai/nextcard/pull/5124";

const binding = (chatThreadKey: string, threadId: string): Binding => ({
  chatThreadKey,
  channelId: chatThreadKey.split(":")[1] ?? "",
  projectId: "project",
  threadId,
  chatKey: `key-${threadId}-${chatThreadKey}`,
  createdByUserId: "",
});

const reply = (fields: Partial<OutboundMessage> = {}): OutboundMessage => ({
  eventId: "tool:thread-1:call-1",
  chatThreadKey: KEY,
  text: `Opened ${PR}`,
  kind: "update",
  ...fields,
});

/** Runs what the reporter scheduled, and waits for it, instead of waiting on the clock. */
const manualTimer = () => {
  let queued: Array<() => unknown> = [];
  const timer: Timer = {
    set: (run) => {
      queued.push(run);
      return { cancel: () => (queued = queued.filter((each) => each !== run)) };
    },
  };
  const fire = async () => {
    const due = queued;
    queued = [];
    await Promise.all(due.map((run) => run()));
  };
  return { timer, fire, pending: () => queued.length };
};

/** A reporter on `db` with a clock, a manual timer, and an Office that answers `answers` in turn. */
const harness = (
  db: NodeSqlite.DatabaseSync,
  clock: { now: number },
  answers: Array<SlackReplyStatus | Error>,
) => {
  const store = new BridgeStore(db, () => clock.now);
  const calls: Array<string> = [];
  const sent: Array<SlackReplyReport> = [];
  const logs: Array<string> = [];
  const clockwork = manualTimer();
  const reporter = createSlackReplyReporter({
    store,
    send: async (report) => {
      calls.push("send");
      sent.push(report);
      const answer = answers.shift() ?? "linked";
      if (answer instanceof Error) throw answer;
      return { status: answer };
    },
    reportBindings: async () => void calls.push("bindings"),
    environmentId: ENV,
    log: (line) => void logs.push(line),
    now: () => clock.now,
    timer: clockwork.timer,
  });
  return { store, reporter, calls, sent, logs, clockwork };
};

const freshDb = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  return db;
};

it("reports the PRs a confirmed Slack reply names once, after the bindings, with its T3 thread", async () => {
  const clock = { now: 1_000 };
  const { store, reporter, calls, sent, clockwork } = harness(freshDb(), clock, []);
  store.insertBinding(binding(KEY, "thread-1"));
  const remote = "slack:D0PERSON1:1795463100.000001";
  store.insertBinding(binding(remote, "thread-2"));
  store.setThreadEnvironment("thread-2", "env-mac");

  reporter.posted(
    reply({
      text: `Opened ${PR} and <https://github.com/affil-ai/office/pull/7|office#7>; again ${PR}, not https://github.com/someone/else/pull/1`,
    }),
  );
  // The same post saved again, as a retried delivery would, is one receipt.
  reporter.posted(reply());
  reporter.posted(reply({ eventId: "fallback:dm", chatThreadKey: remote }));
  assert.equal(clockwork.pending(), 1);
  await clockwork.fire();

  assert.deepEqual(calls, ["bindings", "send", "send"]);
  assert.deepEqual(sent, [
    {
      environmentId: ENV,
      threadId: "thread-1",
      slack: { channelId: "C0BRIDGE01", threadTs: "1795463000.000001" },
      pullRequests: [
        { repo: "nextcard", number: 5124 },
        { repo: "office", number: 7 },
      ],
    },
    {
      environmentId: "env-mac",
      threadId: "thread-2",
      slack: { channelId: "D0PERSON1", threadTs: "1795463100.000001" },
      pullRequests: [{ repo: "nextcard", number: 5124 }],
    },
  ]);
  assert.isUndefined(store.nextSlackReplyReceiptAt());
  assert.equal(clockwork.pending(), 0);
});

it("saves nothing for mirrors, other platforms, unbound conversations or replies without PRs", async () => {
  const clock = { now: 1_000 };
  const { store, reporter, clockwork } = harness(freshDb(), clock, []);
  store.insertBinding(binding(KEY, "thread-1"));
  store.insertBinding(binding("office:chat-1", "thread-o"));
  store.insertBinding(binding("linear:issue-1", "thread-l"));

  // A person's message the bridge copied into the thread is not the bridge's reply.
  reporter.posted(reply({ eventId: `mirror:office:event-1:${KEY}` }));
  reporter.posted(reply({ chatThreadKey: "office:chat-1" }));
  reporter.posted(reply({ chatThreadKey: "linear:issue-1" }));
  // Not a conversation the bridge holds, so there is no T3 thread to vouch for it.
  reporter.posted(reply({ chatThreadKey: "slack:C0BRIDGE01:1795469999.000001" }));
  reporter.posted(reply({ text: "Done, no PR this time." }));

  assert.isUndefined(store.nextSlackReplyReceiptAt());
  assert.equal(clockwork.pending(), 0);
});

it("keeps a receipt Office hasn't taken across a restart and tries again until Office links it", async () => {
  const clock = { now: 1_000 };
  const db = freshDb();
  const before = harness(db, clock, [new Error("Office reportSlackReply failed.")]);
  before.store.insertBinding(binding(KEY, "thread-1"));
  before.reporter.posted(reply());
  await before.clockwork.fire();
  assert.deepEqual(before.calls, ["bindings", "send"]);
  assert.equal(before.store.nextSlackReplyReceiptAt(), 61_000);
  // Logs carry counts, never the conversation.
  assert.isTrue(before.logs.every((line) => !line.includes("C0BRIDGE01")));
  before.reporter.stop();

  // A restart: a new reporter on the same database. Office answers `unbound` until it has the binding.
  const after = harness(db, clock, ["unbound", "linked"]);
  assert.deepEqual(await after.reporter.sync(), { reported: 0 });
  assert.deepEqual(after.calls, ["bindings"]);
  clock.now = 61_000;
  await after.clockwork.fire();
  assert.equal(after.store.nextSlackReplyReceiptAt(), 181_000);
  clock.now = 181_000;
  await after.clockwork.fire();
  assert.deepEqual(after.calls, ["bindings", "bindings", "send", "bindings", "send"]);
  assert.lengthOf(after.sent, 2);
  assert.isUndefined(after.store.nextSlackReplyReceiptAt());
  assert.equal(after.clockwork.pending(), 0);
});

it("drops a receipt Office says another owner has, and one it never took within 7 days", async () => {
  const clock = { now: 1_000 };
  const { store, reporter, sent, logs, clockwork } = harness(freshDb(), clock, [
    "owned",
    "unbound",
    "unbound",
  ]);
  store.insertBinding(binding(KEY, "thread-1"));
  reporter.posted(reply({ eventId: "tool:thread-1:owned" }));
  await clockwork.fire();
  assert.lengthOf(sent, 1);
  assert.isUndefined(store.nextSlackReplyReceiptAt());

  reporter.posted(reply({ eventId: "tool:thread-1:never" }));
  await clockwork.fire();
  assert.lengthOf(sent, 2);
  clock.now += 7 * 86_400_000;
  await clockwork.fire();
  assert.lengthOf(sent, 3);
  assert.isUndefined(store.nextSlackReplyReceiptAt());
  assert.include(logs.join("\n"), "dropped 1 receipt(s) after 7 days");
});

it("records only posts Slack confirmed, and a failing receipt never fails or repeats the post", async () => {
  const posts: Array<string> = [];
  let confirmed = true;
  const host = {
    post: async (message: OutboundMessage) => {
      posts.push(message.text);
      return { confirmed };
    },
  } as unknown as SlackChatHost;
  const seen: Array<string> = [];
  const platform = slackPlatform({
    host: () => host,
    access: { allowedUserIds: [] },
    channelRoutes: [],
    onPosted: (message) => {
      seen.push(message.text);
      throw new Error("Office is down");
    },
  });
  await platform.post(reply({ text: "first" }));
  confirmed = false;
  // Slack hadn't shown the upload carrying this text, so Office isn't told of it.
  await platform.post(reply({ text: "screenshot" }));
  assert.deepEqual(posts, ["first", "screenshot"]);
  assert.deepEqual(seen, ["first"]);
});
