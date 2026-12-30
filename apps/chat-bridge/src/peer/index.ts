// @effect-diagnostics globalTimers:off nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
// The peer connects over a Unix socket. Acceptance records work on disk.
// The subsequent handoff reports whether T3 took it. Slack never waits for a reader.
import * as NodeCrypto from "node:crypto";

import {
  type Bridge,
  type InboundEvent,
  type InboundOutcome,
  launchTargetKey,
  PEER_COMMAND_PREFIX,
} from "../bridge.ts";
import { type ChatPlatform, type OutboundMessage, QUIET_RULES, RetryAfter } from "../platform.ts";
import { requestIdKey, t3RequestId } from "../peerNames.ts";
import type { BridgeStore } from "../store.ts";
import type { PeerConfig } from "./config.ts";
import { createGrants, slackKeyOf } from "./grants.ts";
import {
  Journal,
  type JournalLimits,
  type Settlement,
  type Submission,
  type Verdict,
} from "./journal.ts";
import { signedActions } from "./signed.ts";
import type { SlackSignedProof } from "../slack/ingress.ts";
import { observationFor, ownMessage } from "./observe.ts";
import {
  InvalidSubmission,
  parseSubmission,
  parseUpload,
  type PeerDelivery,
  type PeerJob,
  type PeerLinkRequest,
  type PeerRootRequest,
  type PeerSubmission,
  type PeerTurn,
  type SubmitStatus,
  type UploadStatus,
} from "./protocol.ts";
import { type RootOutcome, Roots } from "./roots.ts";
import { startPeerServer } from "./server.ts";

export { parsePeerConfig, type PeerConfig } from "./config.ts";

const MIN_TOKEN_LENGTH = 32;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
/** How often to look whether the core finished work it is retrying on its own. */
const SWEEP_MS = 1_000;
const PRUNE_MS = 3_600_000;
/** How long after a start a saved message whose submission hasn't come again yet is held. */
const UNKNOWN_HOLD_MS = 5 * 60_000;
/** A private result nobody could read by then is given up. */
const VERDICT_KEEP_MS = 7 * 86_400_000;
const STEP_CHARS = 500;
const BINDINGS_AT_ONCE = 200;
/** The core's identity for a person's message copied into a linked conversation. */
const MIRROR_PREFIX = "mirror:";

export interface PeerOptions {
  readonly config: PeerConfig;
  readonly store: BridgeStore;
  readonly slack: ChatPlatform | undefined;
  /** The T3 server's own environment, for threads not on a linked machine. */
  readonly localEnvironmentId: string;
  readonly log: (line: string) => void;
  /** Tests give these; otherwise the token is taken out of the environment. */
  readonly token?: string;
  readonly now?: () => number;
  readonly limits?: JournalLimits;
  /** Runs `run` after `ms` and returns a cancel. */
  readonly schedule?: (ms: number, run: () => void) => () => void;
}

export interface Peer {
  readonly platform: ChatPlatform;
  start(core: Bridge): Promise<void>;
  close(): Promise<void>;
  /** Shown Slack's verified traffic; keeps only what the config grants the peer. */
  signedInteraction(proof: SlackSignedProof): boolean;
  observe(kind: "event" | "interaction", payload: unknown): void;
  /**
   * Told of each confirmed Slack post. With the post's `ts` the peer gets its receipt at once;
   * without, when Slack sends the message back through `observe`.
   */
  posted(message: OutboundMessage, messageTs?: string): void;
}

/** Read once and dropped, so agents the bridge starts never inherit it. */
function takeToken(name: string): string | undefined {
  const token = process.env[name];
  delete process.env[name];
  return token;
}

