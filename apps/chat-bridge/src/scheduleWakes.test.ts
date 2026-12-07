// @effect-diagnostics globalDate:off -- A plain Node app; it does not use Effect.
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import { type ScheduledTaskState, ScheduleWakes } from "./scheduleWakes.ts";
import { BridgeStore, ensureSchema } from "./store.ts";
import type { T3Tools } from "./t3Client.ts";

const T0 = Date.parse("2026-12-07T19:00:00.000Z");
const MIN = 60_000;

const task = (
  scheduledTaskId: string,
  at: number | null,
  lastRunStatus = "never",
): ScheduledTaskState => ({
  scheduledTaskId,
  enabled: true,
  nextRunAt: at === null ? null : new Date(at).toISOString(),
  lastRunStatus,
});

/** Each machine's tasks as T3 would list them now; a function that throws is a machine that does not answer. */
type Machines = Record<string, () => Array<ScheduledTaskState>>;

function setup(
  machines: Machines,
  options: {
    db?: NodeSqlite.DatabaseSync;
    maxHoldMs?: number;
    /** 0 unless set, so these cases decide at the first look; the minimum hold has its own case. */
    minHoldMs?: number;
    /** Each machine's threads as `t3_thread_list` returns them now. */
    threads?: Record<string, () => Array<{ threadId: string; status: string }>>;
  } = {},
) {
  const db = options.db ?? new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  let now = T0;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  const calls: Array<string> = [];
  const t3: T3Tools = {
    call: async <T>(
      tool: string,
      args: Record<string, unknown>,
      callOptions?: { environmentId?: string | undefined },
    ): Promise<T> => {
      const environmentId = String(callOptions?.environmentId ?? args.environmentId);
      calls.push(`${tool} ${environmentId}`);
      const list = machines[environmentId]!();
      // Two projects, so tasks are gathered across them.
      if (tool === "t3_thread_list")
        return { threads: options.threads?.[environmentId]?.() ?? [] } as T;
      if (tool === "t3_project_list")
        return { projects: [{ id: "p1" }, { id: "p2" }], nextCursor: null } as T;
      return { tasks: args.projectId === "p1" ? list : [] } as T;
    },
    upload: async () => {},
  };
  const holds: Array<{ environmentId: string; signal: AbortSignal }> = [];
  const lines: Array<string> = [];
  const wakes = new ScheduleWakes({
    store,
    t3,
    environmentIds: Object.keys(machines),
    hold: (environmentId, signal) => {
      holds.push({ environmentId, signal });
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
    },
    now: () => now,
    setTimer: (ms, run) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    log: (line) => lines.push(line),
    recheckMs: MIN,
    minHoldMs: options.minHoldMs ?? 0,
    ...(options.maxHoldMs === undefined ? {} : { maxHoldMs: options.maxHoldMs }),
  });
  const live = () => timers.filter((timer) => timer.live).sort((a, b) => a.at - b.at);
  return {
    db,
    store,
    wakes,
    calls,
    lines,
    /** Machines held awake right now. */
    held: () => holds.filter((hold) => !hold.signal.aborted).map((hold) => hold.environmentId),
    holdCount: () => holds.length,
    /** When the next timer fires, as minutes after T0. */
    nextTimer: () => {
      const first = live()[0];
      return first === undefined ? undefined : (first.at - T0) / MIN;
    },
    minutes: () => (now - T0) / MIN,
    /** Moves the clock to T0 + `minutes`, firing each timer due on the way and letting its work finish. */
    async advanceTo(minutes: number) {
      const end = T0 + minutes * MIN;
      let fired = 0;
      for (let first = live()[0]; first !== undefined && first.at <= end; first = live()[0]) {
        // A wake that re-arms for the same moment forever would otherwise never return.
        if ((fired += 1) > 1000) throw new Error("timers keep firing at the same time");
        first.live = false;
        now = Math.max(now, first.at);
        first.run();
        await wakes.settled();
      }
      now = end;
    },
    async start() {
      wakes.start();
      await wakes.settled();
    },
  };
}

