// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import {
  importMoved,
  isMovedSeed,
  moveBindings,
  movedHistoryNote,
  oldThreadsToSave,
  saveTail,
  tailText,
} from "./move.ts";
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
  bind("peer:chat9", "t-peer");
  bind("slack:C2:200.000200", "t-peer");
  bind("linear:issue1", "t-linear");
  return { db, store };
}

it("moves Slack and Peer conversations to seeds and leaves other platforms bound", () => {
  const { db, store } = seeded();
  assert.deepStrictEqual(moveBindings(db, true, undefined, "peer"), {
    conversations: 2,
    seeds: 3,
    withPeerChat: 1,
    skipped: 1,
  });
  assert.notStrictEqual(store.binding("slack:C1:100.000100"), undefined);

  moveBindings(db, false, undefined, "peer");
  assert.strictEqual(store.binding("slack:C1:100.000100"), undefined);
  assert.notStrictEqual(store.binding("linear:issue1"), undefined);
  const alone = store.seed("slack:C1:100.000100")!;
  assert.strictEqual(isMovedSeed(alone), true);
  assert.strictEqual(alone.oldThreadId, "t-slack");
  // A linked group shares one local history and cannot be split.
  assert.strictEqual(store.seed("slack:C2:200.000200")!.chatId, "moved:t-peer");
  assert.strictEqual(store.seeds("moved:t-peer").length, 2);

  assert.deepStrictEqual(oldThreadsToSave(db).toSorted(), ["t-peer", "t-slack"]);
  saveTail(db, "t-peer", "linked history");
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

it("imports another bridge's seeds, leaving conversations that already continue here", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-move-"));
  const oldFile = NodePath.join(dir, "old.db");
  const old = openDatabase(oldFile);
  ensureSchema(old);
  const oldStore = new BridgeStore(old);
  const bind = (store: BridgeStore, chatThreadKey: string, threadId: string) =>
    store.insertBinding({
      chatThreadKey,
      channelId: chatThreadKey.split(":")[1] ?? "",
      projectId: "p",
      threadId,
      chatKey: `key-${chatThreadKey}`,
      createdByUserId: "U1",
    });
  bind(oldStore, "slack:C1:100.000100", "old-a");
  bind(oldStore, "slack:C1:200.000200", "old-b");
  moveBindings(old, false);
  saveTail(old, "old-a", "Agent:\ndone");
  old.close();

  const live = openDatabase(":memory:");
  ensureSchema(live);
  const store = new BridgeStore(live);
  // This conversation already continued on the new server.
  bind(store, "slack:C1:200.000200", "new-b");

  assert.deepStrictEqual(importMoved(live, oldFile, false), { seeds: 1, histories: 1, kept: 1 });
  assert.strictEqual(store.seed("slack:C1:100.000100")?.oldThreadId, "old-a");
  assert.strictEqual(store.seed("slack:C1:200.000200"), undefined);
  assert.match(movedHistoryNote(live, store.seed("slack:C1:100.000100")!), /done/);
  NodeFS.rmSync(dir, { recursive: true });
});

it("moveBindings with an environment moves only that machine's conversations", () => {
  const { db, store } = seeded();
  db.prepare("INSERT INTO thread_environment (thread_id, environment_id) VALUES (?, ?)").run(
    "t-slack",
    "env-old",
  );
  const counts = moveBindings(db, false, "env-old");
  assert.strictEqual(counts.conversations, 1);
  assert.strictEqual(store.binding("slack:C1:100.000100"), undefined);
  assert.strictEqual(store.seed("slack:C1:100.000100")!.oldThreadId, "t-slack");
  // The Peer conversation is on another machine and keeps its thread.
  assert.notStrictEqual(store.binding("slack:C2:200.000200"), undefined);
});

it("does not detach a Slack root from an unavailable peer", () => {
  const { db, store } = seeded();
  assert.strictEqual(moveBindings(db, false).skipped, 2);
  assert.strictEqual(store.binding("slack:C2:200.000200")?.threadId, "t-peer");
  assert.strictEqual(store.binding("peer:chat9")?.threadId, "t-peer");
  db.close();
});
