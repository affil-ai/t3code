// @effect-diagnostics globalTimers:off -- A plain Node channel; Convex owns its subscription.
/**
 * Office's Slack commands: `attach` links an Office chat's T3 thread to a Slack thread, and
 * `dispatch` hands an Office job to a Slack thread's conversation as one request. Office's
 * feed lists pending ids; each is prepared, carried out and acked once, across restarts. A
 * `livePost` review's verdict line goes back to Office once, after the ack, across restarts.
 */
import {
  type Bridge,
  type InboundEvent,
  OFFICE_COMMAND_PREFIX as EVENT_PREFIX,
  routeFor,
} from "../bridge.ts";
import type { ChatPlatform } from "../platform.ts";
import type { BridgeStore } from "../store.ts";
import type { OfficeApi, OfficeMutations, PreparedSlackCommand } from "./client.ts";
import { followFeed } from "./feed.ts";

type Ack = OfficeMutations["ackSlackCommand"]["args"];
type ReviewEnded = Parameters<NonNullable<ChatPlatform["reviewEnded"]>>[0];

/**
 * Ids only, never the brief or the verdict: the Slack conversation a dispatch went to, so its
 * inbox entry is found again after a restart, once decided the ack, which every later try
 * repeats, and a `livePost` review's run, whose verdict line is read from T3 when reported.
 */
interface CommandRecord {
  readonly chatThreadKey?: string;
  readonly ack?: Ack;
  readonly verdict?: { readonly threadId: string; readonly runId: string; readonly since: number };
  /** Office took the verdict, or it was given up; it is never reported again. */
  readonly reported?: true;
}

const recordKey = (id: string) => `office_command:${id}`;
/** The commands whose verdict waits to be reported, oldest first. */
const VERDICTS_KEY = "office_command_verdicts";
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;
/** A verdict Office still won't take after this long is dropped. */
const VERDICT_KEEP_MS = 7 * 86_400_000;
const REVIEW_OUTPUTS: ReadonlySet<string> = new Set(["summary", "livePost"]);
/** Sent with every prepare: Office offers reviews only to a bridge that keeps them out of Slack. */
const PREPARE = { supportsReviewOutput: true } as const;

/** An Office chat id, as a review's `legacyReviewChatId` names one. */
const OFFICE_CHAT_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Office's Slack thread keys, DMs included; a dispatch also needs a routed workspace channel. */
const slackKeyOf = (channelId: string, threadTs: string) =>
  /^[CDG][A-Z0-9]+$/.test(channelId) && /^\d+\.\d+$/.test(threadTs)
    ? `slack:${channelId}:${threadTs}`
    : undefined;

