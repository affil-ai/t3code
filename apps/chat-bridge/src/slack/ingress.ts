// @effect-diagnostics globalTimers:off -- A plain Node app; it does not use Effect.
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Slack's events and clicks, over Socket Mode or signed HTTP (`http.ts`). Each envelope is
 * checked against the bot's own installation and committed to SQLite before it is acknowledged,
 * then handled, so neither a crash nor a slow T3 loses one, and a redelivered one never runs twice.
 */
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import { LogLevel, SocketModeClient } from "@slack/socket-mode";

/** The installation the bot token belongs to; nothing from another one is handled. */
export interface SlackInstallation {
  readonly teamId: string;
  readonly appId: string;
}

/** A request exactly as Slack signed it, so another process can check the signature itself. */
export interface SlackSignedProof {
  readonly body: string;
  /** `X-Slack-Request-Timestamp`. */
  readonly timestamp: string;
  /** `X-Slack-Signature`. */
  readonly signature: string;
}

/** One message from Slack, before it is checked against the installation or saved. */
export interface SlackEnvelope {
  readonly envelopeId: string;
  /** `events_api`, `interactive`, `slash_commands`, or something newer. */
  readonly type: string;
  readonly body: unknown;
  /** Set only over HTTP, once the signature was verified. */
  readonly proof?: SlackSignedProof | undefined;
  /** Called before `onEnvelope` returns, or not at all when Slack must send it again. */
  readonly ack: () => Promise<void>;
}

/** An open connection to Slack, and the app its token turned out to belong to. */
export interface SlackSocket {
  readonly appId: string | undefined;
  readonly close: () => Promise<void>;
}

export type OpenSlackSocket = (
  onEnvelope: (envelope: SlackEnvelope) => void,
) => Promise<SlackSocket>;

/** What the Chat SDK passes a webhook: background work goes to `waitUntil`. */
export type SlackWebhookHandler = (
  request: Request,
  options: {
    readonly waitUntil: (task: Promise<unknown>) => void;
    readonly propagateHandlerErrors: boolean;
  },
) => Promise<Response>;

export type SlackObservationKind = "event" | "interaction";

export interface SlackIngressLog {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
}

/** The saved envelope whose handling is running, as the Chat SDK's work for it sees it. */
export interface SlackEnvelopeContext {
  /** An earlier try started, in this process or before a restart. */
  readonly redispatch: boolean;
  /** When Slack says the event happened, in epoch ms, when it says. */
  readonly eventTimeMs: number | undefined;
}

const envelopeContext = new NodeAsyncHooks.AsyncLocalStorage<SlackEnvelopeContext>();

/** The Slack envelope the current work belongs to; undefined for other platforms' work. */
export const currentSlackEnvelope = (): SlackEnvelopeContext | undefined =>
  envelopeContext.getStore();

/** True for the Chat SDK's per-message dedupe key, bare or wrapped in a concurrency scope. */
export const isChatSdkDedupeKey = (key: string): boolean =>
  key.startsWith("dedupe:") || (key.startsWith("concurrency:") && key.includes('"dedupe:'));

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (value: unknown): string | undefined => {
  const id = isRecord(value) ? value.id : value;
  return typeof id === "string" && id !== "" ? id : undefined;
};

/** The event's own time, so a replayed stop can't stop a run asked for after it. */
function eventTimeMs(kind: SlackObservationKind, payload: Json): number | undefined {
  if (kind !== "event") return undefined;
  const eventTs = Number(isRecord(payload.event) ? payload.event.event_ts : undefined);
  if (Number.isFinite(eventTs) && eventTs > 0) return Math.round(eventTs * 1000);
  const eventTime = Number(payload.event_time);
  return Number.isFinite(eventTime) && eventTime > 0 ? eventTime * 1000 : undefined;
}

/**
 * Whether Slack sent this for our installation. In a Slack Connect channel `team_id` can be the
 * other company's, so `authorizations`, which names the installations it was sent for, decides.
 */
function isOurs(
  kind: SlackObservationKind,
  payload: Json,
  own: SlackInstallation,
  verifiedApp: boolean,
): boolean {
  // Shortcuts can omit api_app_id. Require an authenticated app identity from
  // either the HTTP signature or the Socket Mode hello, plus the team below.
  const unnamed =
    verifiedApp &&
    kind === "interaction" &&
    payload.api_app_id === undefined &&
    (payload.type === "message_action" || payload.type === "shortcut");
  if (!unnamed && payload.api_app_id !== own.appId) return false;
  if (kind === "interaction") return idOf(payload.team) === own.teamId;
  const authorized = Array.isArray(payload.authorizations)
    ? payload.authorizations.filter(isRecord)
    : [];
  return authorized.length > 0
    ? authorized.some((each) => each.team_id === own.teamId)
    : payload.team_id === own.teamId;
}

