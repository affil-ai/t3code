// @effect-diagnostics globalTimers:off -- A plain Node channel; Convex owns its subscription.

/** How often a feed is also read directly, apart from its subscription. */
export const FEED_CHECK_MS = 60_000;
const RESUBSCRIBE_MS = 2_000;
const RESUBSCRIBE_MAX_MS = 60_000;

/**
 * Follows one of Office's pending lists through its subscription, and reads it directly every
 * minute. The direct read is handled like a snapshot, so rows still pending are looked at again
 * even when the list never changes, and a subscription that went quiet loses nothing. One that
 * missed the same row in two reads is replaced, as is one that failed: Convex doesn't rerun a
 * query that threw. `onRows` sees the same rows again and again, and must allow it.
 */
export function followFeed<Row>(options: {
  /** As logs name it, such as "inbox". */
  readonly name: string;
  readonly subscribe: (
    onRows: (rows: ReadonlyArray<Row>) => void,
    onError: (reason: string) => void,
  ) => () => void;
  readonly read: () => Promise<ReadonlyArray<Row>>;
  readonly idOf: (row: Row) => string;
  readonly onRows: (rows: ReadonlyArray<Row>) => void;
  readonly log: (line: string) => void;
  readonly schedule: (ms: number, run: () => void) => () => void;
  /** Runs `run` every `ms` and returns a cancel. */
  readonly every?: ((ms: number, run: () => Promise<void>) => () => void) | undefined;
}): () => void {
  const { name, log } = options;
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;
  let failures = 0;
  let readFailing = false;
  let reading = false;
  /** What the subscription showed last. */
  let shown: ReadonlySet<string> = new Set();
  /** Rows the last direct read found that the subscription hadn't shown. */
  let missed: ReadonlySet<string> = new Set();

  const subscribe = () => {
    let current = true;
    const stop = options.subscribe(
      (rows) => {
        if (!current || closed) return;
        if (failures > 0) log(`Office: the ${name} subscription is back.`);
        failures = 0;
        shown = new Set(rows.map(options.idOf));
        options.onRows(rows);
      },
      (reason) => {
        if (!current || closed) return;
        current = false;
        unsubscribe?.();
        unsubscribe = undefined;
        if (failures === 0) log(`Office: the ${name} subscription failed (${reason}); retrying.`);
        const delay = Math.min(RESUBSCRIBE_MS * 2 ** failures, RESUBSCRIBE_MAX_MS);
        failures += 1;
        cancelRetry = options.schedule(delay, () => {
          cancelRetry = undefined;
          if (!closed) subscribe();
        });
      },
    );
    const end = () => {
      current = false;
      stop();
    };
    // It can fail before `subscribe` returns.
    if (current) unsubscribe = end;
    else stop();
  };

  const check = async () => {
    if (closed || reading) return;
    reading = true;
    try {
      const rows = await options.read();
      if (closed) return;
      readFailing = false;
      const unseen = rows.map(options.idOf).filter((id) => !shown.has(id));
      const stuck = unseen.find((id) => missed.has(id));
      missed = new Set(unseen);
      if (stuck !== undefined && unsubscribe !== undefined) {
        log(`Office: the ${name} subscription never showed ${stuck}; resubscribing.`);
        missed = new Set();
        unsubscribe();
        subscribe();
      }
      options.onRows(rows);
    } catch {
      if (!readFailing) log(`Office: reading the ${name} directly failed; trying again.`);
      readFailing = true;
    } finally {
      reading = false;
    }
  };

  subscribe();
  const every =
    options.every ??
    ((ms: number, run: () => Promise<void>) => {
      const timer = setInterval(() => void run(), ms);
      timer.unref();
      return () => clearInterval(timer);
    });
  const stopChecking = every(FEED_CHECK_MS, check);
  return () => {
    closed = true;
    stopChecking();
    cancelRetry?.();
    unsubscribe?.();
  };
}
