// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * The Slack threads the peer has started. That one is about to be posted is on disk before Slack
 * is called, and a post whose answer was lost is never sent again: the start is given up as
 * unconfirmed. Slack's own traffic doesn't say which start a message came from, and its words
 * don't prove it, so no thread is ever taken from there.
 */
import type * as NodeSqlite from "node:sqlite";

import { provenUnsent } from "../delivery.ts";
import type { ChatPlatform } from "../platform.ts";
import { slackErrorCode } from "../slack/text.ts";

/** What Slack will answer again however often it is asked. */
const REFUSED_FOR_GOOD = new Set([
  "cannot_reply_to_message",
  "channel_not_found",
  "is_archived",
  "message_limit_exceeded",
  "msg_too_long",
  "no_text",
  "not_in_channel",
  "restricted_action",
  "restricted_action_non_threadable_channel",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
]);

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS peer_root (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    peer TEXT NOT NULL,
    -- The submission that posted it.
    id TEXT NOT NULL,
    chat_thread_key TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    -- Unused and empty; kept for databases that have it.
    words TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    -- The thread, once known.
    slack_key TEXT,
    UNIQUE (peer, id)
  );
  CREATE INDEX IF NOT EXISTS peer_root_chat ON peer_root (peer, chat_thread_key);
  CREATE UNIQUE INDEX IF NOT EXISTS peer_root_slack ON peer_root (peer, slack_key);
`;

export type RootOutcome =
  | { readonly type: "started"; readonly slackKey: string }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "unconfirmed" }
  /** Nothing to say yet: ask again. */
  | { readonly type: "waiting" };

interface Root {
  readonly id: string;
  readonly channelId: string;
  readonly slackKey: string | undefined;
}

const rootOf = (row: Record<string, unknown>): Root => ({
  id: String(row.id),
  channelId: String(row.channel_id),
  slackKey: typeof row.slack_key === "string" ? row.slack_key : undefined,
});

export class Roots {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly peer: string;
  private readonly now: () => number;
  /** Posts whose answer this process still waits for. */
  private readonly sending = new Set<string>();

  constructor(db: NodeSqlite.DatabaseSync, peer: string, now: () => number) {
    this.db = db;
    this.peer = peer;
    this.now = now;
    db.exec(SCHEMA);
  }

  private find(id: string): Root | undefined {
    const row = this.db
      .prepare("SELECT * FROM peer_root WHERE peer = ? AND id = ?")
      .get(this.peer, id);
    return row === undefined ? undefined : rootOf(row);
  }

  /** Slack was or is being asked to post it, so it may exist whatever is known of it. */
  attempted(id: string): boolean {
    return this.find(id) !== undefined;
  }

  /** The conversation this Slack thread was started for. */
  owner(slackKey: string): string | undefined {
    const row = this.db
      .prepare("SELECT chat_thread_key FROM peer_root WHERE peer = ? AND slack_key = ?")
      .get(this.peer, slackKey);
    return row === undefined ? undefined : String(row.chat_thread_key);
  }

  /** A conversation's start, by any submission: the one with a thread, else the newest. */
  private latest(chatThreadKey: string): Root | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM peer_root WHERE peer = ? AND chat_thread_key = ?
          ORDER BY slack_key IS NULL, seq DESC LIMIT 1`,
      )
      .get(this.peer, chatThreadKey);
    return row === undefined ? undefined : rootOf(row);
  }

  private save(id: string, slackKey: string): void {
    this.db
      .prepare(
        "UPDATE OR IGNORE peer_root SET slack_key = ? WHERE peer = ? AND id = ? AND slack_key IS NULL",
      )
      .run(slackKey, this.peer, id);
  }

  /** Takes in a thread started before roots were kept here. */
  adopt(id: string, chatThreadKey: string, channelId: string, slackKey: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO peer_root (peer, id, chat_thread_key, channel_id, words, sent_at, slack_key)
          VALUES (?, ?, ?, ?, '', ?, ?)`,
      )
      .run(this.peer, id, chatThreadKey, channelId, this.now(), slackKey);
  }

  /** What became of a start that was tried, or of the conversation's earlier one. */
  known(
    id: string,
    chatThreadKey: string,
    channelId: string,
    repost: boolean,
  ): RootOutcome | undefined {
    const root = this.find(id) ?? this.latest(chatThreadKey);
    if (root === undefined) return undefined;
    if (root.slackKey !== undefined)
      return root.channelId === channelId
        ? { type: "started", slackKey: root.slackKey }
        : { type: "refused", reason: "the chat already has a thread in another Slack channel" };
    if (this.sending.has(root.id)) return { type: "waiting" };
    // A person who knows may ask for another; only under an id of its own.
    return repost && root.id !== id ? undefined : { type: "unconfirmed" };
  }

  /**
   * Posts the thread's first message, once. Throws when Slack certainly didn't take it and may on
   * another try.
   */
  async post(
    slack: ChatPlatform,
    root: {
      readonly id: string;
      readonly chatThreadKey: string;
      readonly channelId: string;
      readonly text: string;
    },
  ): Promise<RootOutcome> {
    const { id, chatThreadKey, channelId, text } = root;
    const start = slack.startConversation;
    if (start === undefined) return { type: "refused", reason: "Slack isn't connected" };
    this.db
      .prepare(
        `INSERT INTO peer_root (peer, id, chat_thread_key, channel_id, words, sent_at)
          VALUES (?, ?, ?, ?, '', ?)`,
      )
      .run(this.peer, id, chatThreadKey, channelId, this.now());
    this.sending.add(id);
    try {
      this.save(id, await start(channelId, text));
    } catch (error) {
      // It is one Slack call whatever the text, so its length is no reason to doubt a refusal.
      if (this.find(id)?.slackKey === undefined && provenUnsent(slack, { text: "" }, error)) {
        this.db.prepare("DELETE FROM peer_root WHERE peer = ? AND id = ?").run(this.peer, id);
        const code = slackErrorCode(error);
        if (code !== undefined && REFUSED_FOR_GOOD.has(code))
          return { type: "refused", reason: `Slack refused the new thread (${code})` };
        throw error;
      }
    } finally {
      this.sending.delete(id);
    }
    const slackKey = this.find(id)?.slackKey;
    return slackKey === undefined ? { type: "unconfirmed" } : { type: "started", slackKey };
  }
}