it("wakes the machine with the earliest due task and holds it until the run ends", async () => {
  let b = [task("b1", T0 + 20 * MIN)];
  const bridge = setup({ a: () => [task("a1", T0 + 50 * MIN)], b: () => b });
  await bridge.start();
  assert.strictEqual(bridge.nextTimer(), 20, "one timer, for the earliest task across machines");
  assert.deepEqual(bridge.held(), []);

  // T3 queued the run on wake but has not finished it.
  b = [task("b1", T0 + 20 * MIN, "running")];
  await bridge.advanceTo(20);
  assert.deepEqual(bridge.held(), ["b"]);
  await bridge.advanceTo(21);
  assert.deepEqual(bridge.held(), ["b"], "held while the run is in progress");

  b = [task("b1", T0 + 24 * 60 * MIN, "succeeded")];
  await bridge.advanceTo(22);
  assert.deepEqual(bridge.held(), []);
  assert.deepEqual(
    bridge.store.scheduleWakes().map((row) => [row.scheduledTaskId, (row.nextRunAt - T0) / MIN]),
    [
      ["a1", 50],
      ["b1", 24 * 60],
    ],
    "the wake's last read is the next occurrence",
  );
  assert.strictEqual(bridge.nextTimer(), 50);
  assert.isTrue(bridge.lines.some((line) => line.startsWith("Waking b for scheduled task b1")));
  assert.isTrue(bridge.lines.includes("Let b sleep after holding it 120s for b1."));
});

it("holds a wake for the minimum time before deciding, then lets go when nothing runs", async () => {
  let a = [task("a1", T0 + 5 * MIN)];
  const bridge = setup({ a: () => a }, { minHoldMs: 20_000 });
  await bridge.start();
  // The task already left the list and no thread runs: T3 has not started the run yet.
  a = [];
  await bridge.advanceTo(5 + 19 / 60);
  assert.deepEqual(bridge.held(), ["a"], "held through the minimum");
  await bridge.advanceTo(5 + 20 / 60);
  assert.deepEqual(bridge.held(), []);
  assert.isTrue(bridge.lines.some((line) => line.startsWith("Let a sleep after holding it 20s")));
});

it("holds while a thread on the machine runs, after a one-time task leaves the list", async () => {
  let a = [{ ...task("a1", T0 + 5 * MIN), boundThreadId: "t1" }];
  let threads = [{ threadId: "t1", status: "idle" }];
  const bridge = setup({ a: () => a }, { minHoldMs: 20_000, threads: { a: () => threads } });
  await bridge.start();
  // Once fired, a one-time task is gone from the list, and its run is only queued.
  a = [];
  threads = [{ threadId: "t1", status: "queued" }];
  await bridge.advanceTo(5);
  assert.isTrue(
    bridge.lines.includes(
      "Waking a for scheduled task a1 (thread t1), due 2026-12-07T19:05:00.000Z.",
    ),
  );
  await bridge.advanceTo(6);
  assert.deepEqual(bridge.held(), ["a"], "held while the run is queued");
  threads = [
    { threadId: "t1", status: "running" },
    { threadId: "chat", status: "completed" },
  ];
  await bridge.advanceTo(8);
  assert.deepEqual(bridge.held(), ["a"], "held while the run is in progress");
  // Threads that finished, or wait on a person, do not hold the machine.
  threads = [
    { threadId: "t1", status: "completed" },
    { threadId: "chat", status: "waiting" },
  ];
  await bridge.advanceTo(9);
  assert.deepEqual(bridge.held(), []);
  assert.isTrue(
    bridge.lines.some(
      (line) =>
        line.startsWith("Let a sleep after holding it") &&
        line.endsWith("no longer listed, so ran once: a1."),
    ),
  );
  assert.strictEqual(bridge.nextTimer(), undefined);
});

it("lets go at the ceiling and does not wake for a task T3 did not run until its time changes", async () => {
  let a = [task("a1", T0 + 5 * MIN)];
  const bridge = setup({ a: () => a }, { maxHoldMs: 10 * MIN });
  await bridge.start();
  await bridge.advanceTo(5);
  assert.deepEqual(bridge.held(), ["a"]);
  await bridge.advanceTo(14);
  assert.deepEqual(bridge.held(), ["a"]);
  await bridge.advanceTo(15);
  assert.deepEqual(bridge.held(), [], "let go after the ceiling");
  assert.strictEqual(
    bridge.lines.filter((line) => line.includes("a1 on a is still due")).length,
    1,
  );
  assert.strictEqual(bridge.nextTimer(), undefined, "not woken for again at the same time");

  // A read with the same time keeps it skipped; a new time clears it.
  bridge.wakes.runEnded("a");
  await bridge.wakes.settled();
  assert.strictEqual(bridge.nextTimer(), undefined);
  a = [task("a1", T0 + 60 * MIN)];
  bridge.wakes.runEnded("a");
  await bridge.wakes.settled();
  assert.strictEqual(bridge.nextTimer(), 60);
});

