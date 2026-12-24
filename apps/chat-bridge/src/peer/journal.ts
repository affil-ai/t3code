// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * The peer's two durable queues, in the bridge's own database: submissions the bridge accepted and
 * hasn't settled, and deliveries the peer hasn't acknowledged. Settled and acknowledged rows stay
 * for a while without their text, so a repeat is recognized.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import {
  MAX_TURN_FILE_BYTES,
  type PeerDelivery,
  type PeerSubmission,
  type SubmitStatus,
  type UploadStatus,
} from "./protocol.ts";

type Handoff = Extract<PeerDelivery, { kind: "handoff" }>;
export type Settlement = Omit<Handoff, "kind" | "id">;

/** An accepted submission without its text, which `Journal.body` reads. */
export interface Submission {
  readonly id: string;
  readonly kind: PeerSubmission["kind"];
  /** The core's event id for it. */
  readonly eventId: string;
  /** The conversation it is for: the peer's own, or a job's Slack thread. */
  readonly chatThreadKey: string;
  readonly receivedAt: number;
  readonly expiresAt: number;
  /** It was handed to the core once, which may have reached T3 whatever came back. */
  readonly attempted: boolean;
  /** A later stop in its conversation called it off before it reached a run. */
  readonly canceled: boolean;
  readonly settled: boolean;
}

/** A private job's run whose first line the peer is still owed. */
export interface Verdict {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly since: number;
}

export interface JournalLimits {
  /** Submissions waiting to be handed over. */
  readonly submissions: number;
  /** Bytes of files those submissions hold, and of files sent ahead for the next ones. */
  readonly fileBytes: number;
  /** Deliveries waiting for the peer. */
  readonly deliveries: number;
  readonly deliveryBytes: number;
}

export const LIMITS: JournalLimits = {
  submissions: 500,
  fileBytes: 256 * 1024 * 1024,
  deliveries: 5000,
  deliveryBytes: 256 * 1024 * 1024,
};

/** How long a settled submission or an acknowledged delivery is remembered. */
const KEEP_MS = 30 * 86_400_000;
/** A file sent ahead that no turn named by then is forgotten. */
const UPLOAD_KEEP_MS = 24 * 3_600_000;
/** Refused deliveries kept whole for a person to look into, the newest ones. */
const REFUSED_KEPT = 1000;
/** Live progress is worth nothing later, so a refused one is forgotten at once. */
const PROGRESS = ["step", "plan"];
const POLL_ROWS = 100;
const POLL_BYTES = 16 * 1024 * 1024;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS peer_submission (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    peer TEXT NOT NULL,
    id TEXT NOT NULL,
    digest TEXT NOT NULL,
    kind TEXT NOT NULL,
    event_id TEXT NOT NULL,
    chat_thread_key TEXT NOT NULL,
    -- Cleared once settled.
    body TEXT,
    received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    canceled INTEGER NOT NULL DEFAULT 0,
    attempted_at INTEGER,
    -- How it ended: ids and a fixed reason, never its text.
    settlement TEXT,
    settled_at INTEGER,
    verdict_thread_id TEXT,
    verdict_run_id TEXT,
    verdict_at INTEGER,
    verdict_done INTEGER NOT NULL DEFAULT 0,
    UNIQUE (peer, id),
    UNIQUE (peer, event_id)
  );
  CREATE INDEX IF NOT EXISTS peer_submission_open ON peer_submission (peer, seq) WHERE settled_at IS NULL;
  CREATE TABLE IF NOT EXISTS peer_file (
    peer TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (peer, submission_id, position)
  );
  -- Files sent ahead of the turn that names them by digest.
  CREATE TABLE IF NOT EXISTS peer_upload (
    peer TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (peer, sha256)
  );
  CREATE TABLE IF NOT EXISTS peer_delivery (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    peer TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    -- What it tells the peer, so the same thing is never queued twice.
    identity TEXT,
    -- A newer delivery with the same topic replaces one still waiting.
    topic TEXT,
    body TEXT,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    acked_at INTEGER,
    -- The peer can't ever take it: set aside, not delivered, so it holds up nothing behind it.
    refused_at INTEGER,
    refusal TEXT,
    UNIQUE (peer, identity)
  );
  CREATE INDEX IF NOT EXISTS peer_delivery_waiting ON peer_delivery (peer, seq)
    WHERE acked_at IS NULL AND refused_at IS NULL;
  CREATE INDEX IF NOT EXISTS peer_delivery_topic ON peer_delivery (peer, topic)
    WHERE acked_at IS NULL AND refused_at IS NULL;
