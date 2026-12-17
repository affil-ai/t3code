// @effect-diagnostics globalTimers:off -- A plain Node app; it does not use Effect.
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Slack requests Office verified and stored, read over the token-authenticated
 * Office connection, replayed through the Slack adapter's webhook handler, and
 * marked delivered once handled.
 */
import * as NodeAsyncHooks from "node:async_hooks";

import type { BridgeStore } from "../store.ts";

/** One request Slack sent Office, as `chatBridge:slackInbox` returns it. */
export interface SlackInboxRow {
  readonly id: string;
  readonly kind: "event" | "interaction";
  /** The exact bytes Slack sent. */
  readonly rawBody: string;
  readonly contentType: string;
  /** Slack's transport retry; not replayed to the adapter (see `relayedRequest`). */
  readonly retryNum: number;
}

/** Office's side of the relay; `OfficeClient` in production, a fake in tests. */
export interface SlackRelaySource {
  /**
   * Calls `onRows` with the undelivered rows, oldest first, now and whenever they change.
   * `onError` gets a loggable reason; after it, that subscription never updates again.
   */
  readonly subscribeSlackInbox: (
    onRows: (rows: ReadonlyArray<SlackInboxRow>) => void,
    onError: (reason: string) => void,
  ) => () => void;
  /** One read of the oldest undelivered rows, outside any subscription. */
  readonly peekSlackInbox: (limit: number) => Promise<ReadonlyArray<SlackInboxRow>>;
  /** Marks rows delivered; marking one twice is fine. */
  readonly slackDelivered: (ids: ReadonlyArray<string>) => Promise<void>;
}

/** What the Chat SDK passes a webhook: background work goes to `waitUntil`. */
export type SlackWebhookHandler = (
  request: Request,
  options: {
    readonly waitUntil: (task: Promise<unknown>) => void;
    readonly propagateHandlerErrors: boolean;
  },
) => Promise<Response>;

/** The relayed row whose handling is running, as the Chat SDK's work for it sees it. */
export interface RelayedRowContext {
  /**
   * An earlier try of this row started and didn't finish, so the Chat SDK may
   * have recorded its message as seen without handing it on. Its dedupe is
   * skipped; the bridge's own inbox drops a message it already has.
   */
  readonly redispatch: boolean;
  /** When Slack says the event happened, in epoch ms, when the row says. */
  readonly eventTimeMs: number | undefined;
}

const relayedRowContext = new NodeAsyncHooks.AsyncLocalStorage<RelayedRowContext>();

/** The relayed row the current work belongs to; undefined outside the relay (Socket Mode). */
export const currentRelayedRow = (): RelayedRowContext | undefined => relayedRowContext.getStore();

/** True for the Chat SDK's per-message dedupe key, bare or wrapped in a concurrency scope. */
export const isChatSdkDedupeKey = (key: string): boolean =>
  key.startsWith("dedupe:") || (key.startsWith("concurrency:") && key.includes('"dedupe:'));

/** The Slack event's own time, from an Events API body; undefined for interactions. */
export function slackEventTimeMs(row: SlackInboxRow): number | undefined {
  if (row.kind !== "event") return undefined;
  try {
    const body = JSON.parse(row.rawBody) as {
      readonly event_time?: unknown;
      readonly event?: { readonly event_ts?: unknown };
    };
    const eventTs = Number(body.event?.event_ts);
    if (Number.isFinite(eventTs) && eventTs > 0) return Math.round(eventTs * 1000);
    const eventTime = Number(body.event_time);
    if (Number.isFinite(eventTime) && eventTime > 0) return eventTime * 1000;
  } catch {
    // Not JSON; the adapter will refuse it.
  }
  return undefined;
}

/** Accepts the body as given: Office verified Slack's signature before storing it. */
export const relayedWebhookVerifier = (_request: Request, body: string): string => body;

/**
 * The request Slack would have posted, rebuilt from a row. Always a first
 * delivery: on a retry number the adapter skips any event it marked delivered,
 * even one whose earlier try never finished. Office and the inbox dedupe instead.
 */
