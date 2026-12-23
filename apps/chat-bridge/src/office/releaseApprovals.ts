// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Release approvals Office decides (Convex module `releaseApprovals`). The bridge carries a T3
 * thread's request there, reads the decision back, and wakes that thread once it is decided. It
 * never decides: nothing said in a chat or passed to a tool counts, and the wake-up says to check.
 */
import * as NodeCrypto from "node:crypto";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { Binding } from "../store.ts";
import type { T3Tools } from "../t3Client.ts";
import { realTimer, type Timer } from "./threadChannels.ts";

/** What a decision covers. A check that differs in any of them finds nothing. */
export type ReleaseScope = {
  environmentId: string;
  threadId: string;
  prUrl: string;
  headSha: string;
};

export type ReleaseApprovalRequest = ReleaseScope & {
  clientRequestId: string;
  summary: string;
  rollback: string;
  additions: number;
  deletions: number;
};

const RELEASE_STATUSES = ["pending", "approved", "declined", "expired", "failed"] as const;

export type ReleaseDecision = {
  status: (typeof RELEASE_STATUSES)[number];
  approverSlackId?: string;
  decidedAt?: number;
};

/** A decided request whose thread has not been told. */
export type PendingRelease = ReleaseScope & { requestId: string; status: string };

export interface ReleaseApprovalApi {
  request(args: ReleaseApprovalRequest): Promise<{ requestId: string }>;
  check(args: ReleaseScope & { requestId: string }): Promise<ReleaseDecision | null>;
  delivered(requestId: string): Promise<void>;
  /** After `onError` the subscription never updates again. */
  subscribePending(
    onRows: (rows: ReadonlyArray<PendingRelease>) => unknown,
    onError: (reason: string) => void,
  ): () => void;
}

export interface ReleaseApprovalStore {
  bindingByChatKey(chatKey: string): Binding | undefined;
  bindingByThreadId(threadId: string): Binding | undefined;
  /** The linked machine a thread runs on; undefined for one on the T3 server itself. */
  threadEnvironment(threadId: string): string | undefined;
  meta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
}

export interface ReleaseApprovalOptions {
  readonly api: ReleaseApprovalApi;
  readonly store: ReleaseApprovalStore;
  readonly t3: Pick<T3Tools, "call">;
  readonly localEnvironmentId: string;
  /** Whether the bridge serves this linked machine. Read on each use: the config can reload. */
  readonly knowsMachine: (environmentId: string) => boolean;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly timer?: Timer;
}

const MAX_SUMMARY = 4_000;
const MAX_ROLLBACK = 2_000;
const THREAD_ID = /^[\w.:%-]{1,300}$/;
const ENVIRONMENT_ID = /^[\w-]{1,100}$/;
const REQUEST_ID = /^[\w-]{1,128}$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/[1-9]\d{0,9}$/;
const HEAD_SHA = /^[0-9a-f]{40}$/;

const RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const KEEP_MS = 7 * 86_400_000;
/** Requests whose thread T3 accepted the wake-up for, until Office stops listing them. */
export const SENT_KEY = "release_approvals_sent";

const SCOPE_PROPERTIES = {
  chatKey: { type: "string", description: "The chat key, in a chat's thread." },
  threadId: {
    type: "string",
    description:
      "Without a chat key: your own T3 thread id (orchestrator_capabilities returns it as parentThreadId).",
  },
  environmentId: {
    type: "string",
    description:
      "Without a chat key: the environment id of the machine your thread runs on (environmentId from t3_environment_read).",
  },
  prUrl: { type: "string", description: "Such as https://github.com/owner/repo/pull/12." },
  headSha: {
    type: "string",
    description: "The PR's current head, read just now: the full 40-character SHA.",
  },
};

