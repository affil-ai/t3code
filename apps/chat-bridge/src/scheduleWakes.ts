// @effect-diagnostics globalTimers:off globalDate:off -- A plain Node app; it does not use Effect.
/**
 * A sleeping Sprite's timers do not fire, and T3 finishes an overdue scheduled task only while
 * the machine is held awake. So the bridge holds a machine from a task's due time until nothing
 * runs or is overdue, up to a ceiling. T3 stays the scheduler; the bridge only caches due times.
 */
import type { ScheduleWake } from "./store.ts";
import type { T3Tools } from "./t3Client.ts";

/** A task as `list_scheduled_tasks` returns it, with only what waking needs. */
export interface ScheduledTaskState {
  readonly scheduledTaskId: string;
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunStatus: string;
  readonly boundThreadId?: string | null | undefined;
}

/** Thread statuses that mean a run is under way or about to start. `waiting` (on a person) is not. */
const ACTIVE_THREAD_STATUSES = ["preparing", "queued", "starting", "running"];

export interface ScheduleWakeStore {
  scheduleWakes(): Array<ScheduleWake>;
  replaceScheduleWakes(
    environmentId: string,
    tasks: ReadonlyArray<{ readonly scheduledTaskId: string; readonly nextRunAt: number }>,
  ): void;
  skipScheduleWake(environmentId: string, scheduledTaskId: string, nextRunAt: number): void;
}

/** Runs `run` after `ms`; returns a cancel. */
export type WakeTimer = (ms: number, run: () => void) => () => void;

export const DEFAULT_MAX_HOLD_MS = 30 * 60_000;
/** A wake holds at least this long before deciding, so T3 can start the due run. */
export const DEFAULT_MIN_HOLD_MS = 20_000;
const RECHECK_MS = 30_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** Reads in a row a wake may fail before the machine counts as not answering. */
const WAKE_READ_ATTEMPTS = 3;
/** A hold that ends sooner than this did not hold; the next waits. */
const SHORT_HOLD_MS = 1_000;
/** Node's timers overflow past about 24.8 days. */
const MAX_TIMER_MS = 24 * 60 * 60_000;

interface Wake {
  readonly started: number;
  readonly controller: AbortController;
  /** The tasks due at the wake. A one-time task leaves the list once it fires; its run is a thread. */
  readonly due: ReadonlyArray<{
    readonly scheduledTaskId: string;
    readonly boundThreadId?: string | null | undefined;
  }>;
  tasks: ReadonlyArray<ScheduledTaskState> | undefined;
  /** Threads on the machine with a run under way at the last read. */
  activeThreads: ReadonlyArray<string>;
  misses: number;
  holdFailures: number;
}

interface MachineState {
  wake: Wake | undefined;
  refreshing: Promise<void> | undefined;
  /** Failed reads in a row, for the backoff. */
  failures: number;
  /** No wake before this, in epoch ms, after the machine failed to answer. */
  retryAt: number;
  /** When a failed refresh is tried again, in epoch ms. */
  refreshAt: number | undefined;
  /** The tasks as last read, by id, for their bound threads. */
  lastTasks: Map<string, ScheduledTaskState>;
}

export const realWakeTimer: WakeTimer = (ms, run) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

