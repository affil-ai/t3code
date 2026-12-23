import type { BridgeStore } from "./store.ts";

/** Threads automated work may keep busy at once. People's messages never wait for one. */
export const BACKGROUND_LIMIT = 8;
/** A run still going after this stops counting, so long runs never stop the queue. */
export const BACKGROUND_LEASE_MS = 5 * 60_000;
/** How often a held message looks for a free slot. */
export const BACKGROUND_POLL_MS = 15_000;

/** Threads whose automated run counts, with when each stops counting; kept across restarts. */
const LEASES_KEY = "background_leases";

type Leases = ReadonlyArray<readonly [threadId: string, until: number]>;

/**
 * Bounds the automated work handed to T3, so a backlog starts a few threads at a time. A slot
 * is held through the handoff, then by the thread until its run's answer is settled or its
 * lease lapses. Messages that find none stay in the bridge's inbox, and go oldest first.
 */
export class BackgroundSlots {
  /** Handoffs under way, by event id, with when each stops counting. */
  private readonly handing = new Map<string, number>();
  /** Held messages in the order they were first held, with when each last looked. */
  private readonly waiting = new Map<string, number>();
  private readonly store: BridgeStore;
  private readonly now: () => number;

  constructor(store: BridgeStore, now: () => number) {
    this.store = store;
    this.now = now;
  }

  private leases(): Leases {
    const saved = JSON.parse(this.store.meta(LEASES_KEY) ?? "[]") as Leases;
    return saved.filter(
      ([threadId, until]) => until > this.now() && this.store.owesThread(threadId),
    );
  }

  /** Takes a slot for the message's handoff. `past` goes over the limit: a person waits behind it. */
  take(eventId: string, past: boolean): boolean {
    const now = this.now();
    // One that stopped looking, such as behind another message's retry, holds no one back.
    for (const [id, seen] of this.waiting)
      if (now - seen > 2 * BACKGROUND_POLL_MS) this.waiting.delete(id);
    for (const [id, until] of this.handing) if (until <= now) this.handing.delete(id);
    const free = BACKGROUND_LIMIT - this.handing.size - this.leases().length;
    const ahead = [...this.waiting.keys()].indexOf(eventId);
    if (!past && free <= (ahead === -1 ? this.waiting.size : ahead)) {
      this.waiting.set(eventId, now);
      return false;
    }
    this.waiting.delete(eventId);
    this.handing.set(eventId, now + BACKGROUND_LEASE_MS);
    return true;
  }

  /** Ends the message's handoff; the thread it reached, if any, keeps the slot. */
  handed(eventId: string, threadId: string | undefined): void {
    this.handing.delete(eventId);
    if (threadId === undefined) return;
    this.store.setMeta(
      LEASES_KEY,
      JSON.stringify([
        ...this.leases().filter(([each]) => each !== threadId),
        [threadId, this.now() + BACKGROUND_LEASE_MS],
      ]),
    );
  }
}