/** Keep answers to old Slack messages out of the peer feed, even after upgrading. */
export const ANSWER_ACTION_ID = "t3_answer";
const isOwnAnswer = (payload: Json): boolean =>
  Array.isArray(payload.actions) &&
  payload.actions
    .filter(isRecord)
    .some((action) => String(action.action_id).startsWith(ANSWER_ACTION_ID));

/**
 * What an observer may see of an envelope, or undefined for nothing: never a direct message,
 * and never an answer to the bridge's own question. A click in a direct message is shown
 * without the message it was on.
 */
export function observable(kind: SlackObservationKind, payload: Json): Json | undefined {
  if (kind === "event") {
    const event = isRecord(payload.event) ? payload.event : {};
    const item = isRecord(event.item) ? event.item : {};
    const channel = idOf(event.channel) ?? idOf(event.channel_id) ?? idOf(item.channel);
    const direct = event.channel_type === "im" || event.channel_type === "mpim";
    return channel === undefined || channel.startsWith("D") || direct ? undefined : payload;
  }
  if (isOwnAnswer(payload)) return undefined;
  const container = isRecord(payload.container) ? payload.container : {};
  const channel = idOf(payload.channel) ?? idOf(container.channel_id);
  if (!channel?.startsWith("D") || !isRecord(payload.message)) return payload;
  const { ts, thread_ts } = payload.message;
  return { ...payload, message: { ts, ...(thread_ts === undefined ? {} : { thread_ts }) } };
}

const REPLAY_HEADER = "x-chat-bridge-replay";

/**
 * How saved envelopes reach the adapter's webhook handler. The verifier accepts only requests
 * made here, by a secret that never leaves the process, so the handler stays safe even if
 * something were to serve it over HTTP.
 */
export function slackReplay() {
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  return {
    verifier: (request: Request, body: string): string | false =>
      request.headers.get(REPLAY_HEADER) === secret ? body : false,
    request: (kind: SlackObservationKind, body: string): Request =>
      new Request("http://127.0.0.1/slack", {
        method: "POST",
        headers: {
          "content-type":
            kind === "event" ? "application/json" : "application/x-www-form-urlencoded",
          // Always a first delivery: on a retry number the adapter skips any event it marked
          // delivered, even one whose earlier try never finished. The saved envelope dedupes.
          "x-slack-retry-num": "0",
          [REPLAY_HEADER]: secret,
        },
        body,
      }),
  };
}

/** Slack's own client. It reconnects by itself; one that never saw a hello keeps trying. */
export function slackSocketMode(options: {
  readonly appToken: string;
  readonly apiUrl?: string | undefined;
  readonly log: SlackIngressLog;
}): OpenSlackSocket {
  return async (onEnvelope) => {
    const client = new SocketModeClient({
      appToken: options.appToken,
      ...(options.apiUrl ? { clientOptions: { slackApiUrl: options.apiUrl } } : {}),
      logger: {
        // Its debug lines carry message bodies.
        debug: () => {},
        info: (...parts) => options.log.info(parts.map(String).join(" ")),
        warn: (...parts) => options.log.warn(parts.map(String).join(" ")),
        error: (...parts) => options.log.error(parts.map(String).join(" ")),
        getLevel: () => LogLevel.INFO,
        setLevel: () => {},
        setName: () => {},
      },
    });
    let appId: string | undefined;
    // The client keeps Slack's hello, which names the token's app, to itself.
    client.on("ws_message", (data: unknown) => {
      if (appId !== undefined) return;
      try {
        const hello = JSON.parse(String(data)) as {
          readonly type?: string;
          readonly connection_info?: { readonly app_id?: string };
        };
        if (hello.type === "hello") appId = hello.connection_info?.app_id;
      } catch {
        // Not JSON; the client ignores it too.
      }
    });
    client.on(
      "slack_event",
      (event: { ack: () => Promise<void>; envelope_id: string; type: string; body: unknown }) =>
        onEnvelope({
          envelopeId: event.envelope_id,
          type: event.type,
          body: event.body,
          ack: () => event.ack(),
        }),
    );
    await client.start();
    return { appId, close: () => client.disconnect() };
  };
}

