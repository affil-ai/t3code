import { assert, it } from "vite-plus/test";

import { isMovedSeed, moveBindings, movedHistoryNote, oldThreadsToSave, saveTail, tailText } from "./move.ts";
import { BridgeStore, ensureSchema, openDatabase } from "./store.ts";

function seeded() {
  const db = openDatabase(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  const bind = (chatThreadKey: string, threadId: string) =>
    store.insertBinding({
      chatThreadKey,
      channelId: chatThreadKey.split(":")[1] ?? "",
      projectId: "p",
      threadId,
      chatKey: `key-${chatThreadKey}`,
      createdByUserId: "U1",
    });
  bind("slack:C1:100.000100", "t-slack");
  bind("office:chat9", "t-office");
  bind("slack:C2:200.000200", "t-office");
  bind("linear:issue1", "t-linear");
  return { db, store };
}

it("moves Slack and Office conversations to seeds and leaves other platforms bound", () => {
  const { db, store } = seeded();
  assert.deepStrictEqual(moveBindings(db, true), {
    conversations: 2,
    seeds: 3,
    withOfficeChat: 1,
    skipped: 1,
  });
  assert.notStrictEqual(store.binding("slack:C1:100.000100"), undefined);

  moveBindings(db, false);
  assert.strictEqual(store.binding("slack:C1:100.000100"), undefined);
  assert.notStrictEqual(store.binding("linear:issue1"), undefined);
  const alone = store.seed("slack:C1:100.000100")!;
  assert.strictEqual(isMovedSeed(alone), true);
  assert.strictEqual(alone.oldThreadId, "t-slack");
  // A Slack thread tied to an Office chat keeps that chat, so Office supplies its history.
  assert.strictEqual(store.seed("slack:C2:200.000200")!.chatId, "chat9");
  assert.strictEqual(store.seeds("chat9").length, 2);

  assert.deepStrictEqual(oldThreadsToSave(db), ["t-slack"]);
  saveTail(
    db,
    "t-slack",
    tailText([
      { type: "assistant_message", text: "Opened the pull request." },
      { type: "tool_call", text: "ignored" },
      { type: "user_message", text: "Fix the fee table." },
    ]),
  );
  assert.deepStrictEqual(oldThreadsToSave(db), []);
  const note = movedHistoryNote(db, alone);
  assert.match(note, /channel C1, thread_ts 100\.000100/);
  assert.ok(note.indexOf("Fix the fee table.") < note.indexOf("Opened the pull request."));
});
