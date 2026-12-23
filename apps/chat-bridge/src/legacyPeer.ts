/**
 * Databases from when one named service was built into the bridge: its saved jobs and reviews
 * under the peer's names. Runs once. Old rows other than the inbox's stay, so nothing is lost.
 */
import type * as NodeSqlite from "node:sqlite";

import { PEER_COMMAND_PREFIX, peerReviewKey, requestIdKey, t3RequestId } from "./peerNames.ts";

const DONE = "peer_names_v1";
const OLD_COMMAND_PREFIX = "office-command:";
const OLD_REVIEW_PREFIX = "office_review:";
/** What the bridge keeps by event id until a message is handed over. */
const HANDOFF_KEYS = ["launch_chat_key:", "launch_target:", "starts_over:", "steer_hold:"];

export function migratePeerNames(db: NodeSqlite.DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM bridge_meta WHERE key = ?").get(DONE)) return;
  const renamed = (eventId: string) =>
    `${PEER_COMMAND_PREFIX}${eventId.slice(OLD_COMMAND_PREFIX.length)}`;
  const meta = db.prepare("SELECT value FROM bridge_meta WHERE key = ?");
  const setMeta = db.prepare("INSERT OR IGNORE INTO bridge_meta (key, value) VALUES (?, ?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of db
      .prepare("SELECT key, value FROM bridge_meta WHERE substr(key, 1, ?) = ?")
      .all(OLD_REVIEW_PREFIX.length, OLD_REVIEW_PREFIX))
      setMeta.run(
        peerReviewKey(String(row.key).slice(OLD_REVIEW_PREFIX.length)),
        String(row.value),
      );
    for (const [table, columns] of [
      ["handled_message", "handled_at"],
      ["delivered_message", "thread_id, delivered_at"],
    ])
      db.prepare(
        `INSERT OR IGNORE INTO ${table} (event_id, ${columns})
          SELECT ? || substr(event_id, ?), ${columns} FROM ${table} WHERE substr(event_id, 1, ?) = ?`,
      ).run(
        PEER_COMMAND_PREFIX,
        OLD_COMMAND_PREFIX.length + 1,
        OLD_COMMAND_PREFIX.length,
        OLD_COMMAND_PREFIX,
      );
    for (const row of db
      .prepare("SELECT event_id, event FROM inbox WHERE substr(event_id, 1, ?) = ?")
      .all(OLD_COMMAND_PREFIX.length, OLD_COMMAND_PREFIX)) {
      const old = String(row.event_id);
      const eventId = renamed(old);
      const event = JSON.parse(String(row.event)) as Record<string, unknown>;
      db.prepare("UPDATE inbox SET event_id = ?, event = ? WHERE event_id = ?").run(
        eventId,
        JSON.stringify({ ...event, eventId, preparedBy: "peer" }),
        old,
      );
      // T3 may have taken the job under its old key; a retry must find that thread, not start one.
      setMeta.run(requestIdKey(eventId), t3RequestId(old));
      for (const prefix of HANDOFF_KEYS) {
        const saved = meta.get(`${prefix}${old}`);
        if (saved !== undefined) setMeta.run(`${prefix}${eventId}`, String(saved.value));
      }
    }
    setMeta.run(DONE, "1");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