export class ScheduleWakes {
  private readonly store: ScheduleWakeStore;
  private readonly t3: T3Tools;
  private readonly hold: (environmentId: string, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: WakeTimer;
  private readonly log: (line: string) => void;
  private readonly maxHoldMs: number;
  private readonly minHoldMs: number;
  private readonly recheckMs: number;
  private readonly machines = new Map<string, MachineState>();
  private readonly inflight = new Set<Promise<void>>();
  private cancelTimer: (() => void) | undefined;
  private stopped = false;

  constructor(options: {
    readonly store: ScheduleWakeStore;
    readonly t3: T3Tools;
    /** The linked machines to wake, by environment id. */
    readonly environmentIds: ReadonlyArray<string>;
    /** Holds the machine awake until the hold ends or `signal` aborts. */
    readonly hold: (environmentId: string, signal: AbortSignal) => Promise<void>;
    readonly now?: () => number;
    readonly setTimer?: WakeTimer;
    readonly log?: (line: string) => void;
    readonly maxHoldMs?: number;
    readonly minHoldMs?: number;
    readonly recheckMs?: number;
  }) {
    this.store = options.store;
    this.t3 = options.t3;
    this.hold = options.hold;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? realWakeTimer;
    this.log = options.log ?? (() => {});
    this.maxHoldMs = options.maxHoldMs ?? DEFAULT_MAX_HOLD_MS;
    this.minHoldMs = options.minHoldMs ?? DEFAULT_MIN_HOLD_MS;
    this.recheckMs = options.recheckMs ?? RECHECK_MS;
    for (const environmentId of options.environmentIds)
      this.machines.set(environmentId, {
        wake: undefined,
        refreshing: undefined,
        failures: 0,
        retryAt: 0,
        refreshAt: undefined,
        lastTasks: new Map(),
      });
  }

  /** Arms the saved due times, then reads every machine again in the background. */
  start(): void {
    this.arm();
    for (const environmentId of this.machines.keys()) void this.refresh(environmentId);
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    for (const machine of this.machines.values()) machine.wake?.controller.abort();
  }

  /** A run the bridge followed on this machine ended; it may have changed the schedules. */
  runEnded(environmentId: string | undefined): void {
    if (environmentId === undefined || !this.machines.has(environmentId)) return;
    void this.refresh(environmentId);
  }

  /** Resolves once no read or wake step is in progress; for tests. */
  async settled(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled(this.inflight);
  }

  private track(work: Promise<void>): Promise<void> {
    this.inflight.add(work);
    void work.finally(() => this.inflight.delete(work));
    return work;
  }

  private refresh(environmentId: string): Promise<void> {
    const machine = this.machines.get(environmentId)!;
    if (this.stopped || machine.wake !== undefined) return Promise.resolve();
    machine.refreshing ??= this.track(
      (async () => {
        machine.refreshAt = undefined;
        try {
          this.save(environmentId, await this.readTasks(environmentId));
          machine.failures = 0;
        } catch (error) {
          // Only a failed wake delays the next wake: a wake is what rouses a slow machine.
          const wait = this.backoff(machine);
          machine.refreshAt = this.now() + wait;
          this.log(
            `Reading ${environmentId}'s scheduled tasks failed (${String(error)}); trying again in ${Math.round(wait / 1000)}s.`,
          );
        } finally {
          machine.refreshing = undefined;
          this.arm();
        }
      })(),
    );
    return machine.refreshing;
  }

  /** Counts a failure and returns how long to wait before the next try. */
  private backoff(machine: MachineState): number {
    machine.failures += 1;
    return Math.min(RETRY_BASE_MS * 2 ** (machine.failures - 1), RETRY_MAX_MS);
  }

  /** Every task on the machine, across its projects. */
  private async readTasks(environmentId: string): Promise<Array<ScheduledTaskState>> {
    const projectIds: Array<string> = [];
    let cursor: number | null | undefined;
    do {
      const page: { projects: Array<{ id: string }>; nextCursor?: number | null } =
        await this.t3.call(
          "t3_project_list",
          cursor === undefined || cursor === null ? {} : { cursor },
          { environmentId },
        );
      for (const project of page.projects) projectIds.push(project.id);
      cursor = page.nextCursor;
    } while (cursor !== undefined && cursor !== null);
    const lists = await Promise.all(
      projectIds.map((projectId) =>
        this.t3.call<{ tasks: Array<ScheduledTaskState> }>("list_scheduled_tasks", {
          environmentId,
          projectId,
        }),
      ),
    );
    const byId = new Map<string, ScheduledTaskState>();
    for (const list of lists) for (const task of list.tasks) byId.set(task.scheduledTaskId, task);
    return [...byId.values()];
  }

  /** Threads on the machine, in any project and subagents included, with a run under way. */
  private async readActiveThreads(environmentId: string): Promise<Array<string>> {
    const page = await this.t3.call<{ threads: Array<{ threadId: string; status: string }> }>(
      "t3_thread_list",
      { allProjects: true, includeSubagents: true, statuses: ACTIVE_THREAD_STATUSES, limit: 10 },
      { environmentId },
    );
    return page.threads
      .filter((thread) => ACTIVE_THREAD_STATUSES.includes(thread.status))
      .map((thread) => thread.threadId);
  }

  private save(environmentId: string, tasks: ReadonlyArray<ScheduledTaskState>): void {
    this.machines.get(environmentId)!.lastTasks = new Map(
      tasks.map((task) => [task.scheduledTaskId, task]),
    );
    this.store.replaceScheduleWakes(
      environmentId,
      tasks.flatMap((task) => {
        const nextRunAt = task.enabled && task.nextRunAt ? Date.parse(task.nextRunAt) : Number.NaN;
        return Number.isNaN(nextRunAt)
          ? []
          : [{ scheduledTaskId: task.scheduledTaskId, nextRunAt }];
      }),
    );
  }

  private savedByMachine(): Map<string, Array<ScheduleWake>> {
    const saved = new Map<string, Array<ScheduleWake>>();
    for (const row of this.store.scheduleWakes()) {
      if (!this.machines.has(row.environmentId)) continue;
      const rows = saved.get(row.environmentId) ?? [];
      rows.push(row);
      saved.set(row.environmentId, rows);
    }
    return saved;
  }

  /** Sets the one timer to the earliest wake or retried read across machines. */
  private arm(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.stopped) return;
    const saved = this.savedByMachine();
    let next = Number.POSITIVE_INFINITY;
    for (const [environmentId, machine] of this.machines) {
      if (machine.wake !== undefined) continue;
      if (machine.refreshAt !== undefined) next = Math.min(next, machine.refreshAt);
      for (const row of saved.get(environmentId) ?? [])
        if (!row.skipped) next = Math.min(next, Math.max(row.nextRunAt, machine.retryAt));
    }
    if (next === Number.POSITIVE_INFINITY) return;
    const ms = Math.min(Math.max(next - this.now(), 0), MAX_TIMER_MS);
    this.cancelTimer = this.setTimer(ms, () => {
      this.cancelTimer = undefined;
      this.fire();
    });
  }