export function relayedRequest(row: SlackInboxRow): Request {
  return new Request("http://127.0.0.1/slack/relay", {
    method: "POST",
    headers: { "content-type": row.contentType, "x-slack-retry-num": "0" },
    body: row.rawBody,
  });
}

/**
 * Hands one row to the Slack webhook handler and waits for everything it
 * started, including work started by that work, such as the stop handler a
 * stopped agent session runs. Throws when the handler refuses the row or any
 * of that work fails.
 */
export async function handleRelayedRow(
  handler: SlackWebhookHandler,
  row: SlackInboxRow,
  redispatch = false,
): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  // Everything the handler starts, including its `waitUntil` work, runs in this context.
  const response = await relayedRowContext.run(
    { redispatch, eventTimeMs: slackEventTimeMs(row) },
    () =>
      handler(relayedRequest(row), {
        waitUntil: (task) => {
          tasks.push(task);
        },
        // Rejects the task on a Chat SDK failure, so the row is tried again. The bridge's
        // own handlers catch their errors; their failed sends retry from its inbox instead.
        propagateHandlerErrors: true,
      }),
  );
  if (!response.ok) throw new Error(`the Slack handler answered ${response.status}`);
  const failures: Array<unknown> = [];
  while (tasks.length > 0) {
    for (const result of await Promise.allSettled(tasks.splice(0))) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length > 0) throw new Error(`${failures.length} handler task(s) failed`);
}

export const RELAY_MAX_ATTEMPTS = 3;
/** Rows handled at once, so one slow conversation doesn't hold up the others. */
export const RELAY_CONCURRENCY = 8;
/** A row still running after this counts as a failed try. */
export const RELAY_ROW_TIMEOUT_MS = 120_000;
/**
 * Office takes at most this many ids per `slackDelivered` call: nextcard's
 * `chatBridge:slackDelivered` throws TOO_MANY_IDS above 10. Raise both together.
 */
export const RELAY_ACK_BATCH = 10;
/** How long a handled row is remembered on disk, well past Office's redelivery of it. */
const RELAY_ROW_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 2_000;
/** Resubscribing after an inbox query error waits this long, doubling per failure up to the cap. */
const RESUBSCRIBE_DELAY_MS = 2_000;
const RESUBSCRIBE_MAX_DELAY_MS = 60_000;
/** How often Office's inbox is read directly to catch a subscription that went quiet without an error. */
const STALE_CHECK_EVERY_MS = 120_000;
/** A row Office holds this long that the live subscription never showed means it's stale. */
const STALE_ROW_MS = 300_000;
const STALE_CHECK_ROWS = 10;
/** Ids remembered after delivery, so a stale snapshot doesn't replay them. */
const SEEN_LIMIT = 2_000;

