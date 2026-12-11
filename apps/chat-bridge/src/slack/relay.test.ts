import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import { BridgeStore, ensureSchema } from "../store.ts";
import {
  connectSlackRelay,
  RELAY_CONCURRENCY,
  RELAY_MAX_ATTEMPTS,
  type SlackInboxRow,
  type SlackRelaySource,
  type SlackWebhookHandler,
} from "./relay.ts";

const row = (id: string): SlackInboxRow => ({
  id,
  kind: "event",
  rawBody: JSON.stringify({ type: "event_callback", event_id: id }),
  contentType: "application/json",
  retryNum: 0,
});

/** The bridge's store on a fresh in-memory database. */
function freshStore(): BridgeStore {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  return new BridgeStore(db);
}

function fakeOffice() {
  let push: ((rows: ReadonlyArray<SlackInboxRow>) => void) | undefined;
  let fail: ((reason: string) => void) | undefined;
  let subscriptions = 0;
  /** What a one-off read of Office's inbox returns: the undelivered rows, oldest first. */
  let pending: ReadonlyArray<SlackInboxRow> = [];
  const delivered: Array<ReadonlyArray<string>> = [];
  const waiters: Array<{ id: string; resolve: () => void }> = [];
  const source: SlackRelaySource = {
    subscribeSlackInbox: (onRows, onError) => {
      subscriptions += 1;
      push = onRows;
      fail = onError;
      return () => {
        push = undefined;
        fail = undefined;
      };
    },
    peekSlackInbox: async () => pending,
    slackDelivered: async (ids) => {
      delivered.push(ids);
      for (const waiter of waiters.filter((each) => ids.includes(each.id))) waiter.resolve();
    },
  };
  return {
    source,
    delivered,
    subscribed: () => push !== undefined,
    subscriptions: () => subscriptions,
    setPending: (rows: ReadonlyArray<SlackInboxRow>) => {
      pending = rows;
    },
    push: (rows: ReadonlyArray<SlackInboxRow>) => push?.(rows),
    /** The query errors, as Convex reports it: that subscription never updates again. */
    fail: (reason: string) => {
      const onError = fail;
      push = undefined;
      fail = undefined;
      onError?.(reason);
    },
    /** Resolves when `id` is marked delivered. */
    deliveredOf: (id: string) => new Promise<void>((resolve) => void waiters.push({ id, resolve })),
  };
}

it("gives up on a row that keeps failing after three tries and marks it delivered", async () => {
  const office = fakeOffice();
  const tries = new Map<string, number>();
  const logs: Array<string> = [];
  const handler: SlackWebhookHandler = async (request, options) => {
    const body = (await request.json()) as { event_id: string };
    tries.set(body.event_id, (tries.get(body.event_id) ?? 0) + 1);
    if (body.event_id === "bad") {
      // Work the handler hands off fails, as a broken Chat SDK step would.
      options.waitUntil(Promise.reject(new Error("broken")));
    }
    return new Response("ok");
  };
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: office.source,
    store: freshStore(),
    chat: { webhooks: { slack: handler } },
    log: (line) => void logs.push(line),
    sleep: async () => {},
    timeout: () => new Promise<void>(() => {}),
  })!;
  office.push([row("bad"), row("good")]);
  await relay.idle();
  assert.strictEqual(tries.get("bad"), RELAY_MAX_ATTEMPTS);
  assert.strictEqual(tries.get("good"), 1);
  // "good" doesn't wait for "bad"'s retries; both end up delivered.
  assert.deepStrictEqual(office.delivered.flat().toSorted(), ["bad", "good"]);
  assert.isTrue(logs.some((line) => line.includes("giving up on event bad")));
  // Logs name the row, never its body.
  assert.isFalse(logs.some((line) => line.includes("event_callback")));

  // A snapshot from before the delivery doesn't replay the rows.
  office.push([row("bad"), row("good")]);
  await relay.idle();
  assert.strictEqual(tries.get("good"), 1);
  await relay.close();
});

