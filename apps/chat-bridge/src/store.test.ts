import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import { checkLegacyPeer } from "./legacyPeer.ts";
import { BridgeStore, ensureSchema } from "./store.ts";

const freshStore = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  return new BridgeStore(db);
};

const SESSION = "linear:issue-1:s:session-1";
const ISSUE = "linear:issue-1";

it("migrates old single bindings into unsynced groups and keeps replies and questions per conversation", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE binding (
      chat_thread_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL UNIQUE, chat_key TEXT NOT NULL UNIQUE,
      created_by_user_id TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    INSERT INTO binding VALUES ('peer:chat', 'chat', 'p', 't', 'key', 'member', 42);
    CREATE TABLE owed_reply (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
      chat_thread_key TEXT NOT NULL, posted_at INTEGER);
    INSERT INTO owed_reply VALUES ('r', 't', 'peer:chat', NULL);
    CREATE TABLE question (request_id TEXT PRIMARY KEY, chat_thread_key TEXT NOT NULL,
      thread_id TEXT NOT NULL, asked TEXT NOT NULL, message_id TEXT NOT NULL DEFAULT '',
      closed INTEGER NOT NULL DEFAULT 0);
    INSERT INTO question VALUES ('q', 'peer:chat', 't',
      '{"requestId":"q","questions":[],"answers":{},"submitted":[]}', '', 0);
  `);
  ensureSchema(db);
  ensureSchema(db);
  const store = new BridgeStore(db);
  const original = store.binding("peer:chat")!;
  assert.equal(original.chatKey, "key");
  assert.isFalse(store.synced("t"));
  assert.deepEqual(store.recipients("peer:chat"), ["peer:chat"]);
  store.insertBinding({
    ...original,
    chatThreadKey: "slack:C:1",
    channelId: "C",
    chatKey: "other-key",
  });
  assert.lengthOf(store.bindingsForThread("t"), 2);
  store.setSync("t", true);
  assert.deepEqual(store.recipients("peer:chat"), ["peer:chat", "slack:C:1"]);
  store.usedConversation("slack:C:1");
  assert.equal(store.bindingByThreadId("t")?.chatThreadKey, "slack:C:1");
  const peer = { runId: "r", threadId: "t", chatThreadKey: "peer:chat" };
  const slack = { ...peer, chatThreadKey: "slack:C:1" };
  store.oweReply(slack);
  assert.isTrue(store.claimReply(peer));
  assert.deepEqual(store.pendingReplies(), [slack]);
  assert.isFalse(store.claimReply(peer));
  assert.isTrue(store.claimReply(slack));
  store.releaseReply("r", "slack:C:1");
  assert.deepEqual(store.pendingReplies(), [slack]);
  const question = store.question("q", "peer:chat")!;
  assert.isTrue(store.addQuestion({ ...question, chatThreadKey: "slack:C:1" }));
  store.updateQuestion({ ...question, closed: true });
  assert.lengthOf(store.openQuestions("peer:chat"), 0);
  assert.lengthOf(store.openQuestions("slack:C:1"), 1);
});

it("moves a conversation to a new key with its context, and never onto a bound key", () => {
  const store = freshStore();
  store.insertBinding({
    chatThreadKey: SESSION,
    channelId: "ENG",
    projectId: "p",
    threadId: "thread-1",
    chatKey: "key-1",
    createdByUserId: "u",
  });
  store.addContext(SESSION, { eventId: "linear:c-2", line: "Ada: for the record" });
  assert.deepStrictEqual(store.boundKeys("linear:"), [SESSION]);
  assert.deepStrictEqual(store.boundKeys("slack:"), []);

  assert.isTrue(store.moveConversation(SESSION, ISSUE));
  assert.strictEqual(store.binding(ISSUE)?.threadId, "thread-1");
  assert.isUndefined(store.binding(SESSION));
  assert.deepStrictEqual(
    store.context(ISSUE).map((message) => message.line),
    ["Ada: for the record"],
  );
  // Moving again would overwrite the issue's conversation, so it refuses.
  store.insertBinding({
    chatThreadKey: SESSION,
    channelId: "ENG",
    projectId: "p",
    threadId: "thread-2",
    chatKey: "key-2",
    createdByUserId: "u",
  });
  assert.isFalse(store.moveConversation(SESSION, ISSUE));
  assert.strictEqual(store.binding(ISSUE)?.threadId, "thread-1");

  store.setMeta(`linear_session:${ISSUE}`, SESSION);
  assert.strictEqual(store.meta(`linear_session:${ISSUE}`), SESSION);
  assert.isUndefined(store.meta("missing"));
});

it("gives each person a direct-message machine of their own and keeps it", () => {
  const store = freshStore();
  const machines = [
    { environmentId: "env-a", projectId: "p-a" },
    { environmentId: "env-b", projectId: "p-b" },
  ];
  assert.deepStrictEqual(store.dmMachine("U1", machines), machines[0]);
  assert.deepStrictEqual(store.dmMachine("U2", machines), machines[1]);
  assert.deepStrictEqual(store.dmMachine("U1", machines), machines[0]);
  assert.strictEqual(store.dmMachine("U3", machines), undefined);
  // A machine added later goes to the next person without one.
  const more = [...machines, { environmentId: "env-c", projectId: "p-c" }];
  assert.deepStrictEqual(store.dmMachine("U3", more), more[2]);
  // A machine named for a person is theirs, replaces the one they held, and goes to nobody else.
  const named = [...more, { environmentId: "env-u1", projectId: "p-u1", userId: "U1" }];
  assert.deepStrictEqual(store.dmMachine("U1", named), {
    environmentId: "env-u1",
    projectId: "p-u1",
  });
  assert.strictEqual(store.dmMachine("U4", named)?.environmentId, "env-a");
  assert.strictEqual(store.dmMachine("U5", named), undefined);
});

it("follows a changed list of direct-message machines", () => {
  const store = freshStore();
  const a = { environmentId: "env-a", projectId: "p-a" };
  const b = { environmentId: "env-b", projectId: "p-b" };
  assert.deepStrictEqual(store.dmMachine("U1", [a, b]), a);
  assert.deepStrictEqual(store.dmMachine("U2", [a, b]), b);
  // U1's machine left the config: U1 no longer goes there, and has none until one is free.
  assert.isUndefined(store.dmMachine("U1", [b]));
  const c = { environmentId: "env-c", projectId: "p-c" };
  assert.deepStrictEqual(store.dmMachine("U1", [b, c]), c);
  // A machine someone holds is named for another person: it becomes theirs, and the first
  // holder moves on to a free one.
  const named = [{ ...b, userId: "U3" }, c, a];
  assert.deepStrictEqual(store.dmMachine("U3", named), b);
  assert.deepStrictEqual(store.dmMachine("U2", named), a);
  assert.deepStrictEqual(store.dmMachine("U1", named), c);
  // A named person whose entry is replaced moves with it.
  const replaced = [{ environmentId: "env-b2", projectId: "p-b2", userId: "U3" }, c, a];
  assert.strictEqual(store.dmMachine("U3", replaced)?.environmentId, "env-b2");
  // Without their entry they fall back to the shared route.
  assert.isUndefined(store.dmMachine("U3", [c, a]));
});

it("finds a bound Slack DM thread by its ts", () => {
  const store = freshStore();
  const bind = (chatThreadKey: string) =>
    store.insertBinding({
      chatThreadKey,
      channelId: chatThreadKey.split(":")[1]!,
      projectId: "p",
      threadId: `thread-${chatThreadKey}`,
      chatKey: `key-${chatThreadKey}`,
      createdByUserId: "U1",
    });
  bind("slack:D0DM000001:100.1");
  bind("slack:C0CHAN0001:200.1");
  assert.strictEqual(store.slackDmThread("100.1"), "slack:D0DM000001:100.1");
  assert.isUndefined(store.slackDmThread("200.1"), "a channel thread is not a DM");
  assert.isUndefined(store.slackDmThread("100.%"));
  // The same ts in two people's DMs names neither: the check after the post decides.
  bind("slack:D0DM000002:100.1");
  assert.isUndefined(store.slackDmThread("100.1"));
});

it("renames a built-in service's saved jobs and reviews to the peer's, once, keeping T3's retry key", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const old = "office-command:job-1";
  const event = { eventId: old, chatThreadKey: "slack:C:1", preparedBy: "office", text: "" };
  db.exec("DELETE FROM bridge_meta WHERE key = 'peer_names_v1'");
  const before = new BridgeStore(db, () => 42);
  before.enqueue({ eventId: old, chatThreadKey: "slack:C:1", event: JSON.stringify(event) });
  before.retryLater(old, 3, 99, "T3 is unavailable");
  before.setMeta(`launch_chat_key:${old}`, "key");
  before.setMeta(`launch_target:${old}`, '{"projectId":"p"}');
  before.setMeta("office_review:run-1", '{"commandId":"job-0","chatThreadKey":"slack:C:1"}');
  before.markHandled("office-command:job-0");
  before.markDelivered("office-command:job-0", "t");
  ensureSchema(db);
  ensureSchema(db);
  const store = new BridgeStore(db);
  const entry = store.inboxHead("slack:C:1")!;
  assert.deepInclude(entry, { eventId: "peer-command:job-1", attempts: 3, retryAt: 99 });
  assert.deepStrictEqual(JSON.parse(entry.event), {
    ...event,
    eventId: "peer-command:job-1",
    preparedBy: "peer",
  });
  assert.equal(store.meta("request_id:peer-command:job-1"), `chat-bridge:${old}`);
  assert.equal(store.meta("launch_chat_key:peer-command:job-1"), "key");
  assert.equal(store.meta("launch_target:peer-command:job-1"), '{"projectId":"p"}');
  assert.equal(store.meta("peer_review:run-1"), store.meta("office_review:run-1"));
  assert.isTrue(store.isHandled("peer-command:job-0"));
  assert.isTrue(store.isHandled("office-command:job-0"));
  assert.equal(store.deliveredTo("peer-command:job-0", "slack:C:1"), "t");
});

it("continues a private conversation's seed alone and the rest of its chat together", () => {
  const store = freshStore();
  for (const key of ["slack:D1:1", "slack:C1:1", "peer:chat"])
    store.insertSeed({
      chatThreadKey: key,
      channelId: key.split(":")[1]!,
      chatId: "chat",
      oldThreadId: "old",
      sync: true,
    });
  const seed = store.seed("slack:C1:1")!;
  store.consumeSeed(seed, {
    chatThreadKey: "slack:C1:1",
    channelId: "C1",
    projectId: "p",
    threadId: "t",
    chatKey: "key",
    createdByUserId: "u",
  });
  assert.sameMembers(store.recipients("slack:C1:1"), ["slack:C1:1", "peer:chat"]);
  assert.isUndefined(store.binding("slack:D1:1"));
  assert.isDefined(store.seed("slack:D1:1"));
});

it("records a send until its end is known, and forgets only confirmed ones", () => {
  let now = 1;
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db, () => now);
  assert.strictEqual(store.database, db);
  assert.isUndefined(store.beginSend("a", "slack:C:1"));
  assert.equal(store.beginSend("a", "slack:C:1"), "sending");
  assert.isUndefined(store.beginSend("a", "peer:1"), "each destination has its own");
  store.endSend("a", "slack:C:1", "held");
  store.endSend("a", "peer:1", "sent");
  now = 100;
  store.pruneSends(50);
  assert.deepStrictEqual(store.heldSends(), [{ eventId: "a", chatThreadKey: "slack:C:1", at: 1 }]);
  assert.isUndefined(store.beginSend("a", "peer:1"));
  store.forgetSend("a", "peer:1");
  assert.isUndefined(store.beginSend("a", "peer:1"));
});

it("requires the original peer for a pending legacy inbox or link before migration", () => {
  using db = new NodeSqlite.DatabaseSync(":memory:");
  checkLegacyPeer(db);
  ensureSchema(db);
  const store = new BridgeStore(db);
  store.enqueue({ eventId: "one", chatThreadKey: "slack:C:1", event: "{}" });
  checkLegacyPeer(db);
  store.enqueue({ eventId: "pending", chatThreadKey: "office:demo", event: "{}" });
  store.retryLater("pending", 2, 3000, "held");
  for (const name of [undefined, "other"])
    assert.throws(() => checkLegacyPeer(db, name), /peer.name.*office/);
  checkLegacyPeer(db, "office");
  assert.equal(store.inboxHead("office:demo")?.attempts, 2);
  store.finish("pending");
  checkLegacyPeer(db);
  store.setMeta("binding_links:office:demo", "{}");
  assert.throws(() => checkLegacyPeer(db), /peer.name/);
});
