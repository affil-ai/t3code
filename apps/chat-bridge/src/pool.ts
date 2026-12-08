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
}

/** How long a start counts against its machine, before the machine's own load shows it. */
export const RECENT_START_MS = 120_000;
/** One recent start weighs as much as this share of a machine's CPU or memory. */
const RECENT_START_WEIGHT = 0.15;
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

/** The busier of CPU and memory, 0 (idle) to 1 (full), plus the starts the load can't show yet. */
export function loadScore(load: MachineLoad, recentStarts: number): number {
  const cpu = Math.min(1, Math.max(0, (load.cpuUsedPercent ?? 0) / 100));
  const memory =
    load.memoryAvailableGb === undefined || !load.memoryTotalGb
      ? 0
      : Math.min(1, Math.max(0, 1 - load.memoryAvailableGb / load.memoryTotalGb));
  return Math.max(cpu, memory) + recentStarts * RECENT_START_WEIGHT;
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
    load.memoryAvailableGb === undefined
      ? undefined
      : `${load.memoryAvailableGb} of ${load.memoryTotalGb ?? "?"} GB free`,
    level === 0 ? undefined : level === 2 ? "severe pressure" : "some pressure",
  ]
    .filter((part) => part !== undefined)
    .join(", ");
};

/** Where placements are remembered, so a retried hand-off returns to the same machine. */
export interface PlacementStore {
  meta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
}

export class MachinePools {
  private readonly t3: T3Tools;
  private readonly store: PlacementStore;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** When this bridge last started chats on each machine; in memory only. */
  private readonly recent = new Map<string, Array<number>>();

  constructor(options: {
    readonly t3: T3Tools;
    readonly store: PlacementStore;
    readonly log?: (line: string) => void;
    readonly now?: () => number;
  }) {
    this.t3 = options.t3;
    this.store = options.store;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  private async read(environmentId: string): Promise<MachineLoad | undefined> {
    try {
      const result = await this.t3.call<{ machine?: MachineLoad }>(
        "t3_environment_read",
        { environmentId },
        { timeoutMs: LOAD_READ_TIMEOUT_MS },
      );
      return result.machine ?? {};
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
   * The route with one pool member chosen for the chat `eventId` starts. A route without a
   * pool comes back as it is. The choice is saved under the event, so a hand-off that is
   * retried (or resumed after a restart) goes to the same machine and T3's retry key returns
   * the thread the first try made; it moves only when that machine no longer answers. When
   * no member answers, the saved or first member is returned and the launch's own retries apply.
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
    const key = `launch_machine:${eventId}`;
    const savedId = this.store.meta(key);
    const saved = members.find((member) => member.environmentId === savedId);
    const loads = new Map<string, MachineLoad | undefined>(
      await Promise.all(
        members.map(
          async (member) => [member.environmentId, await this.read(member.environmentId)] as const,
        ),
      ),
    );
    if (saved !== undefined && loads.get(saved.environmentId) !== undefined) return on(saved);
    const picked = pickMachine(members, loads, this.recentStarts());
    const summary = members
      .map((member) => `${member.environmentId} ${describeLoad(loads.get(member.environmentId))}`)
      .join("; ");
    if (picked === undefined) {
      this.log(`${eventId}: no machine in its pool answered (${summary}).`);
      return on(saved ?? members[0]!);
    }
    this.store.setMeta(key, picked.environmentId);
    this.recent.set(picked.environmentId, [
      ...(this.recent.get(picked.environmentId) ?? []),
      this.now(),
    ]);
    this.log(
      `${eventId}: placed on ${picked.environmentId}${saved === undefined ? "" : `, moved from ${saved.environmentId}`} (${summary}).`,
    );
    return on(picked);
  }
}