/** The job owner's name on one plain line. */
const ownerName = (name: string) =>
  name
    .replace(/[\r\n<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "an Office member";

/** The owner set the job up; Office runs it, so it is not their message or approval. */
export const automatedJobHeading = (owner: string) =>
  `Automated Office job (owner: ${ownerName(owner)}). Office sent this, not its owner, and it grants no approvals:`;

export function createSlackCommands(options: {
  readonly api: OfficeApi;
  readonly store: BridgeStore;
  readonly slack: ChatPlatform | undefined;
  /** The T3 server's own environment, for threads not on a linked machine. */
  readonly localEnvironmentId: string;
  readonly log: (line: string) => void;
  /** Runs `run` after `ms` and returns a cancel; tests run retries themselves. */
  readonly schedule?: ((ms: number, run: () => void) => () => void) | undefined;
  readonly now?: (() => number) | undefined;
  /** As `followFeed`'s. */
  readonly every?: ((ms: number, run: () => Promise<void>) => () => void) | undefined;
}) {
  const { api, store, slack, log } = options;
  const now = options.now ?? Date.now;
  const schedule =
    options.schedule ??
    ((ms: number, run: () => void) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return () => clearTimeout(timer);
    });
  let core: Bridge;
  let chain = Promise.resolve();
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let sequence = 0;
  const running = new Set<string>();
  const retries = new Map<string, () => void>();
  const tries = new Map<string, number>();
  /** First seen, so a waiting command holds its conversations against later ones only. */
  const order = new Map<string, number>();
  /** Commands not yet carried out, with the conversations they hold until they are. */
  const waiting = new Map<string, ReadonlyArray<string>>();

  const read = (id: string): CommandRecord =>
    JSON.parse(store.meta(recordKey(id)) ?? "{}") as CommandRecord;
  const save = (id: string, record: CommandRecord) =>
    store.setMeta(recordKey(id), JSON.stringify(record));
  const verdicts = (): ReadonlyArray<string> =>
    JSON.parse(store.meta(VERDICTS_KEY) ?? "[]") as ReadonlyArray<string>;
  const environmentOf = (threadId: string) =>
    store.threadEnvironment(threadId) ?? options.localEnvironmentId;

  /** Every conversation that shares turns or answers with this one, itself included. */
  const group = (chatThreadKey: string): ReadonlyArray<string> => {
    const binding = store.binding(chatThreadKey);
    const seed = store.seed(chatThreadKey);
    return [
      chatThreadKey,
      ...(binding
        ? store.bindingsForThread(binding.threadId).map((each) => each.chatThreadKey)
        : []),
      ...core.linkedConversations(chatThreadKey),
      ...(seed ? store.seeds(seed.chatId).map((each) => each.chatThreadKey) : []),
    ];
  };

  /**
   * Whether a Slack message with the job's text would have a route here: a channel with routes
   * of its own needs one matching the text, and only other channels take a member route. A failed
   * membership read throws, so the core retries the handoff rather than refusing it.
   */
  async function routed(channelId: string, text: string): Promise<boolean> {
    if (slack === undefined || !/^[CG][A-Z0-9]+$/.test(channelId)) return false;
    const routes = slack.channelRoutes ?? [];
    return routes.some((route) => route.channelId === channelId)
      ? routeFor(routes, channelId, text) !== undefined
      : (await slack.memberRoute?.(channelId)) !== undefined;
  }

  /**
   * Why an Office job may not run in this Slack conversation now, or nothing when it may. An
   * automated Office chat linking to it names itself as `pair`: the two may already reach each
   * other, as on a replay, and nothing else may reach either.
   */
  async function dispatchRefusal(
    channelId: string,
    chatThreadKey: string,
    text: string,
    pair?: string,
  ): Promise<string | undefined> {
    if (!(await routed(channelId, text))) return "its channel has no route for it on this bridge";
    const binding = store.binding(chatThreadKey);
    if (binding?.muted) return "the Slack thread is muted";
    const own = pair === undefined ? [chatThreadKey] : [chatThreadKey, pair];
    const shared = own.flatMap((key) => group(key)).some((key) => !own.includes(key));
    // A job may run beside quiet topics on the thread; a chat linked in joins none.
    if (shared && (pair !== undefined || binding === undefined || store.synced(binding.threadId)))
      return "the Slack thread's answers reach another conversation";
    const paired = pair === undefined ? undefined : store.binding(pair);
    if (paired !== undefined && paired.threadId !== binding?.threadId)
      return "the Office chat already has another T3 thread";
    if (store.openQuestions(chatThreadKey).length > 0)
      return "the Slack thread waits on an answer to the agent's question";
    return undefined;
  }

  /**
   * Why a review may not share `slackKey`'s conversation with `officeKey`, its case's earlier
   * review chat (`legacyReviewChatId`): synced seeds of that chat from one old thread, or both
   * bound to one thread unmuted, synced or quiet as Office linked them (no handoff writes sync),
   * with no open question. `dispatchRefusal` with the pair refuses any third conversation.
   */
  function legacyPairRefusal(
    slackKey: string,
    officeKey: string,
    chatId: string,
  ): string | undefined {
    const slackBinding = store.binding(slackKey);
    const officeBinding = store.binding(officeKey);
    const slackSeed = store.seed(slackKey);
    const officeSeed = store.seed(officeKey);
    const seeded =
      slackBinding === undefined &&
      officeBinding === undefined &&
      slackSeed !== undefined &&
      officeSeed !== undefined &&
      slackSeed.chatId === chatId &&
      officeSeed.chatId === chatId &&
      slackSeed.oldThreadId === officeSeed.oldThreadId;
    const bound =
      slackSeed === undefined &&
      officeSeed === undefined &&
      slackBinding !== undefined &&
      officeBinding?.threadId === slackBinding.threadId &&
      !slackBinding.muted &&
      !officeBinding.muted;
    if (!seeded && !bound)
      return "the Slack thread and the earlier review's Office chat are not one pair here";
    if (seeded && !(slackSeed.sync && officeSeed.sync))
      return "the earlier review's seeds aren't synced; a new thread would carry Office-only turns";
    if (store.openQuestions(officeKey).length > 0)
      return "the earlier review's Office chat waits on an answer to the agent's question";
    return undefined;
  }

  const decide = (id: string, ack: Ack): Ack => {
    save(id, { ...read(id), ack });
    waiting.delete(id);
    return ack;
  };
  const rejected = (id: string, why: string): Ack => {
    log(`Office: Slack command ${id} refused: ${why}.`);
    return decide(id, { id, result: "rejected" });
  };
  const stored = (id: string, threadId: string): Ack =>
    decide(id, { id, result: "stored", threadId, environmentId: environmentOf(threadId) });
  const acked = async (ack: Ack) => {
    await api.mutate("ackSlackCommand", ack);
    return true;
  };

  /** Stored only once the core recorded the job reaching a T3 thread. */
  function settle(id: string, chatThreadKey: string): Ack {
    const threadId = store.deliveredTo(EVENT_PREFIX + id, chatThreadKey);
    return threadId === undefined
      ? rejected(id, "it did not reach a T3 thread")
      : stored(id, threadId);
  }

  /** The saved inbox entry: ids only. `prepare` adds the brief in memory at handoff. */
  const stub = (id: string, chatThreadKey: string): InboundEvent => {
    const [, channelId = "", threadTs = ""] = chatThreadKey.split(":");
    return {
      eventId: EVENT_PREFIX + id,
      chatThreadKey,
      channelId,
      messageId: threadTs,
      kind: "mention",
      addressed: true,
      direct: false,
      author: { userId: "", userName: "", fullName: "" },
      text: "",
      files: [],
      mentions: [],
      mirror: false,
      preparedBy: "office",
    };
  };

  /** Hands the job to the conversation's inbox; true once the core has finished it. */
  async function handOver(id: string, chatThreadKey: string): Promise<boolean> {
    if (!store.isHandled(EVENT_PREFIX + id)) await core.receive(stub(id, chatThreadKey));
    if (store.isHandled(EVENT_PREFIX + id)) return acked(settle(id, chatThreadKey));
    waiting.set(id, [chatThreadKey]);
    return false;
  }

  async function attach(
    id: string,
    command: Extract<PreparedSlackCommand, { kind: "attach" }>,
    officeKey: string,
    slackKey: string,
  ): Promise<boolean> {
    const office = store.binding(officeKey);
    const bound = store.binding(slackKey);
    // Linked before the Office chat has a thread, a Slack reply could start one for it.
    if (office === undefined || (bound === undefined && store.inbox(slackKey, 1).length > 0)) {
      waiting.set(id, [officeKey, slackKey]);
      return false;
    }
    if (bound !== undefined && bound.threadId !== office.threadId)
      return acked(rejected(id, "another T3 thread answers the Slack thread"));
    if (bound?.muted) return acked(rejected(id, "the Slack thread is muted"));
    // Other topics on this thread may stay, linked quietly: nothing may widen who hears what.
    const others = [...group(officeKey), ...group(slackKey)].filter(
      (key) => key !== officeKey && key !== slackKey,
    );
    if (
      others.some((key) => store.binding(key)?.threadId !== office.threadId) ||
      (others.length > 0 && (command.sync || store.synced(office.threadId)))
    )
      return acked(rejected(id, "the chat or Slack thread already reaches another conversation"));
    // Linking again is idempotent; a decided command never links again.
    await core.linkConversations(
      [
        { chatThreadKey: officeKey, channelId: command.chatId, createdByUserId: command.memberId },
        {
          chatThreadKey: slackKey,
          channelId: command.channelId,
          createdByUserId: command.memberId,
        },
      ],
      command.sync,
    );
    return acked(stored(id, office.threadId));
  }

  /** True once Office has the command's ack; false to try again later. */
  async function step(id: string): Promise<boolean> {
    const record = read(id);
    if (record.ack !== undefined) return acked(record.ack);
    if (record.chatThreadKey !== undefined) return handOver(id, record.chatThreadKey);
    const command = await api.mutate("prepareSlackCommand", { id, ...PREPARE });
    if (command.kind === "skip") return acked(rejected(id, "Office no longer offers it"));
    const slackKey = slackKeyOf(command.channelId, command.threadTs);
    if (slackKey === undefined || slack === undefined)
      return acked(rejected(id, "its Slack thread is invalid or Slack is off"));
    // A review in an earlier review's conversation holds its Office chat too.
    const officeKey =
      command.kind === "attach"
        ? `office:${command.chatId}`
        : command.legacyReviewChatId === undefined
          ? undefined
          : `office:${command.legacyReviewChatId}`;
    const keys = officeKey === undefined ? [slackKey] : [officeKey, slackKey];
    const mine = order.get(id) ?? 0;
    for (const [other, held] of waiting)
      if ((order.get(other) ?? 0) < mine && held.some((key) => keys.includes(key))) {
        waiting.set(id, keys);
        return false;
      }
    if (officeKey !== undefined && command.kind === "attach")
      return attach(id, command, officeKey, slackKey);
    if (!/^[CG]/.test(command.channelId))
      return acked(rejected(id, "a job runs only in a workspace channel"));
    if (
      command.kind === "dispatch" &&
      command.reviewOutput !== undefined &&
      !(await core.reviewCanStart(slackKey, command.modelSelection))
    ) {
      waiting.set(id, keys);
      return false;
    }
    save(id, { chatThreadKey: slackKey });
    return handOver(id, slackKey);
  }

  function retryLater(key: string, again: () => void): void {
    if (closed) return;
    const attempt = (tries.get(key) ?? 0) + 1;
    tries.set(key, attempt);
    const ms = Math.min(RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS);
    retries.set(
      key,
      schedule(ms, () => {
        retries.delete(key);
        again();
      }),
    );
  }

  /** Runs `work` on the chain, and again later until it is done; one at a time per key. */
  function attempt(key: string, work: () => Promise<boolean>, failed: string): void {
    if (closed || running.has(key) || retries.has(key)) return;
    running.add(key);
    const again = () => attempt(key, work, failed);
    chain = chain
      .then(work)
      .then(
        (done) => {
          if (!done) return retryLater(key, again);
          tries.delete(key);
          order.delete(key);
        },
        () => {
          log(failed);
          retryLater(key, again);
        },
      )
      .finally(() => running.delete(key));
  }

  /** The feed repeats ids while they run or wait to retry; those don't run again early. */
  function enqueue(id: string): void {
    if (closed || running.has(id) || retries.has(id)) return;
    if (!order.has(id)) order.set(id, sequence++);
    attempt(id, () => step(id), `Office: Slack command ${id} failed; retrying.`);
  }

  /** Done with a verdict: Office took it, or it is given up. Never reported again. */
  function settleVerdict(id: string): true {
    store.transaction(() => {
      const { verdict: _reported, ...rest } = read(id);
      save(id, { ...rest, reported: true });
      store.setMeta(VERDICTS_KEY, JSON.stringify(verdicts().filter((each) => each !== id)));
    });
    return true;
  }

  /**
   * Reports the first line of the review run's final message, read from T3 now, so the text
   * is never saved or logged. False while Office answers `retry`, such as before the ack.
   */
  async function sendVerdict(id: string): Promise<boolean> {
    const { verdict } = read(id);
    if (verdict === undefined) return settleVerdict(id);
    if (now() - verdict.since >= VERDICT_KEEP_MS) {
      log(`Office: dropped Slack command ${id}'s verdict, which Office didn't take in 7 days.`);
      return settleVerdict(id);
    }
    const firstLine = await core.verdictLine(verdict.threadId, verdict.runId);
    if (firstLine === undefined) {
      log(`Office: Slack command ${id}'s review ended with no verdict line; nothing reported.`);
      return settleVerdict(id);
    }
    const { status } = await api.mutate("reportLivePostResult", {
      id,
      threadId: verdict.threadId,
      environmentId: environmentOf(verdict.threadId),
      firstLine,
    });
    if (status !== "accepted" && status !== "ignored") return false;
    log(`Office: Slack command ${id}'s verdict was ${status}.`);
    return settleVerdict(id);
  }

  const reportVerdict = (id: string) =>
    attempt(
      `verdict:${id}`,
      () => sendVerdict(id),
      `Office: reporting Slack command ${id}'s verdict failed; retrying.`,
    );

  /** Saves a completed `livePost` run of exactly this command's conversation once, and reports it. */
  function verdictReady(review: ReviewEnded): void {
    const id = review.commandId;
    const record = read(id);
    if (record.reported === true || record.verdict !== undefined) return;
    if (
      record.chatThreadKey !== review.chatThreadKey ||
      store.deliveredTo(EVENT_PREFIX + id, review.chatThreadKey) !== review.threadId
    ) {
      log(`Office: ${review.runId} is not Slack command ${id}'s review; no verdict reported.`);
      return;
    }
    store.transaction(() => {
      save(id, {
        ...record,
        verdict: { threadId: review.threadId, runId: review.runId, since: now() },
      });
      store.setMeta(VERDICTS_KEY, JSON.stringify([...verdicts(), id]));
    });
    reportVerdict(id);
  }

  async function idle(): Promise<void> {
    for (let current = chain; ; current = chain) {
      await current;
      if (current === chain) return;
    }
  }

  return {
    /**
     * Fills in a dispatch at handoff from Office's current answer, or refuses it: only a
     * command Office's own feed listed for exactly this conversation, still offered as one.
     */
    async prepare(event: InboundEvent): Promise<InboundEvent | undefined> {
      const id = event.eventId.startsWith(EVENT_PREFIX)
        ? event.eventId.slice(EVENT_PREFIX.length)
        : undefined;
      if (id === undefined || read(id).chatThreadKey !== event.chatThreadKey) {
        log(`Office: refused ${event.eventId}, which no Office command sent here.`);
        return undefined;
      }
      const command = await api.mutate("prepareSlackCommand", { id, ...PREPARE });
      if (
        command.kind !== "dispatch" ||
        slackKeyOf(command.channelId, command.threadTs) !== event.chatThreadKey
      ) {
        log(`Office: Slack command ${id} is no longer this job; not sent.`);
        return undefined;
      }
      // A review this bridge can't keep out of Slack never runs as a plain job.
      const output = command.reviewOutput;
      if (output !== undefined && !REVIEW_OUTPUTS.has(output)) {
        log(`Office: Slack command ${id} asks for a review output this bridge doesn't know.`);
        return undefined;
      }
      // Only a review may share its Slack thread with an earlier review's Office chat, and only
      // with exactly that pair as this bridge has it.
      const legacy = command.legacyReviewChatId;
      if (legacy !== undefined && (output === undefined || !OFFICE_CHAT_ID.test(legacy))) {
        log(
          `Office: Slack command ${id} names an earlier review's chat but is no review; not sent.`,
        );
        return undefined;
      }
      const pair = legacy === undefined ? undefined : `office:${legacy}`;
      const refusal =
        (legacy === undefined
          ? undefined
          : legacyPairRefusal(event.chatThreadKey, `office:${legacy}`, legacy)) ??
        (await dispatchRefusal(command.channelId, event.chatThreadKey, command.text, pair));
      if (refusal !== undefined) {
        log(`Office: Slack command ${id} refused: ${refusal}.`);
        return undefined;
      }
      return {
        ...event,
        author: {
          userId: command.memberId,
          userName: command.memberName,
          fullName: command.memberName,
        },
        heading: automatedJobHeading(command.memberName),
        text: command.text,
        title: command.title,
        requestNote: command.instructions,
        ...(command.modelSelection === undefined ? {} : { modelSelection: command.modelSelection }),
        ...(command.workspace === "readOnly" ? { readOnlyWorkspace: true } : {}),
        review: output === undefined ? undefined : { commandId: id, output },
        mirror: false,
      };
    },
    dispatchRefusal,
    verdictReady,
    start(bridge: Bridge): void {
      core = bridge;
      for (const id of verdicts()) reportVerdict(id);
      unsubscribe = followFeed<string>({
        name: "Slack command",
        subscribe: (onIds, onError) => api.subscribeSlackCommands(onIds, onError),
        read: () => api.readSlackCommands(),
        idOf: (id) => id,
        onRows: (ids) => {
          for (const id of ids) enqueue(id);
        },
        log,
        schedule,
        every: options.every,
      });
    },
    idle,
    async close(): Promise<void> {
      closed = true;
      unsubscribe?.();
      for (const cancel of retries.values()) cancel();
      retries.clear();
      await idle();
    },
  };
}
