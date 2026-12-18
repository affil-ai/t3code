// @effect-diagnostics globalTimers:off -- A plain Node app; it does not use Effect.
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Reports the PRs the bridge's confirmed Slack replies name to Office (`chatBridge:reportSlackReply`).
 * Office drops its own Slack event for such a reply when it beats the thread's binding report, so a
 * receipt (the PRs, never the text) is saved, sent after the bindings, and retried until taken.
 */
import * as NodeCrypto from "node:crypto";

import type { OutboundMessage } from "../platform.ts";
import type { Binding, SlackReplyReceipt } from "../store.ts";
import { realTimer, SLACK_KEY, type Timer } from "./threadChannels.ts";

/** The links Office's `extractPrLinks` reads. */
const PULL_REQUEST_LINK = /https:\/\/github\.com\/affil-ai\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
/** Office's `MAX_LINKS_PER_MESSAGE`. */
const MAX_PULL_REQUESTS = 25;
const MAX_REPO_LENGTH = 100;
/** `Bridge.mirror` copies a person's message to linked conversations under this identity. */
const MIRROR_PREFIX = "mirror:";
const BATCH = 20;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
/** As long as Office keeps the Slack requests the bridge hasn't taken. */
const KEEP_MS = 7 * 86_400_000;

/** `chatBridge:reportSlackReply`'s arguments, besides the service token. */
export type SlackReplyReport = {
  environmentId: string;
  threadId: string;
  slack: { channelId: string; threadTs: string };
  pullRequests: Array<{ repo: string; number: number }>;
};

/** `linked`, and `owned` by a producer chat or support case, are final; `unbound` is tried again. */
export type SlackReplyStatus = "linked" | "unbound" | "owned";

/** The affil-ai pull requests a reply links to, in order, without repeats, as Office reads them. */
export function pullRequestsIn(text: string): Array<{ repo: string; number: number }> {
  const found = new Map<string, { repo: string; number: number }>();
  for (const match of text.matchAll(PULL_REQUEST_LINK)) {
    const repo = match[1] ?? "";
    const number = Number(match[2]);
    if (repo.length > MAX_REPO_LENGTH || !Number.isSafeInteger(number) || number < 1) continue;
    found.set(`${repo}#${number}`, { repo, number });
    if (found.size === MAX_PULL_REQUESTS) break;
  }
  return [...found.values()];
}

export interface SlackReplyStore {
  binding(chatThreadKey: string): Binding | undefined;
  /** The linked machine a thread runs on; absent for one on the T3 server itself. */
  threadEnvironment?(threadId: string): string | undefined;
  addSlackReplyReceipt(receipt: SlackReplyReceipt): boolean;
  dueSlackReplyReceipts(
    now: number,
    limit: number,
  ): ReadonlyArray<SlackReplyReceipt & { readonly attempts: number }>;
  nextSlackReplyReceiptAt(): number | undefined;
  retrySlackReplyReceipt(key: string, attempts: number, retryAt: number): void;
  finishSlackReplyReceipt(key: string): void;
}

export interface SlackReplyReporterOptions {
  readonly store: SlackReplyStore;
  readonly send: (reply: SlackReplyReport) => Promise<{ readonly status: SlackReplyStatus }>;
  /** Reports the bindings saved so far, so Office knows a thread before its replies. */
  readonly reportBindings?: (() => Promise<unknown>) | undefined;
  /** The T3 environment, as in a task's `t3-thread://v2/<environmentId>/<threadId>` owner. */
  readonly environmentId: string;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  /** Defaults to `setTimeout`; tests pass their own. */
  readonly timer?: Timer;
}

export interface SlackReplyReporter {
  /** Saves a receipt for a post Slack confirmed, and reports it soon. Never throws. */
  posted(message: OutboundMessage): void;
  /** Reports the receipts due now. Resolves once done; never rejects. */
  sync(): Promise<{ readonly reported: number }>;
  stop(): void;
}