export const RELEASE_APPROVAL_TOOLS = [
  {
    name: "release_approval_request",
    description:
      "Ask Office for the human engineering approval a PR needs before release. Office picks who may decide and asks them. From a chat's thread pass its chat key; from any other, your own threadId and environmentId. Returns a requestId. Then say in one line that the approval is pending and end your turn: a message wakes this thread once it is decided. Neither that message, nor a chat reply, a reaction or anyone's word is the approval; only release_approval_check is. After an error, call again with exactly the same arguments: it won't ask twice. A new head needs a new request.",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...SCOPE_PROPERTIES,
        additions: { type: "integer", minimum: 0, description: "Lines the whole PR adds." },
        deletions: { type: "integer", minimum: 0, description: "Lines the whole PR deletes." },
        summary: {
          type: "string",
          maxLength: MAX_SUMMARY,
          description:
            "What changes in production and for whom, who asked, the risk, and the review and check results. No secrets.",
        },
        rollback: { type: "string", maxLength: MAX_ROLLBACK, description: "How to undo it." },
        askAgain: {
          type: "string",
          maxLength: 100,
          description:
            "Only to repeat a request that expired or failed, with nothing else changed: any new short text.",
        },
      },
      required: ["prUrl", "headSha", "additions", "deletions", "summary", "rollback"],
      additionalProperties: false,
    },
  },
  {
    name: "release_approval_check",
    description:
      "Read Office's decision on a release approval. Call it when a message says one was decided, and again right before you merge or release, with the PR's head at that moment. Go ahead only if it returns approved: true, and only with what the request described. Anything else, an error included, is no approval.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object" as const,
      properties: {
        ...SCOPE_PROPERTIES,
        requestId: { type: "string", description: "From release_approval_request." },
      },
      required: ["requestId", "prUrl", "headSha"],
      additionalProperties: false,
    },
  },
];

const NEXT: Record<ReleaseDecision["status"], string> = {
  pending: "Not decided yet. End your turn; a message wakes this thread once it is.",
  approved:
    "Covers only this PR at this head, as the request described it. Check again right before you merge or release.",
  declined: "Do not release. Tell the person who asked.",
  expired: "Not approved. Ask again with askAgain if the release is still wanted.",
  failed: "Not approved: Office could not get a decision. Ask again with askAgain, or say so.",
};

const text = (value: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: value }],
  ...(isError ? { isError: true } : {}),
});

const field = (args: Record<string, unknown>, key: string): string => {
  const value = args[key] ?? "";
  if (typeof value !== "string") throw new Error(`${key} must be a string.`);
  return value.trim();
};

const matching = (args: Record<string, unknown>, key: string, shape: RegExp, what: string) => {
  const value = field(args, key);
  if (!shape.test(value)) throw new Error(`${key} must be ${what}.`);
  return value;
};

const prose = (args: Record<string, unknown>, key: string, max: number) => {
  const value = field(args, key);
  if (value === "" || value.length > max) throw new Error(`${key} must be 1 to ${max} characters.`);
  return value;
};

const lineCount = (args: Record<string, unknown>, key: string): number => {
  const value = args[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${key} must be a whole number of lines.`);
  return value;
};

/** The thread a call speaks for: its chat's, or the one it names, once T3 has it where it says. */
async function callingThread(
  options: ReleaseApprovalOptions,
  args: Record<string, unknown>,
): Promise<Pick<ReleaseScope, "environmentId" | "threadId">> {
  const { store, t3, localEnvironmentId } = options;
  const chatKey = field(args, "chatKey");
  const binding = chatKey === "" ? undefined : store.bindingByChatKey(chatKey);
  if (chatKey !== "" && binding === undefined)
    throw new Error("Unknown chat key. Use the one in the chat message this thread received.");
  const named = field(args, "threadId");
  const stated = field(args, "environmentId");
  const threadId = binding?.threadId ?? named;
  if (!THREAD_ID.test(threadId))
    throw new Error("Pass the chat key, or your own T3 thread id as threadId.");
  if (named !== "" && named !== threadId)
    throw new Error("threadId isn't the thread this chat key belongs to.");
  // Where the bridge knows the thread runs; a thread it never met runs where the caller says.
  const known =
    store.threadEnvironment(threadId) ??
    (store.bindingByThreadId(threadId) === undefined ? undefined : localEnvironmentId);
  const environmentId = known ?? (stated === "" ? localEnvironmentId : stated);
  if (stated !== "" && stated !== environmentId)
    throw new Error(`The bridge knows this thread on ${environmentId}, not on ${stated}.`);
  if (
    environmentId !== localEnvironmentId &&
    (!ENVIRONMENT_ID.test(environmentId) || !options.knowsMachine(environmentId))
  )
    throw new Error("environmentId isn't one of the bridge's machines.");
  const read = await t3
    .call<{ thread?: { threadId?: string; archived?: boolean } }>(
      "t3_thread_read",
      { threadId, view: "messages", limit: 1, runLimit: 1, maxCharsPerItem: 1 },
      environmentId === localEnvironmentId ? {} : { environmentId },
    )
    .catch(() => undefined);
  if (read?.thread?.threadId !== threadId || read.thread.archived === true)
    throw new Error(
      `No open thread ${threadId} answers on ${environmentId}. For a thread on a linked machine, pass that machine's environmentId.`,
    );
  return { environmentId, threadId };
}