/** Tries of one envelope, counted across restarts, before it is set aside. */
export const INGRESS_MAX_ATTEMPTS = 5;
/** Messages handled at once. Clicks and stops never wait for one of these places. */
export const INGRESS_CONCURRENCY = 32;
/** A try still running after this counts as failed. */
const ATTEMPT_TIMEOUT_MS = 120_000;
const RETRY_DELAY_MS = 2_000;
/** Slack redelivers for at most a day; ids are kept well past that. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** How long `close` waits for work under way. What it leaves behind runs again at the next start. */
const CLOSE_GRACE_MS = 5_000;

export interface SlackIngressTimers {
  readonly now?: () => number;
  /** Between tries. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Resolves when a try has run too long. */
  readonly timeout?: (ms: number) => Promise<void>;
  /** Resolves when `close` has waited long enough. */
  readonly grace?: (ms: number) => Promise<void>;
}

export interface SlackIngress {
  /** Handles what a restart left behind, then connects. Rejects when the tokens don't match. */
  readonly start: () => Promise<void>;
  /** Resolves once every envelope saved so far is handled or set aside. */
  readonly idle: () => Promise<void>;
  /** Stops receiving. Call before closing the database. */
  readonly close: () => Promise<void>;
}

export interface SlackIngressOptions {
  /** Where envelopes are saved; without it nothing could be acknowledged safely, so `start` fails. */
  readonly database: NodeSqlite.DatabaseSync | undefined;
  readonly open: OpenSlackSocket;
  readonly installation: () => Promise<SlackInstallation>;
  readonly handler: SlackWebhookHandler;
  readonly replay: ReturnType<typeof slackReplay>;
  /** Takes an interaction the Chat SDK doesn't know, as `payload=…`; true when it was its own. */
  readonly onInteraction?: ((body: string) => Promise<boolean>) | undefined;
  /**
   * Offered each interaction that came with a proof, before it is saved, except answers to the
   * bridge's own questions. True means a peer has durably queued it, so nothing else here sees it.
   * Called again if a crash comes before that is recorded. A throw leaves it unacknowledged.
   */
  readonly onSignedInteraction?: ((proof: SlackSignedProof) => boolean) | undefined;
  /** Shown what `observable` allows. Called again if a crash comes before its call is recorded. */
  readonly onObservation?: ((kind: SlackObservationKind, payload: unknown) => void) | undefined;
  readonly log: SlackIngressLog;
  readonly timers?: SlackIngressTimers | undefined;
}

interface SavedRow {
  readonly seq: number;
  readonly key: string;
  readonly kind: SlackObservationKind;
  /** A click or a stop, which someone is waiting on and must not queue behind messages. */
  readonly urgent: boolean;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "unknown error");