export function createSlackReplyReporter(options: SlackReplyReporterOptions): SlackReplyReporter {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? realTimer;
  let running: Promise<{ readonly reported: number }> | undefined;
  let again = false;
  let stopped = false;
  let pending: { readonly at: number; readonly handle: { cancel(): void } } | undefined;

  const schedule = (ms: number) => {
    if (stopped) return;
    const at = now() + ms;
    if (pending !== undefined && pending.at <= at) return;
    pending?.handle.cancel();
    pending = {
      at,
      handle: timer.set(() => {
        pending = undefined;
        return sync();
      }, ms),
    };
  };

  const report = async (
    receipt: SlackReplyReceipt & { readonly attempts: number },
  ): Promise<"taken" | "later" | "dropped"> => {
    const slack = SLACK_KEY.exec(receipt.chatThreadKey);
    const status =
      slack === null
        ? undefined
        : await options
            .send({
              environmentId: receipt.environmentId,
              threadId: receipt.threadId,
              slack: { channelId: slack[1]!, threadTs: slack[2]! },
              pullRequests: receipt.pullRequests.map(({ repo, number }) => ({ repo, number })),
            })
            .then(
              (result) => result.status,
              () => undefined,
            );
    if (status === "linked" || status === "owned") {
      options.store.finishSlackReplyReceipt(receipt.key);
      return "taken";
    }
    if (slack === null || now() - receipt.postedAt >= KEEP_MS) {
      options.store.finishSlackReplyReceipt(receipt.key);
      return "dropped";
    }
    const attempts = receipt.attempts + 1;
    const wait = Math.min(RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
    options.store.retrySlackReplyReceipt(receipt.key, attempts, now() + wait);
    return "later";
  };

  const once = async (): Promise<number> => {
    // Office links a reply only in a thread it knows is bound, so the bindings go first.
    await options.reportBindings?.().catch(() => undefined);
    const outcomes = { taken: 0, later: 0, dropped: 0 };
    for (;;) {
      const due = options.store.dueSlackReplyReceipts(now(), BATCH);
      for (const receipt of due) {
        if (stopped) break;
        outcomes[await report(receipt)] += 1;
      }
      if (stopped || due.length < BATCH) break;
    }
    if (outcomes.later > 0)
      options.log(
        `Office Slack replies: Office hasn't taken ${outcomes.later} receipt(s) yet; retrying later.`,
      );
    if (outcomes.dropped > 0)
      options.log(`Office Slack replies: dropped ${outcomes.dropped} receipt(s) after 7 days.`);
    return outcomes.taken;
  };

  const sync = (): Promise<{ readonly reported: number }> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let reported = 0;
      do {
        again = false;
        const taken = await once().catch(() => undefined);
        if (taken === undefined) {
          options.log("Office Slack replies: reading receipts failed; retrying later.");
          schedule(RETRY_MS);
          return { reported };
        }
        reported += taken;
      } while (again && !stopped);
      try {
        const next = options.store.nextSlackReplyReceiptAt();
        if (next !== undefined) schedule(Math.max(0, next - now()));
      } catch {
        schedule(RETRY_MS);
      }
      return { reported };
    })().finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    posted: (message) => {
      try {
        if (message.eventId?.startsWith(MIRROR_PREFIX) === true) return;
        if (!SLACK_KEY.test(message.chatThreadKey)) return;
        const pullRequests = pullRequestsIn(message.text);
        if (pullRequests.length === 0) return;
        const binding = options.store.binding(message.chatThreadKey);
        if (binding === undefined) return;
        const saved = options.store.addSlackReplyReceipt({
          // A post's identity covers all its recipients; each conversation gets its own receipt.
          key: `${message.eventId ?? NodeCrypto.randomUUID()} ${message.chatThreadKey}`,
          // A thread on a linked machine is owned by that machine's environment.
          environmentId:
            options.store.threadEnvironment?.(binding.threadId) ?? options.environmentId,
          threadId: binding.threadId,
          chatThreadKey: message.chatThreadKey,
          pullRequests,
          postedAt: now(),
        });
        if (saved) schedule(0);
      } catch {
        options.log("Office Slack replies: saving a receipt failed.");
      }
    },
    sync,
    stop: () => {
      stopped = true;
      pending?.handle.cancel();
      pending = undefined;
    },
  };
}