`;

/** The same submission has the same digest however its keys are ordered. */
function digestOf(submission: PeerSubmission): string {
  const sorted = (_key: string, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value;
  return NodeCrypto.createHash("sha256").update(JSON.stringify(submission, sorted)).digest("hex");
}

const COLUMNS =
  "id, kind, event_id, chat_thread_key, received_at, expires_at, canceled, attempted_at, settled_at";

const submissionOf = (row: Record<string, unknown>): Submission => ({
  id: String(row.id),
  kind: String(row.kind) as Submission["kind"],
  eventId: String(row.event_id),
  chatThreadKey: String(row.chat_thread_key),
  receivedAt: Number(row.received_at),
  expiresAt: Number(row.expires_at),
  attempted: row.attempted_at !== null,
  canceled: row.canceled === 1,
  settled: row.settled_at !== null,
});

export class Journal {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly peer: string;
  private readonly now: () => number;
  private readonly limits: JournalLimits;

  constructor(
    db: NodeSqlite.DatabaseSync,
    peer: string,
    now: () => number,
    limits: JournalLimits = LIMITS,
  ) {
    this.db = db;
    this.peer = peer;
    this.now = now;
    this.limits = limits;
    db.exec(SCHEMA);
  }

  /** Runs `run` in one transaction, or inside the one already open. */
  private transaction<T>(run: () => T): T {
    if (this.db.isTransaction) return run();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Saves a submission; it is on disk when this returns `accepted`. A repeat of one already here
   * is accepted again, whatever became of it, and one that differs is a conflict. Either way a
   * peer that asks after its handoff was acknowledged has lost it, so it is told again.
   */
  accept(
    submission: PeerSubmission,
    target: { readonly eventId: string; readonly chatThreadKey: string },
  ): SubmitStatus {
    const digest = digestOf(submission);
    return this.transaction(() => {
      const known = this.db
        .prepare(
          "SELECT id, digest FROM peer_submission WHERE peer = ? AND (id = ? OR event_id = ?)",
        )
        .get(this.peer, submission.id, target.eventId);
      if (known !== undefined) {
        if (known.id === submission.id) this.tellAgain(submission.id);
        return known.id === submission.id && known.digest === digest ? "accepted" : "conflict";
      }
      if (submission.expiresAt <= this.now()) return "expired";
      if (this.full(submission.kind === "stop")) return "busy";
      const files = submission.kind === "turn" ? (submission.files ?? []) : [];
      const data: Array<Uint8Array> = [];
      for (const file of files) {
        const bytes =
          file.base64 === undefined ? this.upload(file.sha256) : Buffer.from(file.base64, "base64");
        if (bytes === undefined) return "missingFiles";
        data.push(bytes);
      }
      const total = data.reduce((sum, each) => sum + each.byteLength, 0);
      if (files.some((file) => file.sha256 !== undefined) && total > MAX_TURN_FILE_BYTES)
        return "denied";
      const body =
        submission.kind === "turn" && submission.files !== undefined
          ? {
              ...submission,
              files: files.map(({ name, mimeType }) => ({ name, mimeType, base64: "" })),
            }
          : submission;
      this.db
        .prepare(
          `INSERT INTO peer_submission
            (peer, id, digest, kind, event_id, chat_thread_key, body, received_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.peer,
          submission.id,
          digest,
          submission.kind,
          target.eventId,
          target.chatThreadKey,
          JSON.stringify(body),
          this.now(),
          submission.expiresAt,
        );
      const save = this.db.prepare(
        "INSERT INTO peer_file (peer, submission_id, position, data) VALUES (?, ?, ?, ?)",
      );
      for (const [position, bytes] of data.entries())
        save.run(this.peer, submission.id, position, bytes);
      const used = this.db.prepare("DELETE FROM peer_upload WHERE peer = ? AND sha256 = ?");
      for (const file of files) if (file.sha256 !== undefined) used.run(this.peer, file.sha256);
      return "accepted";
    });
  }

  private upload(sha256: string): Uint8Array | undefined {
    const data = this.db
      .prepare("SELECT data FROM peer_upload WHERE peer = ? AND sha256 = ?")
      .get(this.peer, sha256)?.data;
    return data instanceof Uint8Array ? data : undefined;
  }

  /** Saves a file ahead of the turn that will name it by its digest. Sending it again is fine. */
  stage(data: Uint8Array): UploadStatus {
    const sha256 = NodeCrypto.createHash("sha256").update(data).digest("hex");
    return this.transaction(() => {
      if (
        this.upload(sha256) === undefined &&
        this.fileBytes() + data.byteLength > this.limits.fileBytes
      )
        return "busy";
      this.db
        .prepare(
          `INSERT INTO peer_upload (peer, sha256, data, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (peer, sha256) DO UPDATE SET created_at = excluded.created_at`,
        )
        .run(this.peer, sha256, data, this.now());
      return "stored";
    });
  }

  private fileBytes(): number {
    return Number(
      this.db
        .prepare(
          `SELECT (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM peer_file WHERE peer = ?)
            + (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM peer_upload WHERE peer = ?) AS bytes`,
        )
        .get(this.peer, this.peer)?.bytes,
    );
  }

  /** A stop still gets in when other work no longer does, up to twice the limit. */
  private full(stop: boolean): boolean {
    const open = Number(
      this.db
        .prepare(
          "SELECT COUNT(*) AS open FROM peer_submission WHERE peer = ? AND settled_at IS NULL",
        )
        .get(this.peer)?.open,
    );
    if (stop) return open >= 2 * this.limits.submissions;
    const held = Number(
      this.db
        .prepare("SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM peer_file WHERE peer = ?")
        .get(this.peer)?.bytes,
    );
    // Not the files sent ahead: the turn that would take them must still get in.
    return open >= this.limits.submissions || held >= this.limits.fileBytes || this.backlog().full;
  }

  /** Accepted submissions not settled yet, oldest first. */
  open(): ReadonlyArray<Submission> {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM peer_submission WHERE peer = ? AND settled_at IS NULL ORDER BY seq`,
      )
      .all(this.peer)
      .map(submissionOf);
  }

  submission(id: string): Submission | undefined {
    const row = this.db
      .prepare(`SELECT ${COLUMNS} FROM peer_submission WHERE peer = ? AND id = ?`)
      .get(this.peer, id);
    return row === undefined ? undefined : submissionOf(row);
  }

  byEvent(eventId: string): Submission | undefined {
    const row = this.db
      .prepare(`SELECT ${COLUMNS} FROM peer_submission WHERE peer = ? AND event_id = ?`)
      .get(this.peer, eventId);
    return row === undefined ? undefined : submissionOf(row);
  }

  /** What was submitted, its files' data left out (`file` reads them); undefined once settled. */
  body(id: string): PeerSubmission | undefined {
    const body = this.db
      .prepare("SELECT body FROM peer_submission WHERE peer = ? AND id = ?")
      .get(this.peer, id)?.body;
    return typeof body === "string" ? (JSON.parse(body) as PeerSubmission) : undefined;
  }

  file(id: string, position: number): Uint8Array | undefined {
    const data = this.db
      .prepare("SELECT data FROM peer_file WHERE peer = ? AND submission_id = ? AND position = ?")
      .get(this.peer, id, position)?.data;
    return data instanceof Uint8Array ? data : undefined;
  }

  /** Saves that the core is about to hand it to T3, before it does. */
  attempt(id: string): void {
    this.db
      .prepare(
        "UPDATE peer_submission SET attempted_at = ? WHERE peer = ? AND id = ? AND attempted_at IS NULL",
      )
      .run(this.now(), this.peer, id);
  }

  /** Calls off the conversation's turns and new Slack threads accepted before `stopId` that are still open. */
  cancelTurnsBefore(stopId: string, chatThreadKey: string): void {
    this.db
      .prepare(
        `UPDATE peer_submission SET canceled = 1
          WHERE peer = ? AND kind IN ('turn', 'root') AND chat_thread_key = ? AND settled_at IS NULL
          AND seq < (SELECT seq FROM peer_submission WHERE peer = ? AND id = ?)`,
      )
      .run(this.peer, chatThreadKey, this.peer, stopId);
  }

  /** Ends a submission and tells the peer how, in one step. False when it had ended already. */
  settle(id: string, handoff: Settlement) {
    return this.transaction(() => {
      const settled = this.db
        .prepare(
          `UPDATE peer_submission SET settled_at = ?, body = NULL, settlement = ?
            WHERE peer = ? AND id = ? AND settled_at IS NULL`,
        )
        .run(this.now(), JSON.stringify(handoff), this.peer, id);
      if (Number(settled.changes) === 0) return false;
      this.db
        .prepare("DELETE FROM peer_file WHERE peer = ? AND submission_id = ?")
        .run(this.peer, id);
      this.deliver({ kind: "handoff", id, ...handoff }, { identity: `handoff:${id}` });
      return true;
    });
  }

  /** A submission that ended as expired, which the same work may renew. */
  expired(id: string): Submission | undefined {
    const row = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM peer_submission WHERE peer = ? AND id = ?
          AND json_extract(settlement, '$.code') = 'expired'`,
      )
      .get(this.peer, id);
    return row === undefined ? undefined : submissionOf(row);
  }

  /** Queues a settled submission's handoff again, unless it still waits to be read. */
  private tellAgain(id: string): void {
    const settlement = this.db
      .prepare("SELECT settlement FROM peer_submission WHERE peer = ? AND id = ?")
      .get(this.peer, id)?.settlement;
    if (typeof settlement !== "string") return;
    const identity = `handoff:${id}`;
    this.db
      .prepare(
        `DELETE FROM peer_delivery WHERE peer = ? AND identity = ?
          AND (acked_at IS NOT NULL OR refused_at IS NOT NULL)`,
      )
      .run(this.peer, identity);
    this.deliver({ kind: "handoff", id, ...(JSON.parse(settlement) as Settlement) }, { identity });
  }

  /** Saves the run whose first line a private job's result is, once. */
  oweVerdict(id: string, threadId: string, runId: string): boolean {
    const saved = this.db
      .prepare(
        `UPDATE peer_submission SET verdict_thread_id = ?, verdict_run_id = ?, verdict_at = ?
          WHERE peer = ? AND id = ? AND verdict_run_id IS NULL`,
      )
      .run(threadId, runId, this.now(), this.peer, id);
    return Number(saved.changes) > 0;
  }

  owedVerdicts(): ReadonlyArray<Verdict> {
    return this.db
      .prepare(
        `SELECT id, verdict_thread_id, verdict_run_id, verdict_at FROM peer_submission
          WHERE peer = ? AND verdict_run_id IS NOT NULL AND verdict_done = 0 ORDER BY verdict_at`,
      )
      .all(this.peer)
      .map((row) => ({
        id: String(row.id),
        threadId: String(row.verdict_thread_id),
        runId: String(row.verdict_run_id),
        since: Number(row.verdict_at),
      }));
  }

  /** Ends a verdict: with its result to deliver, or given up. */
  finishVerdict(id: string, result?: Extract<PeerDelivery, { kind: "result" }>): void {
    this.transaction(() => {
      this.db
        .prepare("UPDATE peer_submission SET verdict_done = 1 WHERE peer = ? AND id = ?")
        .run(this.peer, id);
      if (result !== undefined) this.deliver(result, { identity: `result:${id}` });
    });
  }

  /**
   * Queues a delivery. With an `identity`, one the peer was already sent is not queued again;
   * with a `topic`, it takes the place of an older one still waiting.
   */
  deliver(
    delivery: PeerDelivery,
    options: { readonly identity?: string; readonly topic?: string } = {},
  ): void {
    const body = JSON.stringify(delivery);
    this.transaction(() => {
      if (options.topic !== undefined)
        this.db
          .prepare(
            `DELETE FROM peer_delivery WHERE peer = ? AND topic = ?
              AND acked_at IS NULL AND refused_at IS NULL`,
          )
          .run(this.peer, options.topic);
      this.db
        .prepare(
          `INSERT INTO peer_delivery (peer, id, identity, topic, body, bytes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (peer, identity) DO NOTHING`,
        )
        .run(
          this.peer,
          NodeCrypto.randomUUID(),
          options.identity ?? null,
          options.topic ?? null,
          body,
          Buffer.byteLength(body),
          this.now(),
        );
    });
  }

  backlog(): { readonly waiting: number; readonly full: boolean } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS waiting, COALESCE(SUM(bytes), 0) AS bytes FROM peer_delivery
          WHERE peer = ? AND acked_at IS NULL AND refused_at IS NULL`,
      )
      .get(this.peer);
    const waiting = Number(row?.waiting);
    return {
      waiting,
      full: waiting >= this.limits.deliveries || Number(row?.bytes) >= this.limits.deliveryBytes,
    };
  }

  /**
   * The oldest deliveries still waiting: at least one when there is any, however large. `skip`
   * leaves out ones the peer has and can't take yet, so they never hide those behind them.
   */
  poll(
    skip: ReadonlyArray<string> = [],
  ): ReadonlyArray<{ readonly id: string; readonly body: PeerDelivery }> {
    const rows = this.db
      .prepare(
        `SELECT seq, bytes FROM peer_delivery
          WHERE peer = ? AND acked_at IS NULL AND refused_at IS NULL
          AND id NOT IN (SELECT value FROM json_each(?))
          ORDER BY CASE WHEN identity LIKE 'signed:%' THEN 0 ELSE 1 END, seq LIMIT ${POLL_ROWS}`,
      )
      .all(this.peer, JSON.stringify(skip));
    const read = this.db.prepare("SELECT id, body FROM peer_delivery WHERE seq = ?");
    const deliveries: Array<{ id: string; body: PeerDelivery }> = [];
    let bytes = 0;
    for (const row of rows) {
      bytes += Number(row.bytes);
      if (deliveries.length > 0 && bytes > POLL_BYTES) break;
      const full = read.get(Number(row.seq))!;
      deliveries.push({
        id: String(full.id),
        body: JSON.parse(String(full.body)) as PeerDelivery,
      });
    }
    return deliveries;
  }

  /** Forgets a delivery's text. An id not waiting, such as one replaced since, is fine. */
  ack(id: string): void {
    this.db
      .prepare(
        "UPDATE peer_delivery SET acked_at = ?, body = NULL WHERE peer = ? AND id = ? AND acked_at IS NULL",
      )
      .run(this.now(), this.peer, id);
  }

  /** Sets a delivery aside whole, as one the peer will never take. It is not acknowledged. */
  refuse(id: string, code: string): boolean {
    return this.transaction(() => {
      const refused = this.db
        .prepare(
          `UPDATE peer_delivery SET refused_at = ?, refusal = ?
            WHERE peer = ? AND id = ? AND acked_at IS NULL AND refused_at IS NULL`,
        )
        .run(this.now(), code, this.peer, id);
      if (Number(refused.changes) === 0) return false;
      this.db
        .prepare(
          `DELETE FROM peer_delivery WHERE peer = ? AND refused_at IS NOT NULL AND acked_at IS NULL
            AND ((id = ? AND json_extract(body, '$.kind') IN (SELECT value FROM json_each(?)))
              OR seq NOT IN (SELECT seq FROM peer_delivery WHERE peer = ?
                AND refused_at IS NOT NULL AND acked_at IS NULL ORDER BY refused_at DESC, seq DESC
                LIMIT ${REFUSED_KEPT}))`,
        )
        .run(this.peer, id, JSON.stringify(PROGRESS), this.peer);
      return true;
    });
  }

  /** Lets a refused delivery be read again, in its old place. False when it isn't here. */
  release(id: string): boolean {
    const released = this.db
      .prepare(
        `UPDATE peer_delivery SET refused_at = NULL, refusal = NULL
          WHERE peer = ? AND id = ? AND refused_at IS NOT NULL AND acked_at IS NULL`,
      )
      .run(this.peer, id);
    return Number(released.changes) > 0;
  }

  /**
   * Saves each Slack copy not acknowledged yet, waiting or refused, as `allowed` returns it, and
   * forgets those it returns nothing for; says how many it forgot.
   */
  recheck(allowed: (delivery: PeerDelivery) => PeerDelivery | undefined): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, body FROM peer_delivery WHERE peer = ? AND acked_at IS NULL
            AND json_extract(body, '$.kind') IN ('binding', 'published', 'event', 'interaction')`,
        )
        .all(this.peer);
      const save = this.db.prepare(
        "UPDATE peer_delivery SET body = ?, bytes = ? WHERE peer = ? AND id = ?",
      );
      let forgotten = 0;
      for (const row of rows) {
        const before = String(row.body);
        const delivery = allowed(JSON.parse(before) as PeerDelivery);
        if (delivery === undefined) {
          this.ack(String(row.id));
          forgotten += 1;
          continue;
        }
        const body = JSON.stringify(delivery);
        if (body !== before) save.run(body, Buffer.byteLength(body), this.peer, String(row.id));
      }
      return forgotten;
    });
  }

  /** Forgets what ended long ago. A submission is kept past its deadline, so it can't run again. */
  prune(): void {
    const before = this.now() - KEEP_MS;
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM peer_delivery WHERE peer = ? AND (acked_at < ? OR refused_at < ?)")
        .run(this.peer, before, before);
      this.db
        .prepare("DELETE FROM peer_upload WHERE peer = ? AND created_at < ?")
        .run(this.peer, this.now() - UPLOAD_KEEP_MS);
      this.db
        .prepare(
          `DELETE FROM peer_submission WHERE peer = ? AND settled_at < ? AND expires_at < ?
            AND (verdict_run_id IS NULL OR verdict_done = 1)`,
        )
        .run(this.peer, before, this.now());
    });
  }
}