const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export function createSlackIngress(options: SlackIngressOptions): SlackIngress {
  const { log } = options;
  const now = options.timers?.now ?? Date.now;
  const sleep = options.timers?.sleep ?? wait;
  const timeout = options.timers?.timeout ?? wait;
  const grace = options.timers?.grace ?? wait;

  let db: NodeSqlite.DatabaseSync;
  let socket: SlackSocket | undefined;
  let own: SlackInstallation | undefined;
  let started = false;
  /** No new envelopes and no new tries. */
  let closed = false;
  /** `close` returned, so the database may be gone. */
  let detached = false;
  const waiting: Array<SavedRow> = [];
  const active = new Set<Promise<void>>();
  let messagesRunning = 0;

  const prepare = () => {
    if (options.database === undefined)
      throw new Error("Slack's receiver needs the bridge's database to save events in.");
    db = options.database;
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_ingress (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        envelope_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        urgent INTEGER NOT NULL,
        -- The Slack payload; emptied once handled.
        body TEXT NOT NULL,
        -- pending, handled, or failed after INGRESS_MAX_ATTEMPTS.
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        observed INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS slack_ingress_state ON slack_ingress (state, received_at);
    `);
  };

  /** Commits the envelope. The row, or undefined when it was already here. */
  const save = (
    key: string,
    kind: SlackObservationKind,
    urgent: boolean,
    payload: Json,
  ): SavedRow | undefined => {
    // Slack's old verification token is a credential nothing here needs.
    const { token: _token, ...kept } = payload;
    const row = db
      .prepare(
        `INSERT INTO slack_ingress (envelope_key, kind, urgent, body, received_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (envelope_key) DO NOTHING RETURNING seq`,
      )
      .get(key, kind, urgent ? 1 : 0, JSON.stringify(kept), now());
    return row === undefined ? undefined : { seq: Number(row.seq), key, kind, urgent };
  };

  /**
   * Offers a signed interaction to the peer. True when the peer has it, or when it was already
   * received, whoever took it then.
   */
  const handedOff = (key: string, payload: Json, proof: SlackSignedProof): boolean => {
    if (options.onSignedInteraction === undefined || isOwnAnswer(payload)) return false;
    if (db.prepare("SELECT 1 FROM slack_ingress WHERE envelope_key = ?").get(key) !== undefined)
      return true;
    if (!options.onSignedInteraction(proof)) return false;
    try {
      db.prepare(
        `INSERT INTO slack_ingress (envelope_key, kind, urgent, body, state, received_at)
          VALUES (?, 'interaction', 1, '', 'handled', ?)`,
      ).run(key, now());
    } catch (error) {
      // The peer has it; only a repeat of the same request would reach the peer twice.
      log.warn(`Slack ingress: recording the hand-off of ${key} failed: ${reasonOf(error)}`);
    }
    return true;
  };

  const settle = (row: SavedRow, state: "handled" | "failed") => {
    db.prepare(
      `UPDATE slack_ingress SET state = ?, body = CASE ? WHEN 'handled' THEN '' ELSE body END
        WHERE seq = ?`,
    ).run(state, state, row.seq);
    db.prepare("DELETE FROM slack_ingress WHERE state != 'pending' AND received_at < ?").run(
      now() - KEEP_MS,
    );
  };

  const observe = (row: SavedRow, payload: Json, observed: boolean) => {
    if (options.onObservation === undefined || observed) return;
    const shown = observable(row.kind, payload);
    if (shown === undefined) return;
    try {
      options.onObservation(row.kind, shown);
      db.prepare("UPDATE slack_ingress SET observed = 1 WHERE seq = ?").run(row.seq);
    } catch (error) {
      // An observer never holds up Slack.
      log.warn(`Slack ingress: observing ${row.key} failed: ${reasonOf(error)}`);
    }
  };

  /**
   * Hands the payload to the adapter and waits for everything it started, including work
   * started by that work, such as the stop handler a stopped agent session runs.
   */
  const dispatch = async (row: SavedRow, payload: Json, observed: boolean) => {
    const text = JSON.stringify(payload);
    const body = row.kind === "event" ? text : new URLSearchParams({ payload: text }).toString();
    if (row.kind === "interaction" && (await options.onInteraction?.(body)) === true) return;
    observe(row, payload, observed);
    const tasks: Array<Promise<unknown>> = [];
    const response = await options.handler(options.replay.request(row.kind, body), {
      waitUntil: (task) => {
        tasks.push(task);
      },
      propagateHandlerErrors: true,
    });
    if (!response.ok) throw new Error(`the Slack handler answered ${response.status}`);
    let failed = 0;
    while (tasks.length > 0) {
      for (const result of await Promise.allSettled(tasks.splice(0)))
        if (result.status === "rejected") failed += 1;
    }
    if (failed > 0) throw new Error(`${failed} handler task(s) failed`);
  };

  const attempt = async (row: SavedRow, saved: Record<string, unknown>) => {
    const payload = JSON.parse(String(saved.body)) as Json;
    const running = envelopeContext.run(
      { redispatch: Number(saved.attempts) > 1, eventTimeMs: eventTimeMs(row.kind, payload) },
      () => dispatch(row, payload, Number(saved.observed) === 1),
    );
    // A timed-out try keeps running; the core drops the same message from the next one.
    running.catch(() => {});
    let late = false;
    await Promise.race([
      running,
      timeout(ATTEMPT_TIMEOUT_MS).then(() => {
        late = true;
      }),
    ]);
    if (late) throw new Error(`still running after ${ATTEMPT_TIMEOUT_MS / 1000} s`);
  };

  const run = async (row: SavedRow) => {
    for (let tries = 1; !closed; tries++) {
      // Counted before the try, so an envelope that crashes the process runs out of tries too.
      const saved = db
        .prepare(
          `UPDATE slack_ingress SET attempts = attempts + 1 WHERE seq = ? AND attempts < ?
            RETURNING body, attempts, observed`,
        )
        .get(row.seq, INGRESS_MAX_ATTEMPTS);
      if (saved === undefined) {
        log.error(
          `Slack ingress: set aside ${row.kind} ${row.key} after ${INGRESS_MAX_ATTEMPTS} tries.`,
        );
        settle(row, "failed");
        return;
      }
      try {
        await attempt(row, saved);
        if (!detached) settle(row, "handled");
        return;
      } catch (error) {
        if (closed) return;
        log.warn(
          `Slack ingress: ${row.kind} ${row.key} failed (try ${Number(saved.attempts)}): ${reasonOf(error)}`,
        );
        await sleep(RETRY_DELAY_MS * tries);
      }
    }
  };

  const pump = () => {
    for (let index = 0; !closed && index < waiting.length;) {
      const row = waiting[index]!;
      if (!row.urgent && messagesRunning >= INGRESS_CONCURRENCY) {
        index += 1;
        continue;
      }
      waiting.splice(index, 1);
      if (!row.urgent) messagesRunning += 1;
      const task = run(row)
        .catch((error: unknown) =>
          log.error(`Slack ingress: ${row.kind} ${row.key} stopped: ${reasonOf(error)}`),
        )
        .finally(() => {
          active.delete(task);
          if (!row.urgent) messagesRunning -= 1;
          pump();
        });
      active.add(task);
    }
  };

  const receive = (envelope: SlackEnvelope) => {
    // Not acknowledged, so Slack sends it again to whoever connects next.
    if (closed || own === undefined) return;
    const acknowledge = () =>
      void envelope
        .ack()
        .catch((error: unknown) =>
          log.warn(
            `Slack ingress: acknowledging ${envelope.envelopeId} failed: ${reasonOf(error)}`,
          ),
        );
    const kind =
      envelope.type === "events_api"
        ? "event"
        : envelope.type === "interactive"
          ? "interaction"
          : undefined;
    const payload = envelope.body;
    // Slash commands and newer kinds have no handler; sending them again wouldn't help.
    if (kind === undefined || !isRecord(payload)) return acknowledge();
    if (kind === "event" && !isRecord(payload.event)) return acknowledge();
    if (!isOurs(kind, payload, own, envelope.proof !== undefined || socket?.appId === own.appId)) {
      log.warn(`Slack ingress: refused ${kind} ${envelope.envelopeId} for another installation.`);
      return acknowledge();
    }
    // Slack sends an event again under a new envelope but the same event id. A click has only
    // its envelope.
    const key =
      kind === "event"
        ? `event:${idOf(payload.event_id) ?? envelope.envelopeId}`
        : `interaction:${envelope.envelopeId}`;
    const urgent =
      kind === "interaction" || (payload.event as Json).type === "agent_session_stopped";
    let row: SavedRow | undefined;
    try {
      if (kind === "interaction" && envelope.proof && handedOff(key, payload, envelope.proof))
        return acknowledge();
      row = save(
        key,
        kind,
        urgent,
        kind === "event" ? { ...payload, type: "event_callback" } : payload,
      );
    } catch (error) {
      log.error(`Slack ingress: saving ${key} failed, so Slack must resend it: ${reasonOf(error)}`);
      return;
    }
    acknowledge();
    if (row === undefined) return;
    waiting.push(row);
    pump();
  };

  const settled = async () => {
    while (active.size > 0) await Promise.allSettled(active);
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    const stopping = [
      settled(),
      (socket?.close() ?? Promise.resolve()).catch((error: unknown) =>
        log.warn(`Slack ingress: closing the connection failed: ${reasonOf(error)}`),
      ),
    ];
    await Promise.race([Promise.all(stopping), grace(CLOSE_GRACE_MS)]);
    detached = true;
  };

  return {
    start: async () => {
      if (started) throw new Error("Slack's receiver was already started.");
      started = true;
      prepare();
      own = await options.installation();
      for (const row of db
        .prepare(
          "SELECT seq, envelope_key, kind, urgent FROM slack_ingress WHERE state = 'pending' ORDER BY seq",
        )
        .all())
        waiting.push({
          seq: Number(row.seq),
          key: String(row.envelope_key),
          kind: row.kind as SlackObservationKind,
          urgent: Number(row.urgent) === 1,
        });
      pump();
      const opened = await options.open(receive);
      socket = opened;
      if (closed) {
        // `close` ran while Slack was still answering.
        await opened.close();
      } else if (opened.appId !== undefined && opened.appId !== own.appId) {
        await close();
        throw new Error("SLACK_APP_TOKEN and SLACK_BOT_TOKEN belong to different Slack apps.");
      }
    },
    idle: settled,
    close,
  };
}
