/**
 * Machine pools: a route may name several linked machines, and each NEW chat starts on the
 * least loaded one that answers. A thread stays on the machine it started on (the store's
 * `thread_environment`), so a pool only ever decides where a conversation begins.
 */
import type { PoolMachine, ThreadRoute } from "./platform.ts";
import type { T3Tools } from "./t3Client.ts";

/** What `t3_environment_read` reports as `machine`; every field may be missing on an older T3. */
export interface MachineLoad {
  readonly cpuUsedPercent?: number | undefined;
  readonly memoryAvailableGb?: number | undefined;
  readonly memoryTotalGb?: number | undefined;
  readonly diskFreeGb?: number | undefined;
  readonly pressure?: Readonly<Record<string, string | undefined>> | undefined;
  /** Threads with a run under way there, subagents included; added by the bridge's own read. */
  readonly runningThreads?: number | undefined;
}

/** How long a start counts against its machine, before the machine's own load shows it. */
export const RECENT_START_MS = 120_000;
/** One recent start weighs as much as this share of a machine's CPU or memory. */
const RECENT_START_WEIGHT = 0.15;
/** So does each thread with a run under way: an agent that is thinking uses little CPU until it builds. */
const RUNNING_THREAD_WEIGHT = 0.1;
/** Statuses of a thread whose run is under way or about to be. */
const RUNNING_STATUSES = ["preparing", "queued", "starting", "running", "waiting"];
/** Below this much free disk a machine is the last choice: a worktree would not fit. */
export const MIN_DISK_FREE_GB = 5;
const LOAD_READ_TIMEOUT_MS = 8_000;

const PRESSURE_LEVELS: Readonly<Record<string, number>> = { none: 0, severe: 2, critical: 2 };

/** 0 when no resource is under pressure, 2 when one is severe, 1 for anything between. */
export function pressureLevel(load: MachineLoad): number {
  let worst = 0;
  for (const value of Object.values(load.pressure ?? {})) {
    if (value === undefined) continue;
    worst = Math.max(worst, PRESSURE_LEVELS[value] ?? 1);
  }
  if (load.diskFreeGb !== undefined && load.diskFreeGb < MIN_DISK_FREE_GB) worst = 2;
  return worst;
}

/**
 * The busier of CPU and memory, 0 (idle) to 1 (full), plus a share for each running thread
 * and for each start the machine's own numbers can't show yet.
 */
export function loadScore(load: MachineLoad, recentStarts: number): number {
  const cpu = Math.min(1, Math.max(0, (load.cpuUsedPercent ?? 0) / 100));
  const memory =
    load.memoryAvailableGb === undefined || !load.memoryTotalGb
      ? 0
      : Math.min(1, Math.max(0, 1 - load.memoryAvailableGb / load.memoryTotalGb));
  return (
    Math.max(cpu, memory) +
    (load.runningThreads ?? 0) * RUNNING_THREAD_WEIGHT +
    recentStarts * RECENT_START_WEIGHT
  );
}

/**
 * The member a new chat should start on: among those that answered, the lowest pressure
 * level, then the lowest load score, then the one started on least recently (so equal
 * machines take turns), then list order. Undefined when none answered.
 */
export function pickMachine(
  members: ReadonlyArray<PoolMachine>,
  loads: ReadonlyMap<string, MachineLoad | undefined>,
  recent: ReadonlyMap<string, ReadonlyArray<number>> = new Map(),
): PoolMachine | undefined {
  let best: { member: PoolMachine; level: number; score: number; last: number } | undefined;
  for (const member of members) {
    const load = loads.get(member.environmentId);
    if (load === undefined) continue;
    const starts = recent.get(member.environmentId) ?? [];
    const each = {
      member,
      level: pressureLevel(load),
      score: loadScore(load, starts.length),
      last: starts.length === 0 ? 0 : Math.max(...starts),
    };
    if (
      best === undefined ||
      each.level < best.level ||
      (each.level === best.level &&
        (each.score < best.score - 1e-9 ||
          (Math.abs(each.score - best.score) <= 1e-9 && each.last < best.last)))
    )
      best = each;
  }
  return best?.member;
}