it("resubscribes after the inbox query errors and delivers a row from the gap once", async () => {
  const office = fakeOffice();
  const tries = new Map<string, number>();
  const logs: Array<string> = [];
  const sleeps: Array<() => void> = [];
  const handler: SlackWebhookHandler = async (request) => {
    const body = (await request.json()) as { event_id: string };
    tries.set(body.event_id, (tries.get(body.event_id) ?? 0) + 1);
    return new Response("ok");
  };
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: office.source,
    store: freshStore(),
    chat: { webhooks: { slack: handler } },
    log: (line) => void logs.push(line),
    sleep: () => new Promise<void>((resolve) => void sleeps.push(resolve)),
    timeout: () => new Promise<void>(() => {}),
  })!;
  office.push([row("before")]);
  await relay.idle();

  office.fail("Server Error");
  assert.isTrue(logs.some((line) => line.includes("Server Error")));
  assert.strictEqual(sleeps.length, 1);
  assert.isFalse(office.subscribed());

  for (const wake of sleeps.splice(0)) wake();
  await relay.idle();
  assert.strictEqual(office.subscriptions(), 2);
  // The fresh snapshot still lists the handled row beside the one that queued during the gap.
  office.push([row("before"), row("gap")]);
  await relay.idle();
  assert.strictEqual(tries.get("before"), 1);
  assert.strictEqual(tries.get("gap"), 1);
  assert.deepStrictEqual(office.delivered.flat().toSorted(), ["before", "gap"]);
  await relay.close();
});

/** A row whose Slack event happened at `atMs`. */
const rowAt = (id: string, atMs: number): SlackInboxRow => ({
  ...row(id),
  rawBody: JSON.stringify({
    type: "event_callback",
    event_id: id,
    event: { event_ts: `${atMs / 1000}` },
  }),
});

it("resubscribes when Office holds a row over 5 minutes old that the live subscription never showed", async () => {
  const office = fakeOffice();
  const tries = new Map<string, number>();
  const logs: Array<string> = [];
  let check: (() => Promise<void>) | undefined;
  let now = 1_000_000_000_000;
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: office.source,
    store: freshStore(),
    chat: {
      webhooks: {
        slack: async (request) => {
          const body = (await request.json()) as { event_id: string };
          tries.set(body.event_id, (tries.get(body.event_id) ?? 0) + 1);
          return new Response("ok");
        },
      },
    },
    log: (line) => void logs.push(line),
    sleep: async () => {},
    timeout: () => new Promise<void>(() => {}),
    now: () => now,
    every: (run) => {
      check = run;
      return () => {};
    },
  })!;
  office.push([]);

  // A row the subscription hasn't shown yet, but only a minute old: no action.
  office.setPending([rowAt("stuck", now - 60_000)]);
  await check!();
  assert.strictEqual(office.subscriptions(), 1);

  // Over 5 minutes old and still unseen: the subscription is stale, so it's replaced.
  now += 5 * 60_000;
  await check!();
  assert.strictEqual(office.subscriptions(), 2);
  assert.isTrue(logs.some((line) => line.includes("stuck") && line.includes("resubscribing")));
  office.push([rowAt("stuck", now - 6 * 60_000)]);
  await relay.idle();
  assert.strictEqual(tries.get("stuck"), 1);

  // Once handled, an old row that is only waiting for its delivery mark doesn't count.
  office.setPending([rowAt("stuck", now - 6 * 60_000)]);
  await check!();
  assert.strictEqual(office.subscriptions(), 2);
  await relay.close();
});

it("doesn't subscribe to the relay in Socket Mode", () => {
  const office = fakeOffice();
  const relay = connectSlackRelay({
    transport: "socket",
    source: office.source,
    store: freshStore(),
    chat: { webhooks: { slack: async () => new Response("ok") } },
    log: () => {},
  });
  assert.isUndefined(relay);
  assert.isFalse(office.subscribed());
});