  private fire(): void {
    if (this.stopped) return;
    const now = this.now();
    const saved = this.savedByMachine();
    for (const [environmentId, machine] of this.machines) {
      if (machine.wake !== undefined) continue;
      if (machine.refreshAt !== undefined && machine.refreshAt <= now) {
        void this.refresh(environmentId);
        continue;
      }
      if (machine.retryAt > now) continue;
      const due = (saved.get(environmentId) ?? []).filter(
        (row) => !row.skipped && row.nextRunAt <= now,
      );
      if (due.length > 0) this.startWake(environmentId, due);
    }
    this.arm();
  }

  private startWake(environmentId: string, due: ReadonlyArray<ScheduleWake>): void {
    const machine = this.machines.get(environmentId)!;
    const wake: Wake = {
      started: this.now(),
      controller: new AbortController(),
      due: due.map((row) => ({
        scheduledTaskId: row.scheduledTaskId,
        boundThreadId: machine.lastTasks.get(row.scheduledTaskId)?.boundThreadId,
      })),
      tasks: undefined,
      activeThreads: [],
      misses: 0,
      holdFailures: 0,
    };
    machine.wake = wake;
    this.log(
      `Waking ${environmentId} for scheduled task ${this.describe(wake)}, due ${new Date(Math.min(...due.map((row) => row.nextRunAt))).toISOString()}.`,
    );
    this.keepHolding(environmentId, wake);
    // T3 queues the run when the machine wakes but marks it running only later; deciding at once let go too early.
    const cancel = this.setTimer(Math.min(this.minHoldMs, this.maxHoldMs), () => {
      void this.track(this.checkWake(environmentId, wake));
    });
    wake.controller.signal.addEventListener("abort", cancel, { once: true });
  }

  private describe(wake: Wake): string {
    return wake.due
      .map((task) =>
        task.boundThreadId
          ? `${task.scheduledTaskId} (thread ${task.boundThreadId})`
          : task.scheduledTaskId,
      )
      .join(", ");
  }

  /** Holds the machine, asking again each time a hold ends, until the wake is over. */
  private keepHolding(environmentId: string, wake: Wake): void {
    const signal = wake.controller.signal;
    if (signal.aborted || this.stopped) return;
    const began = this.now();
    void this.hold(environmentId, signal).then(
      () => {
        if (signal.aborted) return;
        if (this.now() - began >= SHORT_HOLD_MS) {
          wake.holdFailures = 0;
          this.keepHolding(environmentId, wake);
        } else this.holdAgainLater(environmentId, wake, "it ended at once");
      },
      (error: unknown) => {
        if (!signal.aborted) this.holdAgainLater(environmentId, wake, String(error));
      },
    );
  }