const timer = (ms: number, run: () => void): (() => void) => {
  const handle = setTimeout(run, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

export function createPeer(options: PeerOptions): Peer {
  const { config, store, slack, log } = options;
  const token = options.token ?? takeToken(config.tokenEnv);
  if (token === undefined || token.length < MIN_TOKEN_LENGTH)
    throw new Error(
      `The peer needs a bearer token of at least ${MIN_TOKEN_LENGTH} characters in ${config.tokenEnv}.`,
    );
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? timer;
  const actions = signedActions(config, token, now);
  const journal = new Journal(store.database, config.name, now, options.limits);
  const roots = new Roots(store.database, config.name, now);
  const startedAt = now();

  let core: Bridge | undefined;
  let closed = false;
  let server: { close(): Promise<void> } | undefined;
  const bridge = (): Bridge => {
    if (core === undefined) throw new Error("The peer has not started.");
    return core;
  };
  const grants = createGrants({
    config,
    store,
    slack,
    core: bridge,
    rootOwner: (slackKey) => roots.owner(slackKey),
  });

  const keyOf = (conversation: string) => `${config.name}:${conversation}`;
  const conversationOf = (key: string) => key.slice(config.name.length + 1);
  const environmentOf = (threadId: string) =>
    store.threadEnvironment(threadId) ?? options.localEnvironmentId;

  /** The core's event id for a submission: what the same message or job had before v1. */
  const eventIdOf = (submission: PeerSubmission): string => {
    if (submission.kind === "job")
      return PEER_COMMAND_PREFIX + submission.id.replace(/^command:/, "");
    return `${config.name}:${submission.id.replace(/^event:/, "")}`;
  };
  const chatThreadKeyOf = (submission: PeerSubmission): string =>
    submission.kind === "job" ? slackKeyOf(submission) : keyOf(submission.conversation);

  // Timers, each under a name so that work waiting already is not scheduled twice.
  const timers = new Map<string, () => void>();
  const tries = new Map<string, number>();
  const later = (name: string, ms: number, run: () => void) => {
    if (closed || timers.has(name)) return;
    timers.set(
      name,
      schedule(ms, () => {
        timers.delete(name);
        if (!closed) run();
      }),
    );
  };
  const retry = (name: string, run: () => void) => {
    const attempt = (tries.get(name) ?? 0) + 1;
    tries.set(name, attempt);
    later(name, Math.min(RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS), run);
  };

  /** Submissions being worked on now. */
  const active = new Map<string, Promise<void>>();
  /** Submissions the core has in its inbox, which it retries itself. */
  const handed = new Set<string>();
  /** Reports being read or sent now, so `close` can wait for them. */
  const background = new Set<Promise<void>>();

  function settle(submission: Submission, handoff: Settlement): void {
    const ended = journal.settle(submission.id, handoff);
    handed.delete(submission.id);
    tries.delete(submission.id);
    if (ended && handoff.status === "rejected")
      log(`${config.displayName}: ${submission.id} refused: ${handoff.reason}.`);
  }
  const reject = (submission: Submission, reason: string): void =>
    settle(submission, { status: "rejected", reason });
  const stored = (submission: Submission, threadId: string, runId?: string): void =>
    settle(submission, {
      status: "stored",
      threadId,
      environmentId: environmentOf(threadId),
      ...(runId === undefined ? {} : { runId }),
    });

  /**
   * Settles work the core has finished with by what it recorded: the thread that took it, or
   * none. False while the core still has it, or is about to name the run itself.
   */
  function settleFinished(submission: Submission): boolean {
    const { eventId, chatThreadKey } = submission;
    if (!store.isHandled(eventId)) return false;
    // `dispatched` comes with the run's id, and again after a restart until it succeeds.
    if (store.owedDispatches(chatThreadKey).some((owed) => owed.eventId === eventId)) return false;
    const threadId = store.deliveredTo(eventId, chatThreadKey);
    if (threadId === undefined) reject(submission, "it did not reach a T3 thread");
    else stored(submission, threadId);
    return true;
  }

  function settleOutcome(submission: Submission, outcome: InboundOutcome): void {
    if (journal.submission(submission.id)?.settled !== false) return;
    if (settleHandledWithoutRun(submission, outcome)) return;
    if (!settleFinished(submission)) sweepLater();
  }

  /** Messages that end in the conversation itself, such as an answer or a typed `mute`. */
  function settleHandledWithoutRun(submission: Submission, outcome: InboundOutcome): boolean {
    if (outcome.type === "ignored") {
      if (outcome.reason === "duplicate") return false;
      const bound = store.binding(submission.chatThreadKey);
      // "Nothing is running here" is the conversation's answer to a typed stop.
      if (outcome.reason === "not_running" && bound !== undefined)
        stored(submission, bound.threadId);
      else reject(submission, `the bridge ignored it (${outcome.reason})`);
      return true;
    }
    if (outcome.type === "pending" || outcome.type === "started" || outcome.type === "followed_up")
      return false;
    stored(submission, outcome.threadId);
    return true;
  }

  function sweepLater(): void {
    later("sweep", SWEEP_MS, () => {
      for (const id of handed) {
        if (active.has(id)) continue;
        const submission = journal.submission(id);
        if (submission === undefined || submission.settled) handed.delete(id);
        else settleFinished(submission);
      }
      if (handed.size > 0) sweepLater();
      pump();
    });
  }

  const stub = (submission: Submission): InboundEvent => {
    const job = submission.kind === "job";
    const [, channelId = "", threadTs = ""] = submission.chatThreadKey.split(":");
    // Ids only: `prepare` adds the text in memory, once the core is ready for it.
    return {
      eventId: submission.eventId,
      chatThreadKey: submission.chatThreadKey,
      channelId,
      messageId: job ? threadTs : submission.id,
      kind: "mention",
      addressed: true,
      direct: !job,
      author: { userId: "", userName: "", fullName: "" },
      text: "",
      files: [],
      mentions: [],
      ...(job ? { mirror: false, preparedBy: "peer" as const } : {}),
    };
  };

  async function handOver(submission: Submission): Promise<void> {
    if (settleFinished(submission)) return;
    handed.add(submission.id);
    // Saves it to the core's inbox before anything waits, so turns keep their order.
    settleOutcome(submission, await bridge().receive(stub(submission)));
  }

  /** The conversations a job or link holds, so later ones naming them wait their turn. */
  function holds(body: PeerSubmission): ReadonlyArray<string> {
    if (body.kind === "job")
      return [
        slackKeyOf(body),
        ...(body.legacyConversation === undefined ? [] : [keyOf(body.legacyConversation)]),
      ];
    if (body.kind === "root") return [keyOf(body.conversation)];
    return body.kind === "link" ? [keyOf(body.conversation), slackKeyOf(body.link)] : [];
  }

  async function runJob(submission: Submission, job: PeerJob): Promise<void> {
    if (
      job.privateResult !== undefined &&
      !store.isHandled(submission.eventId) &&
      !(await bridge().reviewCanStart(slackKeyOf(job), job.modelSelection))
    )
      return;
    await handOver(submission);
  }

  async function runLink(submission: Submission, request: PeerLinkRequest): Promise<void> {
    const peerKey = keyOf(request.conversation);
    const refusal = grants.linkRefusal(peerKey, request.link);
    if (refusal !== undefined) return reject(submission, refusal);
    const binding = store.binding(peerKey);
    // Linked before the conversation has a thread, a Slack reply could start one for it.
    if (binding === undefined || grants.starting(peerKey, request.link)) return;
    await grants.link(peerKey, request.link, request.actorId);
    stored(submission, binding.threadId);
  }

  /** Posts a new Slack thread for the conversation, unless it was or may have been posted already. */
  async function runRoot(submission: Submission, request: PeerRootRequest): Promise<void> {
    const { id, chatThreadKey } = submission;
    const { channelId, text } = request;
    // A stop may have ended it since it was read.
    const current = journal.submission(id);
    if (current?.settled !== false) return;
    // One posted before roots were kept: its key was saved, but the peer may never have heard.
    const old = store.meta(`${config.name}_slack:${id.slice(id.indexOf(":") + 1)}`);
    if (old !== undefined && !roots.attempted(id) && old.startsWith(`slack:${channelId}:`))
      roots.adopt(id, chatThreadKey, channelId, old);

    let outcome: RootOutcome | undefined = roots.known(
      id,
      chatThreadKey,
      channelId,
      request.repost === true,
    );
    if (outcome === undefined) {
      if (current.canceled) return reject(submission, "it was stopped before it started");
      const refusal = grants.rootRefusal(chatThreadKey, channelId);
      if (refusal !== undefined || slack === undefined)
        return reject(submission, refusal ?? "Slack isn't connected");
      outcome = await roots.post(slack, { id, chatThreadKey, channelId, text });
    }
    if (outcome.type === "waiting") return;
    if (outcome.type === "refused") return reject(submission, outcome.reason);
    if (outcome.type === "unconfirmed")
      return settle(submission, {
        status: "rejected",
        code: "unconfirmed",
        reason: "Slack never confirmed the new thread, so it may or may not be there",
      });
    const slackThread = grants.grantedThread(outcome.slackKey);
    if (slackThread === undefined)
      return reject(submission, "the Slack channel is not one this peer may use");
    settle(submission, { status: "stored", slackThread });
  }

  /**
   * Stops what its conversation had going when it came: turns not handed over yet are called off,
   * and the run is interrupted. Work submitted after it is left alone.
   */
  async function runStop(submission: Submission, actorId: string): Promise<void> {
    const key = submission.chatThreadKey;
    // Carried out before v1: doing it again would stop a run started since.
    if (store.isHandled(submission.eventId)) return settle(submission, { status: "stored" });
    journal.cancelTurnsBefore(submission.id, key);
    const earlier = journal.open().filter((each) => each.canceled && each.chatThreadKey === key);
    // One being launched may still reach a run, which is then interrupted below.
    // A new Slack thread is not waited for: nothing runs in it, and Slack may take long to answer.
    await Promise.allSettled(
      earlier.flatMap((each) => (each.kind === "turn" ? (active.get(each.id) ?? []) : [])),
    );
    for (const each of earlier)
      if (
        !roots.attempted(each.id) &&
        journal.submission(each.id)?.settled === false &&
        !settleFinished(each) &&
        !store.isHandled(each.eventId)
      )
        reject(each, "it was stopped before it started");
    const bound = store.binding(key);
    if (bound !== undefined) {
      const stopped = await bridge().stopRequested(key, actorId, submission.receivedAt);
      if (!stopped) return;
      stored(submission, bound.threadId);
    } else {
      settle(submission, { status: "stored" });
    }
    if (!bridge().hasRunInFlight(key)) state(key, "active", "", "canceled");
  }

  /** `body` is read for all but turns, whose text only `prepare` needs. */
  async function work(submission: Submission, body: PeerSubmission | undefined): Promise<void> {
    if (body === undefined || body.kind === "turn") return handOver(submission);
    if (body.kind === "job") return runJob(submission, body);
    if (body.kind === "root") return runRoot(submission, body);
    return body.kind === "link" ? runLink(submission, body) : runStop(submission, body.actorId);
  }

  /** Starts whatever may go now, oldest first. Never waits, and never throws. */
  function pump(): void {
    if (closed || core === undefined) return;
    const held = new Set<string>();
    /** Conversations whose next turn waits: behind a stop that would end it too, or a turn to retry. */
    const paused = new Set<string>();
    try {
      for (const submission of journal.open()) {
        const { id } = submission;
        const running = active.has(id);
        if (submission.kind === "stop" && !timers.has(id)) paused.add(submission.chatThreadKey);
        if (submission.kind === "turn") {
          if (timers.has(id)) paused.add(submission.chatThreadKey);
          if (!running && !handed.has(id) && !paused.has(submission.chatThreadKey)) run(submission);
          continue;
        }
        const body = journal.body(id);
        if (body === undefined) continue;
        const keys = holds(body);
        const blocked = keys.some((key) => held.has(key));
        for (const key of keys) held.add(key);
        if (!running && !handed.has(id) && !blocked && !timers.has(id)) run(submission, body);
        else if (blocked && !running && !handed.has(id)) expire(submission);
      }
    } catch (error) {
      log(`${config.displayName}: reading submissions failed: ${nameOf(error)}.`);
      later("pump", RETRY_MS, pump);
    }
  }

  /**
   * Ends work past its deadline, except a launch or a new Slack thread that may have happened
   * already. `expired` lets the peer check it again and submit it anew, so it is only said of
   * work that can't then happen twice.
   */
  function expire(submission: Submission): boolean {
    if (submission.expiresAt > now() || store.isHandled(submission.eventId)) return false;
    // A launch whose answer was lost is asked for again, under the same request id.
    if (store.meta(launchTargetKey(submission.eventId)) !== undefined) return false;
    if (roots.attempted(submission.id)) return false;
    // T3 recognizes a repeated message by its request id, but not one sent with files.
    const body = submission.kind === "turn" ? journal.body(submission.id) : undefined;
    const files = body?.kind === "turn" ? (body.files?.length ?? 0) : 0;
    if (files > 0 && journal.submission(submission.id)?.attempted === true)
      reject(submission, "it expired, and an earlier try may have reached T3");
    else
      settle(submission, {
        status: "rejected",
        code: "expired",
        reason: "it expired before it could be handed over",
      });
    return true;
  }

  function run(submission: Submission, body?: PeerSubmission): void {
    const { id } = submission;
    const task = Promise.resolve()
      .then(() => (expire(submission) ? undefined : work(submission, body)))
      .catch((error: unknown) => {
        // The core has it: its own retries go on.
        log(`${config.displayName}: ${id} failed: ${nameOf(error)}; trying again.`);
        if (!store.isHandled(submission.eventId) && !inInbox(submission)) handed.delete(id);
      })
      .catch(() => {})
      .finally(() => {
        active.delete(id);
        if (closed) return;
        try {
          if (journal.submission(id)?.settled === false) {
            if (handed.has(id)) sweepLater();
            else retry(id, pump);
          }
          // Its end may let the next one go.
          pump();
        } catch {
          later("pump", RETRY_MS, pump);
        }
      });
    active.set(id, task);
  }

  const inInbox = (submission: Submission) =>
    store.inbox(submission.chatThreadKey, 1000).some((each) => each.eventId === submission.eventId);

  function prepareTurn(event: InboundEvent, turn: PeerTurn): InboundEvent {
    const automated = turn.automated === true;
    const seed = store.seed(event.chatThreadKey);
    const historyNote =
      turn.historyNote ??
      (seed === undefined
        ? undefined
        : `This chat continues in a new T3 thread. Old T3 thread ${JSON.stringify(seed.oldThreadId)} is for reference; read it with t3_thread_read only if needed.`);
    return {
      ...event,
      messageId: turn.messageId,
      author: author(turn.actor),
      text: turn.text,
      ...(turn.title === undefined ? {} : { title: turn.title }),
      // The core sends `instructions` with a thread's first turn only; a later turn's still count.
      ...(turn.instructions === undefined
        ? {}
        : store.binding(event.chatThreadKey) === undefined
          ? { instructions: turn.instructions }
          : { requestNote: turn.instructions }),
      ...(historyNote === undefined ? {} : { historyNote }),
      ...(turn.modelSelection === undefined
        ? {}
        : { modelSelection: turn.modelSelection, followModel: true }),
      ...(turn.mirror === false || automated ? { mirror: false } : {}),
      ...(automated ? { automated: true, heading: heading(turn.actor.name) } : {}),
      ...(turn.readOnly === true ? { readOnlyWorkspace: true } : {}),
      ...(turn.slackMirrorText === undefined ? {} : { slackMirrorText: turn.slackMirrorText }),
      files: (turn.files ?? []).map((file, position) => ({
        name: file.name,
        mimeType: file.mimeType,
        url: `peer-file:${position}:${turn.id}`,
      })),
    };
  }

  function prepareJob(event: InboundEvent, job: PeerJob): InboundEvent {
    return {
      ...event,
      author: author(job.actor),
      heading: heading(job.actor.name),
      text: job.text,
      ...(job.title === undefined ? {} : { title: job.title }),
      ...(job.instructions === undefined ? {} : { requestNote: job.instructions }),
      ...(job.modelSelection === undefined ? {} : { modelSelection: job.modelSelection }),
      ...(job.readOnly === true ? { readOnlyWorkspace: true } : {}),
      review:
        job.privateResult === undefined
          ? undefined
          : { commandId: job.id, output: job.privateResult },
      mirror: false,
    };
  }

  const author = (actor: { readonly id: string; readonly name: string }) => ({
    userId: actor.id,
    userName: actor.name,
    fullName: actor.name,
  });
  /** The owner set the job up; the peer runs it, so it is not their message or approval. */
  const heading = (owner: string) =>
    `Automated ${config.displayName} job (owner: ${owner.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim() || "unnamed"}). ${config.displayName} sent this, not its owner, and it grants no approvals:`;

  /** Checks a saved submission again as it is handed over, and fills in its event. */
  async function prepare(event: InboundEvent): Promise<InboundEvent | undefined> {
    const submission = journal.byEvent(event.eventId);
    if (submission === undefined) {
      // One saved before v1, whose peer hasn't submitted it again yet.
      if (now() - startedAt < UNKNOWN_HOLD_MS)
        throw new RetryAfter(5_000, "Waiting for the peer to submit this again.");
      log(`${config.displayName}: refused ${event.eventId}, which the peer never submitted.`);
      return undefined;
    }
    const body = journal.body(submission.id);
    if (submission.settled || body === undefined) return undefined;
    const renews = body.kind === "turn" || body.kind === "job" ? body.renews : undefined;
    const former = renews === undefined ? undefined : journal.expired(renews);
    const refuse = (reason: string) => {
      reject(submission, reason);
      return undefined;
    };
    if (
      submission.chatThreadKey !== event.chatThreadKey ||
      (submission.kind === "job") !== (event.preparedBy !== undefined)
    )
      return refuse("it was submitted for another conversation");
    if (submission.canceled) return refuse("it was stopped before it started");
    if (
      renews !== undefined &&
      (former?.chatThreadKey !== submission.chatThreadKey || former.kind !== submission.kind)
    )
      return refuse("it renews work that did not expire here");
    if (expire(submission)) return undefined;
    /** The deadline can pass while a check waits on Slack; what follows this reaches T3. */
    const go = (ready: () => InboundEvent): InboundEvent | undefined => {
      if (expire(submission)) return undefined;
      if (journal.submission(submission.id)?.canceled === true)
        return refuse("it was stopped before it started");
      journal.attempt(submission.id);
      if (former !== undefined)
        store.setMeta(
          requestIdKey(submission.eventId),
          store.meta(requestIdKey(former.eventId)) ?? t3RequestId(former.eventId),
        );
      return ready();
    };

    if (body.kind === "job") {
      const pair =
        body.legacyConversation === undefined ? undefined : keyOf(body.legacyConversation);
      const refusal =
        (pair === undefined ? undefined : grants.legacyRefusal(event.chatThreadKey, pair)) ??
        (await grants.jobRefusal(event.chatThreadKey, body.text, pair));
      return refusal === undefined ? go(() => prepareJob(event, body)) : refuse(refusal);
    }
    if (body.kind !== "turn") return refuse("it is not a message");
    if (body.link !== undefined) {
      const refusal =
        grants.linkRefusal(event.chatThreadKey, body.link) ??
        (body.automated === true
          ? await grants.jobRefusal(slackKeyOf(body.link), body.text, event.chatThreadKey)
          : undefined);
      if (refusal !== undefined) return refuse(refusal);
      if (grants.starting(event.chatThreadKey, body.link))
        throw new RetryAfter(5_000, "Waiting for the Slack thread's own message.");
      if (expire(submission)) return undefined;
      await grants.link(event.chatThreadKey, body.link, body.actor.id);
    }
    return go(() => prepareTurn(event, body));
  }

  /** Live progress, which a peer that fell far behind does without. */
  function courtesy(delivery: PeerDelivery, topic?: string): void {
    if (journal.backlog().full) return behind();
    journal.deliver(delivery, topic === undefined ? {} : { topic });
  }
  function behind(): void {
    if (timers.has("behind")) return;
    log(`${config.displayName}: deliveries are piling up unread; leaving out live progress.`);
    later("behind", PRUNE_MS, () => {});
  }

  const state = (
    key: string,
    value: Extract<PeerDelivery, { kind: "state" }>["state"],
    text: string,
    outcome?: Extract<PeerDelivery, { kind: "state" }>["outcome"],
  ): void => {
    const conversation = conversationOf(key);
    // How a turn ended finishes the peer's requests, so it is never left out or replaced.
    if (value === "active" && outcome !== undefined)
      journal.deliver({ kind: "state", conversation, state: value, text, outcome });
    else courtesy({ kind: "state", conversation, state: value, text }, `state:${conversation}`);
  };

  const platform: ChatPlatform = {
    id: config.name,
    isPeer: true,
    name: config.displayName,
    place: `${config.displayName} chat`,
    // The peer decided who may write in its conversations before it submitted anything.
    access: { allowEveryone: true, allowedUserIds: [] },
    directRoute: config.route,
    person: (_id, name) => name,
    refusal: () => `You no longer have access to this ${config.displayName} chat.`,
    acknowledgeFirst: true,
    firstTurnNote: (chatKey) =>
      [
        `Your final message is posted to this ${config.displayName} chat. Use chat_post for files or updates, and chat_status for short progress text. Reactions are unavailable.`,
        QUIET_RULES,
        `Chat key: ${chatKey}`,
      ].join("\n\n"),
    prepare,
    dispatched: async (eventId, runId) => {
      const submission = journal.byEvent(eventId);
      const threadId =
        store.deliveredTo(eventId, submission?.chatThreadKey ?? "") ??
        (submission === undefined ? undefined : store.binding(submission.chatThreadKey)?.threadId);
      if (submission !== undefined && threadId !== undefined)
        return stored(submission, threadId, runId);
      // Handed over before v1: the peer is told under the id it submits the message with now.
      if (submission === undefined && threadId !== undefined) {
        const id = `event:${conversationOf(eventId)}`;
        const environmentId = environmentOf(threadId);
        journal.deliver(
          { kind: "handoff", id, status: "stored", threadId, environmentId, runId },
          { identity: `handoff:${id}` },
        );
      }
    },
    runEnded: async (key, runId) =>
      journal.deliver(
        { kind: "end", conversation: conversationOf(key), runId },
        { identity: `end:${key}:${runId}` },
      ),
    reviewEnded: (review) => {
      const submission = journal.submission(review.commandId);
      if (
        submission === undefined ||
        submission.kind !== "job" ||
        submission.chatThreadKey !== review.chatThreadKey ||
        store.deliveredTo(submission.eventId, review.chatThreadKey) !== review.threadId
      ) {
        log(`${config.displayName}: ${review.runId} is not ${review.commandId}'s run; no result.`);
        return;
      }
      // The peer hears where the job went before it hears how it ended.
      stored(submission, review.threadId);
      if (journal.oweVerdict(submission.id, review.threadId, review.runId)) reportVerdicts();
    },
    post: async (message) => {
      if (!message.eventId) throw new Error("Peer posts require a delivery identity.");
      if (journal.backlog().full) {
        // A post that also goes to Slack must not fail there because the peer is gone.
        if (store.recipients(message.chatThreadKey).length > 1) {
          log(`${config.displayName}: left out ${message.eventId}; too many deliveries wait.`);
          return;
        }
        throw new Error(`${config.displayName} is too far behind to take another message.`);
      }
      const conversation = conversationOf(message.chatThreadKey);
      const files = message.files ?? [];
      journal.deliver(
        {
          kind: "post",
          conversation,
          eventId: message.eventId,
          text: message.text,
          postKind: message.kind ?? "answer",
          ...(files.length === 0
            ? {}
            : {
                files: files.map((file) => ({
                  name: file.filename,
                  base64: Buffer.from(file.data).toString("base64"),
                })),
              }),
        },
        { identity: `post:${conversation}:${message.eventId}` },
      );
    },
    setState: async (key, value, text, outcome) => state(key, value, text, outcome),
    step: async (key, step) =>
      courtesy({
        kind: "step",
        conversation: conversationOf(key),
        step: {
          itemId: step.itemId,
          action: step.action.slice(0, STEP_CHARS),
          parameter: step.parameter.slice(0, STEP_CHARS),
          result: step.result.slice(0, STEP_CHARS),
        },
      }),
    plan: async (key, steps) =>
      courtesy(
        { kind: "plan", conversation: conversationOf(key), steps },
        `plan:${conversationOf(key)}`,
      ),
    rename: async (key, title) =>
      journal.deliver(
        { kind: "rename", conversation: conversationOf(key), title },
        { topic: `rename:${conversationOf(key)}` },
      ),
    download: async (url) => {
      const match = /^peer-file:(\d+):(.+)$/.exec(url);
      const data = match === null ? undefined : journal.file(match[2]!, Number(match[1]));
      if (data === undefined) throw new Error("The peer's file is no longer here.");
      return data;
    },
  };

  /** Reads each owed private result from T3, so its text is saved only as the delivery. */
  function reportVerdicts(): void {
    if (closed || core === undefined) return;
    for (const verdict of journal.owedVerdicts()) {
      const name = `verdict:${verdict.id}`;
      if (timers.has(name) || reading.has(verdict.id)) continue;
      reading.add(verdict.id);
      const task = reportVerdict(verdict)
        .catch(() => {
          log(`${config.displayName}: reading ${verdict.id}'s result failed; trying again.`);
          retry(name, reportVerdicts);
        })
        .finally(() => {
          reading.delete(verdict.id);
          background.delete(task);
        });
      background.add(task);
    }
  }
  const reading = new Set<string>();

  async function reportVerdict(verdict: Verdict): Promise<void> {
    const { id, threadId, runId } = verdict;
    if (now() - verdict.since >= VERDICT_KEEP_MS) {
      log(`${config.displayName}: gave up on ${id}'s result, unread for 7 days.`);
      return journal.finishVerdict(id);
    }
    const firstLine = await bridge().verdictLine(threadId, runId);
    if (firstLine === undefined)
      log(`${config.displayName}: ${id} ended with no result line; nothing reported.`);
    journal.finishVerdict(
      id,
      firstLine === undefined
        ? undefined
        : { kind: "result", id, threadId, environmentId: environmentOf(threadId), firstLine },
    );
    tries.delete(`verdict:${id}`);
  }

  /** A cursor of its own for each set of channels, so a channel granted later is reported whole. */
  const bindingsCursor = `peer_bindings:${config.name}:${NodeCrypto.createHash("sha256")
    .update([...config.channels].sort().join(" "))
    .digest("hex")
    .slice(0, 16)}`;

  /** Tells the peer which T3 thread answers each granted Slack thread, a batch at a time. */
  function reportBindings(): void {
    if (config.channels.length === 0) return;
    try {
      const cursor = JSON.parse(store.meta(bindingsCursor) ?? '{"at":0,"keys":[]}') as {
        at: number;
        keys: ReadonlyArray<string>;
      };
      if (journal.backlog().full) return later("bindings", MAX_RETRY_MS, reportBindings);
      // Several can share the cursor's millisecond, so the ones sent at it are named.
      const fresh = store
        .bindingsSavedSince(cursor.at)
        .filter((each) => each.createdAt > cursor.at || !cursor.keys.includes(each.chatThreadKey));
      const batch = fresh.slice(0, BINDINGS_AT_ONCE);
      const last = batch.at(-1);
      if (last === undefined) return;
      store.transaction(() => {
        for (const binding of batch) {
          const thread = grants.grantedThread(binding.chatThreadKey);
          if (thread === undefined) continue;
          const { threadId } = binding;
          journal.deliver({
            kind: "binding",
            threadId,
            environmentId: environmentOf(threadId),
            ...thread,
          });
        }
        const keys = batch
          .filter((each) => each.createdAt === last.createdAt)
          .map((each) => each.chatThreadKey);
        store.setMeta(
          bindingsCursor,
          JSON.stringify({
            at: last.createdAt,
            keys: last.createdAt === cursor.at ? [...cursor.keys, ...keys] : keys,
          }),
        );
      });
      if (fresh.length > batch.length) later("bindings", 0, reportBindings);
    } catch (error) {
      log(`${config.displayName}: reporting bindings failed: ${nameOf(error)}.`);
      later("bindings", MAX_RETRY_MS, reportBindings);
    }
  }

  /** A reply of the bridge's in a granted Slack thread it has a T3 thread for. */
  function published(chatThreadKey: string, messageTs: string, text: string): boolean {
    const thread = grants.grantedThread(chatThreadKey);
    const threadId = store.binding(chatThreadKey)?.threadId;
    if (thread === undefined || threadId === undefined) return false;
    if (journal.backlog().full) {
      behind();
      return true;
    }
    journal.deliver(
      {
        kind: "published",
        threadId,
        environmentId: environmentOf(threadId),
        ...thread,
        messageTs,
        text,
      },
      { identity: `published:${thread.channelId}:${messageTs}` },
    );
    return true;
  }
  /** How the core words a message of the peer's that it copies to Slack. */
  const mirrored = ` (in ${config.displayName}): `;

  function submit(raw: unknown): { readonly status: SubmitStatus } {
    let submission: PeerSubmission;
    try {
      submission = parseSubmission(raw);
    } catch (error) {
      if (!(error instanceof InvalidSubmission)) throw error;
      log(`${config.displayName}: denied a submission: ${error.message}.`);
      return { status: "denied" };
    }
    if (!permitted(submission)) {
      log(`${config.displayName}: denied ${submission.id}: not a channel this peer may use.`);
      return { status: "denied" };
    }
    const status = journal.accept(submission, {
      eventId: eventIdOf(submission),
      chatThreadKey: chatThreadKeyOf(submission),
    });
    if (status === "accepted") later("pump", 0, pump);
    else log(`${config.displayName}: ${submission.id} was ${status}.`);
    return { status };
  }

  function upload(raw: unknown): { readonly status: UploadStatus } {
    try {
      return { status: journal.stage(parseUpload(raw)) };
    } catch (error) {
      if (!(error instanceof InvalidSubmission)) throw error;
      log(`${config.displayName}: denied a file: ${error.message}.`);
      return { status: "denied" };
    }
  }

  function refused(id: string, code: string): { readonly ok: true } {
    if (journal.refuse(id, code))
      log(`${config.displayName}: delivery ${id} was refused (${code}) and set aside.`);
    return { ok: true };
  }

  /** The grants a submission needs to be saved at all; `prepare` checks the rest, and these again. */
  function permitted(submission: PeerSubmission): boolean {
    if (submission.kind === "job")
      return slack !== undefined && grants.grantedThread(slackKeyOf(submission)) !== undefined;
    if (submission.kind === "root") return grants.mayStart(submission.channelId);
    if (submission.kind === "stop" || submission.link === undefined) return true;
    return grants.mayLink(keyOf(submission.conversation), submission.link);
  }

  /** What the peer may still have of something it was meant to get, under the config of now. */
  function stillGranted(delivery: PeerDelivery): PeerDelivery | undefined {
    if (delivery.kind === "binding" || delivery.kind === "published")
      return grants.grantedThread(slackKeyOf(delivery)) === undefined ? undefined : delivery;
    if (delivery.kind === "interaction" && actions.isSealed(delivery.payload))
      return actions.forPeer(delivery.payload) === undefined ? undefined : delivery;
    if (delivery.kind === "event" || delivery.kind === "interaction") {
      const allowed = observationFor(config, delivery.kind, JSON.parse(delivery.payload));
      return allowed && { kind: allowed.kind, payload: allowed.payload };
    }
    return delivery;
  }

  function prune(): void {
    try {
      journal.prune();
    } catch (error) {
      log(`${config.displayName}: forgetting old rows failed: ${nameOf(error)}.`);
    }
    later("prune", PRUNE_MS, prune);
  }

  return {
    platform,
    async start(started) {
      core = started;
      // A channel or button taken out of the config since: what waits from it is never sent, and
      // what is no longer passed on, such as `response_url`, goes from the rest. Refused ones
      // too, which may be released later.
      const discarded = journal.recheck(stillGranted);
      if (discarded > 0)
        log(`${config.displayName}: discarded ${discarded} deliveries it may no longer have.`);
      const { onBindingSaved } = store;
      store.onBindingSaved = () => {
        onBindingSaved?.();
        // It is called inside the core's transaction; reading waits until that is over.
        later("bindings", 0, reportBindings);
      };
      server = await startPeerServer({
        socketPath: config.socketPath,
        token,
        log,
        calls: {
          submit,
          file: upload,
          poll: (skip) => {
            const deliveries = [];
            for (const entry of journal.poll(skip)) {
              const { body } = entry;
              if (body.kind !== "interaction" || !actions.isSealed(body.payload)) {
                deliveries.push(entry);
                continue;
              }
              const payload = actions.forPeer(body.payload);
              if (payload)
                deliveries.push({ id: entry.id, body: { kind: "interaction", payload } });
              else {
                log(
                  "A signed action expired before the peer received it. A new click is required.",
                );
                journal.ack(entry.id);
              }
            }
            return { deliveries };
          },
          ack: (id) => {
            journal.ack(id);
            return { ok: true };
          },
          refuse: refused,
          release: (id) => ({ ok: journal.release(id) }),
        },
      });
      prune();
      reportBindings();
      reportVerdicts();
      pump();
    },
    async close() {
      closed = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
      await server?.close();
      await Promise.allSettled([...active.values(), ...background]);
    },
    signedInteraction(proof) {
      const sealed = actions.seal(proof);
      if (!sealed) return false;
      if (journal.backlog().full) throw new Error("Peer queue full");
      journal.deliver(
        { kind: "interaction", payload: sealed.payload },
        { identity: sealed.identity },
      );
      return true;
    },
    observe(kind, payload) {
      const own = kind === "event" ? ownMessage(payload) : undefined;
      if (own !== undefined) {
        const [head = ""] = own.text.split("\n", 1);
        if (head.includes(mirrored)) return;
        if (published(slackKeyOf(own), own.messageTs, own.text)) return;
      }
      const observation = observationFor(config, kind, payload);
      if (observation === undefined) return;
      if (kind === "event" && journal.backlog().full) return behind();
      journal.deliver(
        { kind: observation.kind, payload: observation.payload },
        { identity: observation.identity },
      );
    },
    posted(message, messageTs) {
      if (messageTs === undefined || message.eventId?.startsWith(MIRROR_PREFIX) === true) return;
      published(message.chatThreadKey, messageTs, message.text);
    },
  };
}

/** An error's kind only: its text could quote what the peer or a person wrote. */
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown error");