it("retries a machine that does not answer with backoff, without holding up another", async () => {
  const down = () => {
    throw new Error("no answer");
  };
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  // `a` had a task due before it stopped answering.
  new BridgeStore(db).replaceScheduleWakes("a", [
    { scheduledTaskId: "a1", nextRunAt: T0 + 2 * MIN },
  ]);
  let b = [task("b1", T0 + 2 * MIN)];
  const bridge = setup({ a: down, b: () => b }, { db });
  await bridge.start();
  assert.isTrue(bridge.lines.some((line) => line.startsWith("Reading a's scheduled tasks failed")));

  b = [task("b1", T0 + 2 * MIN, "running")];
  await bridge.advanceTo(2);
  assert.sameMembers(bridge.held(), ["a", "b"], "a's failure does not stop b's wake");
  b = [task("b1", T0 + 120 * MIN, "succeeded")];
  // a fails three reads in a row, a minute apart, and is let go; b's run ends meanwhile.
  await bridge.advanceTo(4);
  assert.deepEqual(bridge.held(), []);
  assert.isTrue(bridge.lines.some((line) => line.startsWith("a did not answer while held")));

  // The next wake of `a` waits out a backoff that grows with each failure: the third in a row here.
  assert.strictEqual(bridge.nextTimer(), 8);
  const holdsBefore = bridge.holdCount();
  await bridge.advanceTo(4.5);
  assert.strictEqual(bridge.holdCount(), holdsBefore, "no wake during the backoff");
  const failures = () => bridge.lines.filter((line) => line.startsWith("a did not answer")).length;
  await bridge.advanceTo(30);
  const failuresBy30 = failures();
  await bridge.advanceTo(60);
  assert.isBelow(failures() - failuresBy30, failuresBy30, "fewer tries as the backoff grows");
  assert.strictEqual(
    bridge.store.scheduleWakes().find((row) => row.scheduledTaskId === "b1")?.nextRunAt,
    T0 + 120 * MIN,
  );
});

it("reads a machine's schedules again when a run the bridge followed there ends", async () => {
  let a: Array<ScheduledTaskState> = [];
  const bridge = setup({ a: () => a });
  await bridge.start();
  assert.strictEqual(bridge.nextTimer(), undefined);
  const reads = bridge.calls.length;

  bridge.wakes.runEnded(undefined);
  bridge.wakes.runEnded("not-a-machine");
  await bridge.wakes.settled();
  assert.strictEqual(bridge.calls.length, reads, "runs on other machines read nothing");

  // The chat scheduled a task during its run.
  a = [task("a1", T0 + 30 * MIN), { ...task("off", T0 + 10 * MIN), enabled: false }];
  bridge.wakes.runEnded("a");
  await bridge.wakes.settled();
  assert.deepEqual(bridge.calls.slice(reads), [
    "t3_project_list a",
    "list_scheduled_tasks a",
    "list_scheduled_tasks a",
  ]);
  assert.strictEqual(bridge.nextTimer(), 30, "a disabled task wakes nothing");
});

it("a restart wakes on the saved times before any machine answers", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const first = setup({ a: () => [task("a1", T0 + 15 * MIN)] }, { db });
  await first.start();
  first.wakes.stop();

  // The new bridge cannot read `a` yet, but holds it awake at the saved time.
  const restarted = setup(
    {
      a: () => {
        throw new Error("asleep");
      },
    },
    { db },
  );
  await restarted.start();
  assert.strictEqual(restarted.store.scheduleWakes()[0]?.nextRunAt, T0 + 15 * MIN);
  await restarted.advanceTo(15);
  assert.deepEqual(restarted.held(), ["a"]);
});
