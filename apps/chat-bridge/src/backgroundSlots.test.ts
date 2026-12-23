// @effect-diagnostics nodeBuiltinImport:off -- Tests for a plain Node app.
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import { BACKGROUND_LEASE_MS, BACKGROUND_LIMIT, BackgroundSlots } from "./backgroundSlots.ts";
import { BridgeStore, ensureSchema } from "./store.ts";

it("gives freed and lapsed slots to held messages oldest first, and counts running threads after a restart", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  let now = 0;
  const slots = new BackgroundSlots(store, () => now);
  const owed = (index: number) => ({
    runId: `run-${index}`,
    threadId: `thread-${index}`,
    chatThreadKey: `office:chat-${index}`,
  });
  for (let index = 0; index < BACKGROUND_LIMIT; index += 1) {
    assert.isTrue(slots.take(`event-${index}`, false));
    store.oweReply(owed(index));
    slots.handed(`event-${index}`, `thread-${index}`);
  }
  assert.isFalse(slots.take("first", false));
  assert.isFalse(slots.take("second", false));

  // One answer settles: the slot is the first's, even when the second or a newcomer looks sooner.
  store.claimReply(owed(0));
  store.deliveredReply("run-0", "office:chat-0");
  assert.isFalse(slots.take("second", false));
  assert.isFalse(slots.take("newcomer", false));
  assert.isTrue(slots.take("first", false));
  // A failed handoff gives its slot back.
  slots.handed("first", undefined);
  assert.isTrue(slots.take("second", false));

  // A restart forgets the handoff under way, not the threads still running.
  const restarted = new BackgroundSlots(store, () => now);
  assert.isTrue(restarted.take("after-1", false));
  assert.isFalse(restarted.take("after-2", false));
  // Runs that never end stop counting.
  now = BACKGROUND_LEASE_MS;
  assert.isTrue(restarted.take("after-2", false));
  db.close();
});