  private holdAgainLater(environmentId: string, wake: Wake, why: string): void {
    wake.holdFailures += 1;
    if (wake.holdFailures === 1) this.log(`Holding ${environmentId} awake failed: ${why}.`);
    const wait = Math.min(5_000 * 2 ** (wake.holdFailures - 1), 60_000);
    const cancel = this.setTimer(wait, () => this.keepHolding(environmentId, wake));
    wake.controller.signal.addEventListener("abort", cancel, { once: true });
  }

  /** The machine's skipped tasks, as `<task id> <run time>`. */
  private skipped(environmentId: string): Set<string> {
    return new Set(
      this.store
        .scheduleWakes()
        .filter((row) => row.environmentId === environmentId && row.skipped)
        .map((row) => `${row.scheduledTaskId} ${row.nextRunAt}`),
    );
  }

  /** Busy while a task runs, or one not skipped is past due. */
  private busy(environmentId: string, tasks: ReadonlyArray<ScheduledTaskState>): boolean {
    const now = this.now();
    const skipped = this.skipped(environmentId);
    return tasks.some((task) => {
      if (task.lastRunStatus === "running") return true;
      if (!task.enabled || !task.nextRunAt) return false;
      const at = Date.parse(task.nextRunAt);
      return at <= now && !skipped.has(`${task.scheduledTaskId} ${at}`);
    });
  }

  private async checkWake(environmentId: string, wake: Wake): Promise<void> {
    if (this.stopped || wake.controller.signal.aborted) return;
    try {
      const [tasks, activeThreads] = await Promise.all([
        this.readTasks(environmentId),
        this.readActiveThreads(environmentId),
      ]);
      wake.tasks = tasks;
      wake.activeThreads = activeThreads;
      wake.misses = 0;
    } catch (error) {
      wake.misses += 1;
      this.log(`Reading ${environmentId}'s scheduled tasks during a wake failed: ${String(error)}`);
      if (wake.misses >= WAKE_READ_ATTEMPTS) return this.endWake(environmentId, wake, "no answer");
    }
    if (this.stopped) return;
    if (
      wake.tasks !== undefined &&
      wake.misses === 0 &&
      wake.activeThreads.length === 0 &&
      !this.busy(environmentId, wake.tasks)
    )
      return this.endWake(environmentId, wake, "done");
    const left = wake.started + this.maxHoldMs - this.now();
    if (left <= 0) return this.endWake(environmentId, wake, "ceiling");
    const cancel = this.setTimer(Math.min(this.recheckMs, left), () => {
      void this.track(this.checkWake(environmentId, wake));
    });
    wake.controller.signal.addEventListener("abort", cancel, { once: true });
  }

  private endWake(environmentId: string, wake: Wake, outcome: "done" | "ceiling" | "no answer") {
    const machine = this.machines.get(environmentId)!;
    wake.controller.abort();
    machine.wake = undefined;
    const held = Math.round((this.now() - wake.started) / 1000);
    if (outcome === "no answer" || wake.tasks === undefined) {
      const wait = this.backoff(machine);
      machine.retryAt = this.now() + wait;
      this.log(
        `${environmentId} did not answer while held ${held}s for ${this.describe(wake)}; trying again in ${Math.round(wait / 1000)}s.`,
      );
    } else {
      machine.failures = 0;
      machine.retryAt = 0;
      this.save(environmentId, wake.tasks);
      if (outcome === "ceiling") {
        const now = this.now();
        const skipped = this.skipped(environmentId);
        for (const task of wake.tasks) {
          const at = task.enabled && task.nextRunAt ? Date.parse(task.nextRunAt) : Number.NaN;
          if (Number.isNaN(at) || at > now || skipped.has(`${task.scheduledTaskId} ${at}`))
            continue;
          this.store.skipScheduleWake(environmentId, task.scheduledTaskId, at);
          this.log(
            `Scheduled task ${task.scheduledTaskId} on ${environmentId} is still due at ${new Date(at).toISOString()} after a ${held}s hold; not waking for it again until its next run time changes.`,
          );
        }
      }
      const listed = new Set(wake.tasks.map((task) => task.scheduledTaskId));
      const gone = wake.due.filter((task) => !listed.has(task.scheduledTaskId));
      this.log(
        `Let ${environmentId} sleep after holding it ${held}s for ${this.describe(wake)}${outcome === "ceiling" ? ` (hit the ceiling; threads still running: ${wake.activeThreads.join(", ") || "none"})` : ""}${gone.length > 0 ? `; no longer listed, so ran once: ${gone.map((task) => task.scheduledTaskId).join(", ")}` : ""}.`,
      );
    }
    this.arm();
  }
}
