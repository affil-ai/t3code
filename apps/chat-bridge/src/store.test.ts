import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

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
    INSERT INTO binding VALUES ('office:chat', 'chat', 'p', 't', 'key', 'member', 42);
    CREATE TABLE owed_reply (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
      chat_thread_key TEXT NOT NULL, posted_at INTEGER);
    INSERT INTO owed_reply VALUES ('r', 't', 'office:chat', NULL);
    CREATE TABLE question (request_id TEXT PRIMARY KEY, chat_thread_key TEXT NOT NULL,
      thread_id TEXT NOT NULL, asked TEXT NOT NULL, message_id TEXT NOT NULL DEFAULT '',
      closed INTEGER NOT NULL DEFAULT 0);
    INSERT INTO question VALUES ('q', 'office:chat', 't',
      '{"requestId":"q","questions":[],"answers":{},"submitted":[]}', '', 0);
  `);
  ensureSchema(db);
  ensureSchema(db);
  const store = new BridgeStore(db);
  const original = store.binding("office:chat")!;
  assert.equal(original.chatKey, "key");
  assert.isFalse(store.synced("t"));
  assert.deepEqual(store.recipients("office:chat"), ["office:chat"]);
  store.insertBinding({
    ...original,
    chatThreadKey: "slack:C:1",
    channelId: "C",
    chatKey: "other-key",
  });
  assert.lengthOf(store.bindingsForThread("t"), 2);
  store.setSync("t", true);
  assert.deepEqual(store.recipients("office:chat"), ["office:chat", "slack:C:1"]);
  store.usedConversation("slack:C:1");
  assert.equal(store.bindingByThreadId("t")?.chatThreadKey, "slack:C:1");
  const office = { runId: "r", threadId: "t", chatThreadKey: "office:chat" };
  const slack = { ...office, chatThreadKey: "slack:C:1" };
  store.oweReply(slack);
  assert.isTrue(store.claimReply(office));
  assert.deepEqual(store.pendingReplies(), [slack]);
  assert.isFalse(store.claimReply(office));
  assert.isTrue(store.claimReply(slack));
  store.releaseReply("r", "slack:C:1");
  assert.deepEqual(store.pendingReplies(), [slack]);
  const question = store.question("q", "office:chat")!;
  assert.isTrue(store.addQuestion({ ...question, chatThreadKey: "slack:C:1" }));
  store.updateQuestion({ ...question, closed: true });
  assert.lengthOf(store.openQuestions("office:chat"), 0);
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