it("handles other rows while one hangs, and retries the hung one when it times out", async () => {
  const office = fakeOffice();
  const tries = new Map<string, number>();
  const handler: SlackWebhookHandler = async (request, options) => {
    const body = (await request.json()) as { event_id: string };
    const count = (tries.get(body.event_id) ?? 0) + 1;
    tries.set(body.event_id, count);
    // The first try of "slow" hands off work that never settles, like a hung T3 hand-off.
    if (body.event_id === "slow" && count === 1) options.waitUntil(new Promise(() => {}));
    return new Response("ok");
  };
  const timers: Array<() => void> = [];
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: office.source,
    store: freshStore(),
    chat: { webhooks: { slack: handler } },
    log: () => {},
    sleep: async () => {},
    timeout: () => new Promise<void>((resolve) => void timers.push(resolve)),
  })!;

  const fastDelivered = office.deliveredOf("fast");
  office.push([row("slow"), row("fast")]);
  await fastDelivered;
  assert.deepStrictEqual(office.delivered.flat(), ["fast"]);

  // The hung try times out, counts as a failure, and the retry goes through.
  const slowDelivered = office.deliveredOf("slow");
  for (const fire of timers.splice(0)) fire();
  await slowDelivered;
  await relay.idle();
  assert.strictEqual(tries.get("slow"), 2);
  assert.strictEqual(tries.get("fast"), 1);
  assert.deepStrictEqual(office.delivered.flat().toSorted(), ["fast", "slow"]);
  await relay.close();
});

it("runs at most RELAY_CONCURRENCY rows at once", async () => {
  const office = fakeOffice();
  let running = 0;
  let peak = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));
  let markFull!: () => void;
  const full = new Promise<void>((resolve) => (markFull = resolve));
  const handler: SlackWebhookHandler = async (_request, options) => {
    running++;
    peak = Math.max(peak, running);
    if (running === RELAY_CONCURRENCY) markFull();
    options.waitUntil(gate.then(() => void running--));
    return new Response("ok");
  };
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: office.source,
    store: freshStore(),
    chat: { webhooks: { slack: handler } },
    log: () => {},
    sleep: async () => {},
    timeout: () => new Promise<void>(() => {}),
  })!;
  const rows = Array.from({ length: RELAY_CONCURRENCY + 3 }, (_, index) => row(`r${index}`));
  office.push(rows);
  await full;
  assert.strictEqual(peak, RELAY_CONCURRENCY);
  openGate();
  await relay.idle();
  assert.strictEqual(peak, RELAY_CONCURRENCY);
  assert.strictEqual(new Set(office.delivered.flat()).size, rows.length);
  await relay.close();
});

/** Office's own cap: nextcard's `chatBridge:slackDelivered` throws TOO_MANY_IDS above it. */
const OFFICE_DELIVERED_ID_LIMIT = 10;

it("marks rows delivered at most Office's 10 ids at a time", async () => {
  const rows = Array.from({ length: 25 }, (_, index) => row(`r${index}`));
  let push: (rows: ReadonlyArray<SlackInboxRow>) => void = () => {};
  const delivered: Array<ReadonlyArray<string>> = [];
  // The first mark waits until every row is handled, so the rest pile up behind it.
  let allHandled!: () => void;
  const handledAll = new Promise<void>((resolve) => (allHandled = resolve));
  let handledCount = 0;
  const relay = connectSlackRelay({
    transport: "office-relay",
    source: {
      subscribeSlackInbox: (onRows) => {
        push = onRows;
        return () => {};
      },
      peekSlackInbox: async () => [],
      slackDelivered: async (ids) => {
        if (delivered.length === 0) await handledAll;
        delivered.push(ids);
      },
    },
    store: freshStore(),
    chat: {
      webhooks: {
        slack: async () => {
          handledCount += 1;
          if (handledCount === rows.length) allHandled();
          return new Response("ok");
        },
      },
    },
    log: () => {},
    sleep: async () => {},
    timeout: () => new Promise<void>(() => {}),
  })!;
  push(rows);
  await relay.idle();
  assert.isAbove(delivered.length, 2);
  assert.isTrue(
    delivered.every((ids) => ids.length >= 1 && ids.length <= OFFICE_DELIVERED_ID_LIMIT),
  );
  assert.deepStrictEqual(delivered.flat().toSorted(), rows.map((each) => each.id).toSorted());
  await relay.close();
});