const describeLoad = (load: MachineLoad | undefined): string => {
  if (load === undefined) return "no answer";
  const level = pressureLevel(load);
  return [
    `cpu ${Math.round(load.cpuUsedPercent ?? 0)}%`,
    load.runningThreads === undefined ? undefined : `${load.runningThreads} running`,
    load.memoryAvailableGb === undefined
      ? undefined
      : `${load.memoryAvailableGb} of ${load.memoryTotalGb ?? "?"} GB free`,
    level === 0 ? undefined : level === 2 ? "severe pressure" : "some pressure",
  ]
    .filter((part) => part !== undefined)
    .join(", ");
};

export class MachinePools {
  private readonly t3: T3Tools;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** When this bridge last started chats on each machine; in memory only. */
  private readonly recent = new Map<string, Array<number>>();

  constructor(options: {
    /**
     * A client of its own: a read that times out makes `T3Client` open a new session, which
     * would end every call in flight on a client shared with the bridge's threads.
     */
    readonly t3: T3Tools;
    readonly log?: (line: string) => void;
    readonly now?: () => number;
  }) {
    this.t3 = options.t3;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  private async read(environmentId: string): Promise<MachineLoad | undefined> {
    try {
      const [environment, running] = await Promise.all([
        this.t3.call<{ machine?: MachineLoad }>(
          "t3_environment_read",
          { environmentId },
          { timeoutMs: LOAD_READ_TIMEOUT_MS },
        ),
        // How many threads have a run under way; a machine that can't say still takes chats.
        this.t3
          .call<{ total?: number; threads?: ReadonlyArray<unknown> }>(
            "t3_thread_list",
            {
              allProjects: true,
              includeSubagents: true,
              statuses: RUNNING_STATUSES,
              limit: 1,
              environmentId,
            },
            { timeoutMs: LOAD_READ_TIMEOUT_MS, environmentId },
          )
          .then((page) => page.total ?? page.threads?.length)
          .catch(() => undefined),
      ]);
      return {
        ...environment.machine,
        ...(running === undefined ? {} : { runningThreads: running }),
      };
    } catch {
      return undefined;
    }
  }

  private recentStarts(): Map<string, Array<number>> {
    const since = this.now() - RECENT_START_MS;
    for (const [environmentId, starts] of this.recent) {
      const kept = starts.filter((at) => at > since);
      if (kept.length === 0) this.recent.delete(environmentId);
      else this.recent.set(environmentId, kept);
    }
    return this.recent;
  }

  /**
   * The route with one pool member chosen for a new chat. A route without a pool comes back
   * as it is. When no member answers the first is returned, and the launch's own retries
   * apply. The caller saves the choice with the message (`Bridge.launchRoute`), so this is
   * asked once per chat.
   */
  async place(route: ThreadRoute, eventId: string): Promise<ThreadRoute> {
    const members = route.pool;
    if (members === undefined || members.length === 0) return route;
    const { pool: _pool, ...rest } = route;
    const on = (member: PoolMachine): ThreadRoute => ({
      ...rest,
      projectId: member.projectId,
      environmentId: member.environmentId,
    });
    if (members.length === 1) return on(members[0]!);
    const loads = new Map<string, MachineLoad | undefined>(
      await Promise.all(
        members.map(
          async (member) => [member.environmentId, await this.read(member.environmentId)] as const,
        ),
      ),
    );
    // Starts made while the reads were out count too.
    const picked = pickMachine(members, loads, this.recentStarts());
    const summary = members
      .map((member) => `${member.environmentId} ${describeLoad(loads.get(member.environmentId))}`)
      .join("; ");
    if (picked === undefined) {
      this.log(`${eventId}: no machine in its pool answered (${summary}); trying the first.`);
      return on(members[0]!);
    }
    this.recent.set(picked.environmentId, [
      ...(this.recent.get(picked.environmentId) ?? []),
      this.now(),
    ]);
    this.log(`${eventId}: placed on ${picked.environmentId} (${summary}).`);
    return on(picked);
  }
}