async function requestApproval(options: ReleaseApprovalOptions, args: Record<string, unknown>) {
  const request = {
    prUrl: matching(args, "prUrl", PR_URL, "a GitHub pull request URL"),
    headSha: matching(args, "headSha", HEAD_SHA, "the full 40-character commit SHA"),
    summary: prose(args, "summary", MAX_SUMMARY),
    rollback: prose(args, "rollback", MAX_ROLLBACK),
    additions: lineCount(args, "additions"),
    deletions: lineCount(args, "deletions"),
  };
  const askAgain = field(args, "askAgain");
  if (askAgain.length > 100) throw new Error("askAgain must be at most 100 characters.");
  const scope = { ...(await callingThread(options, args)), ...request };
  // The same request has the same id, so a retry finds it; any change to what is asked is a new one.
  const digest = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        scope.environmentId,
        scope.threadId,
        scope.prUrl,
        scope.headSha,
        scope.summary,
        scope.rollback,
        scope.additions,
        scope.deletions,
        askAgain,
      ]),
    )
    .digest("hex");
  const { requestId } = await options.api.request({ ...scope, clientRequestId: digest });
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId))
    throw new Error("Office returned no request id.");
  return {
    requestId,
    next: "Say in one line that the release approval is pending, then end your turn. When a message says it is decided, call release_approval_check.",
  };
}

async function checkApproval(options: ReleaseApprovalOptions, args: Record<string, unknown>) {
  const asked = {
    requestId: matching(args, "requestId", REQUEST_ID, "the id release_approval_request returned"),
    prUrl: matching(args, "prUrl", PR_URL, "a GitHub pull request URL"),
    headSha: matching(args, "headSha", HEAD_SHA, "the full 40-character commit SHA"),
  };
  const decision = await options.api.check({ ...(await callingThread(options, args)), ...asked });
  if (decision === null)
    return {
      approved: false,
      status: "no_match",
      next: "Office has no such request for this thread, PR and head. If the PR moved, ask again for the new head.",
    };
  if (!RELEASE_STATUSES.includes(decision.status))
    throw new Error("Office returned a decision this bridge doesn't know.");
  return {
    approved: decision.status === "approved",
    ...decision,
    prUrl: asked.prUrl,
    headSha: asked.headSha,
    next: NEXT[decision.status],
  };
}

const validRow = (row: PendingRelease): boolean =>
  REQUEST_ID.test(row.requestId) &&
  THREAD_ID.test(row.threadId) &&
  ENVIRONMENT_ID.test(row.environmentId) &&
  PR_URL.test(row.prUrl) &&
  HEAD_SHA.test(row.headSha) &&
  row.status !== "pending" &&
  (RELEASE_STATUSES as ReadonlyArray<string>).includes(row.status);

/** Carries no status, so an agent can't act on the message in place of the check. */
const wakeUp = (row: PendingRelease): string =>
  [
    `Office has recorded an outcome for release approval ${row.requestId} (${row.prUrl} at ${row.headSha}).`,
    "This message is not an approval. Read the PR's current head, then call release_approval_check with this requestId, the PR URL and that head, and follow what it returns.",
  ].join("\n\n");

export interface ReleaseApprovals {
  /** Answers a call to one of `RELEASE_APPROVAL_TOOLS`; undefined for any other tool. Never rejects. */
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult> | undefined;
  /** Follows Office's decided requests, those from before a restart included. */
  start(): void;
  stop(): void;
}