export interface SlackRelay {
  /** Resolves once the rows seen so far are handled and marked delivered. */
  readonly idle: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/** Where the relay records each row's tries on disk: the bridge's store. */
export type SlackRelayStore = Pick<
  BridgeStore,
  "relayRowHandled" | "beginRelayRow" | "finishRelayRow"
>;

/**
 * Consumes the relay, up to `RELAY_CONCURRENCY` rows at once (the bridge core keeps
 * per-conversation order). A row that fails or times out gets `RELAY_MAX_ATTEMPTS`
 * tries, then is logged and marked delivered; rows are only marked after handling,
 * and recorded as handled on disk first, so a restart before the mark only marks them.
 */
export function startSlackRelay(options: {
  readonly source: SlackRelaySource;
  readonly store: SlackRelayStore;
  /** `redispatch` is true when an earlier try of the row started, in this process or before a restart. */
  readonly handle: (row: SlackInboxRow, redispatch: boolean) => Promise<void>;
  readonly log: (line: string) => void;
  /** Between attempts; tests pass one that resolves at once. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Resolves when a row has run too long; tests pass a controllable one. */
  readonly timeout?: (ms: number) => Promise<void>;
  /** Clock and repeating timer for the stale-subscription check; tests pass controllable ones. */
  readonly now?: () => number;
  readonly every?: (run: () => Promise<void>, ms: number) => () => void;
}): SlackRelay {
  const realSleep = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    });
  const sleep = options.sleep ?? realSleep;
  const timeout = options.timeout ?? realSleep;
  let latest: ReadonlyArray<SlackInboxRow> = [];
  /** Handled (or given up on) in this process, in insertion order. */
  const handled = new Set<string>();
  /** Handled ids whose `slackDelivered` hasn't succeeded yet. */
  const unacked = new Set<string>();
  /** Rows being handled now. */
  const inFlight = new Set<string>();
  /** Row tasks and the delivery call still running, for `idle` and `close`. */
  const active = new Set<Promise<void>>();
  let acking = false;
  let closed = false;

  const track = (task: Promise<void>) => {
    active.add(task);
    void task.finally(() => active.delete(task));
  };

  const remember = (id: string) => {
    handled.add(id);
    unacked.add(id);
    if (handled.size > SEEN_LIMIT) {
      const oldest = handled.values().next().value;
      if (oldest !== undefined) handled.delete(oldest);
    }
  };

  const attempt = async (row: SlackInboxRow) => {
    let timer = false;
    const redispatch = options.store.beginRelayRow(row.id);
    const handling = options.handle(row, redispatch);
    // A timed-out try keeps running; a retry of the same Slack event is dropped by the bridge's dedupe.
    handling.catch(() => {});
    await Promise.race([
      handling,
      timeout(RELAY_ROW_TIMEOUT_MS).then(() => {
        timer = true;
      }),
    ]);
    if (timer) throw new Error(`still running after ${RELAY_ROW_TIMEOUT_MS / 1000} s`);
  };

  /** Resolves true when handled or given up on, false when the relay closed first. */
  const handleRow = async (row: SlackInboxRow): Promise<boolean> => {
    for (let tries = 1; ; tries++) {
      try {
        await attempt(row);
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown error";
        if (tries >= RELAY_MAX_ATTEMPTS) {
          options.log(
            `Slack relay: giving up on ${row.kind} ${row.id} after ${tries} tries (${reason}); marking it delivered.`,
          );
          return true;
        }
        options.log(`Slack relay: ${row.kind} ${row.id} failed (try ${tries}): ${reason}`);
        await sleep(RETRY_DELAY_MS * tries);
        if (closed) return false;
      }
    }
  };

  const ack = () => {
    if (acking || closed || unacked.size === 0) return;
    acking = true;
    const ids = [...unacked].slice(0, RELAY_ACK_BATCH);
    track(
      (async () => {
        try {
          await options.source.slackDelivered(ids);
          for (const id of ids) unacked.delete(id);
        } catch {
          options.log(`Slack relay: marking ${ids.length} row(s) delivered failed; retrying.`);
          await sleep(RETRY_DELAY_MS);
        } finally {
          acking = false;
        }
        ack();
      })(),
    );
  };

  const fill = () => {
    for (const row of latest) {
      if (closed || inFlight.size >= RELAY_CONCURRENCY) return;
      if (handled.has(row.id) || inFlight.has(row.id)) continue;
      if (options.store.relayRowHandled(row.id)) {
        // Handled before a restart, and not marked delivered then.
        remember(row.id);
        ack();
        continue;
      }
      inFlight.add(row.id);
      track(
        (async () => {
          const done = await handleRow(row);
          inFlight.delete(row.id);
          if (!done) return;
          options.store.finishRelayRow(row.id, RELAY_ROW_KEEP_MS);
          remember(row.id);
          ack();
          fill();
        })(),
      );
    }
  };

  let unsubscribe: (() => void) | undefined;
  let failures = 0;
  /**
   * Convex reports a query that threw through `onError` and never reruns it while the
   * socket stays up, so each error drops that subscription and opens a fresh one. The
   * fresh snapshot's rows go through the same dedupe as any other.
   */
  const subscribe = () => {
    let current = true;
    let stop: (() => void) | undefined;
    const subscription = options.source.subscribeSlackInbox(
      (rows) => {
        if (!current) return;
        if (failures > 0) {
          options.log(`Slack relay: inbox subscription is back after ${failures} failure(s).`);
          failures = 0;
        }
        latest = rows;
        fill();
      },
      (reason) => {
        if (!current) return;
        current = false;
        stop?.();
        unsubscribe = undefined;
        failures += 1;
        const delay = Math.min(
          RESUBSCRIBE_DELAY_MS * 2 ** (failures - 1),
          RESUBSCRIBE_MAX_DELAY_MS,
        );
        options.log(
          `Slack relay: inbox subscription failed (${reason}); resubscribing in ${delay / 1000} s.`,
        );
        void sleep(delay).then(() => {
          if (!closed) subscribe();
        });
      },
    );
    if (!current) {
      // Failed before `subscribeSlackInbox` returned.
      subscription();
      return;
    }
    stop = subscription;
    unsubscribe = subscription;
  };
  subscribe();

  const now = options.now ?? Date.now;
  /** When the check first saw a row the relay didn't know, for rows without a Slack event time. */
  const firstUnseenAt = new Map<string, number>();
  const checkStale = async () => {
    if (closed || unsubscribe === undefined) return;
    let rows: ReadonlyArray<SlackInboxRow>;
    try {
      rows = await options.source.peekSlackInbox(STALE_CHECK_ROWS);
    } catch {
      options.log("Slack relay: reading the inbox for the stale-subscription check failed.");
      return;
    }
    if (closed || unsubscribe === undefined) return;
    const known = new Set(latest.map((each) => each.id));
    const unseen = rows.filter(
      (each) =>
        !known.has(each.id) &&
        !handled.has(each.id) &&
        !inFlight.has(each.id) &&
        !options.store.relayRowHandled(each.id),
    );
    const at = now();
    for (const id of firstUnseenAt.keys()) {
      if (!unseen.some((each) => each.id === id)) firstUnseenAt.delete(id);
    }
    for (const each of unseen) {
      if (!firstUnseenAt.has(each.id)) firstUnseenAt.set(each.id, at);
      const since = slackEventTimeMs(each) ?? firstUnseenAt.get(each.id) ?? at;
      if (at - since < STALE_ROW_MS) continue;
      options.log(
        `Slack relay: inbox row ${each.id} is ${Math.round((at - since) / 60_000)} min old and the subscription never showed it; resubscribing.`,
      );
      firstUnseenAt.clear();
      unsubscribe();
      unsubscribe = undefined;
      subscribe();
      return;
    }
  };
  const every =
    options.every ??
    ((run: () => Promise<void>, ms: number) => {
      const timer = setInterval(() => void run(), ms);
      timer.unref();
      return () => clearInterval(timer);
    });
  const stopChecking = every(checkStale, STALE_CHECK_EVERY_MS);

  const settled = async () => {
    while (active.size > 0) await Promise.allSettled(active);
  };

  return {
    idle: settled,
    close: async () => {
      closed = true;
      stopChecking();
      unsubscribe?.();
      await settled();
    },
  };
}

/**
 * The relay for a Slack transport: none in Socket Mode, where Slack talks to
 * the bridge directly; with `office-relay`, Office's rows replayed through the
 * running `Chat`'s Slack webhook handler.
 */
export function connectSlackRelay(options: {
  readonly transport: "socket" | "office-relay";
  readonly source: SlackRelaySource;
  readonly store: SlackRelayStore;
  readonly onInteraction?: (body: string) => Promise<boolean>;
  readonly chat: { readonly webhooks: Readonly<Record<string, SlackWebhookHandler | undefined>> };
  readonly log: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeout?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly every?: (run: () => Promise<void>, ms: number) => () => void;
}): SlackRelay | undefined {
  if (options.transport !== "office-relay") return undefined;
  const handler = options.chat.webhooks.slack;
  if (handler === undefined) throw new Error("The Slack relay needs the Slack adapter.");
  return startSlackRelay({
    source: options.source,
    store: options.store,
    handle: async (row, redispatch) => {
      if (row.kind === "interaction" && (await options.onInteraction?.(row.rawBody))) return;
      return handleRelayedRow(handler, row, redispatch);
    },
    log: options.log,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.every ? { every: options.every } : {}),
  });
}