export function createReleaseApprovals(options: ReleaseApprovalOptions): ReleaseApprovals {
  const { api, store, t3, localEnvironmentId, log } = options;
  const now = options.now ?? Date.now;
  const timer = options.timer ?? realTimer;
  let rows: ReadonlyArray<PendingRelease> = [];
  const failures = new Map<string, { since: number; attempts: number; nextAt: number }>();
  let unsubscribe: (() => void) | undefined;
  let subscribeFailures = 0;
  let resubscribe: { cancel(): void } | undefined;
  let wake: { cancel(): void } | undefined;
  let running = false;
  let again = false;
  let stopped = false;

  const backoff = (attempts: number) => Math.min(RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
  const sent = (): Array<string> => JSON.parse(store.meta(SENT_KEY) ?? "[]") as Array<string>;

  const deliver = async (row: PendingRelease): Promise<void> => {
    if (!validRow(row)) throw new Error("Office's row is malformed");
    if (!sent().includes(row.requestId)) {
      const local = row.environmentId === localEnvironmentId;
      if (!local && !options.knowsMachine(row.environmentId))
        throw new Error(`${row.environmentId} isn't one of the bridge's machines`);
      await t3.call(
        "t3_thread_send",
        {
          threadId: row.threadId,
          mode: "auto",
          // T3 drops a repeat of this id, for a bridge that stopped before it saved the send below.
          clientRequestId: `release-approval:${row.requestId}`,
          message: wakeUp(row),
        },
        local ? {} : { environmentId: row.environmentId },
      );
      store.setMeta(SENT_KEY, JSON.stringify([...sent(), row.requestId]));
    }
    await api.delivered(row.requestId);
  };

  /** One row at a time; a row that fails waits its backoff without holding up the others. */
  const pass = async (): Promise<void> => {
    const current = rows;
    const listed = new Set(current.map((row) => row.requestId));
    for (const id of failures.keys()) if (!listed.has(id)) failures.delete(id);
    const saved = sent();
    const kept = saved.filter((id) => listed.has(id));
    if (kept.length !== saved.length) store.setMeta(SENT_KEY, JSON.stringify(kept));
    for (const row of current) {
      if (stopped) return;
      const failure = failures.get(row.requestId);
      if (failure !== undefined && failure.nextAt > now()) continue;
      try {
        await deliver(row);
        failures.delete(row.requestId);
      } catch (error) {
        const since = failure?.since ?? now();
        const attempts = (failure?.attempts ?? 0) + 1;
        const over = now() - since >= KEEP_MS;
        failures.set(row.requestId, {
          since,
          attempts,
          nextAt: over ? Number.POSITIVE_INFINITY : now() + backoff(attempts),
        });
        if (attempts === 1 || over)
          log(
            `Release approvals: telling a thread about ${row.requestId} failed${over ? " for 7 days; stopping until a restart" : "; retrying"}: ${error instanceof Error ? error.message : String(error)}`,
          );
      }
    }
  };

  const pump = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    wake?.cancel();
    wake = undefined;
    let next = Number.POSITIVE_INFINITY;
    try {
      do {
        again = false;
        await pass();
      } while (again);
      for (const { nextAt } of failures.values()) next = Math.min(next, nextAt);
    } catch (error) {
      log(`Release approvals: a delivery pass failed; retrying: ${String(error)}`);
      next = now() + RETRY_MS;
    } finally {
      running = false;
    }
    if (!stopped && Number.isFinite(next)) wake = timer.set(pump, Math.max(0, next - now()));
  };

  const subscribe = (): void => {
    resubscribe = undefined;
    if (stopped) return;
    let failed = false;
    const subscription = api.subscribePending(
      (latest) => {
        if (stopped || failed) return undefined;
        subscribeFailures = 0;
        rows = latest;
        return pump();
      },
      (reason) => {
        if (stopped || failed) return;
        failed = true;
        unsubscribe?.();
        unsubscribe = undefined;
        subscribeFailures += 1;
        if (subscribeFailures === 1)
          log(`Release approvals: following decisions failed; retrying: ${reason}`);
        resubscribe = timer.set(subscribe, backoff(subscribeFailures));
      },
    );
    if (failed) subscription();
    else unsubscribe = subscription;
  };

  return {
    call: (name, args) => {
      const run =
        name === "release_approval_request"
          ? requestApproval
          : name === "release_approval_check"
            ? checkApproval
            : undefined;
      return run?.(options, args).then(
        (result) => text(JSON.stringify(result)),
        (error: unknown) =>
          text(`Not approved. ${error instanceof Error ? error.message : String(error)}`, true),
      );
    },
    start: subscribe,
    stop: () => {
      stopped = true;
      unsubscribe?.();
      resubscribe?.cancel();
      wake?.cancel();
    },
  };
}
