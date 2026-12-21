// @effect-diagnostics globalTimers:off -- A plain Node channel; Convex owns its subscription.
/**
 * Office's Slack commands: `attach` links an Office chat's T3 thread to a Slack thread, and
 * `dispatch` hands an Office job to a Slack thread's conversation as one request. Office's
 * feed lists pending ids; each is prepared, carried out and acked once, across restarts.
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

type Ack = OfficeMutations["ackSlackCommand"]["args"];

/**
 * Ids only, never the brief: the Slack conversation a dispatch went to, so its inbox entry is
 * found again after a restart, and once decided the ack, which every later try repeats.
 */
interface CommandRecord {
  readonly chatThreadKey?: string;
  readonly ack?: Ack;
}

const recordKey = (id: string) => `office_command:${id}`;
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;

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
}) {
  const { api, store, slack, log } = options;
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
  let feedFailing = false;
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
    decide(id, {
      id,
      result: "stored",
      threadId,
      environmentId: store.threadEnvironment(threadId) ?? options.localEnvironmentId,
    });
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
    const command = await api.mutate("prepareSlackCommand", { id });
    if (command.kind === "skip") return acked(rejected(id, "Office no longer offers it"));
    const slackKey = slackKeyOf(command.channelId, command.threadTs);
    if (slackKey === undefined || slack === undefined)
      return acked(rejected(id, "its Slack thread is invalid or Slack is off"));
    const officeKey = command.kind === "attach" ? `office:${command.chatId}` : undefined;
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
    save(id, { chatThreadKey: slackKey });
    return handOver(id, slackKey);
  }

  function retryLater(id: string): void {
    if (closed) return;
    const attempt = (tries.get(id) ?? 0) + 1;
    tries.set(id, attempt);
    const ms = Math.min(RETRY_MS * 2 ** (attempt - 1), MAX_RETRY_MS);
    retries.set(
      id,
      schedule(ms, () => {
        retries.delete(id);
        enqueue(id);
      }),
    );
  }

  /** The feed repeats ids while they run or wait to retry; those don't run again early. */
  function enqueue(id: string): void {
    if (closed || running.has(id) || retries.has(id)) return;
    if (!order.has(id)) order.set(id, sequence++);
    running.add(id);
    chain = chain
      .then(() => step(id))
      .then(
        (done) => {
          if (!done) return retryLater(id);
          tries.delete(id);
          order.delete(id);
        },
        () => {
          log(`Office: Slack command ${id} failed; retrying.`);
          retryLater(id);
        },
      )
      .finally(() => running.delete(id));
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
      const command = await api.mutate("prepareSlackCommand", { id });
      if (
        command.kind !== "dispatch" ||
        slackKeyOf(command.channelId, command.threadTs) !== event.chatThreadKey
      ) {
        log(`Office: Slack command ${id} is no longer this job; not sent.`);
        return undefined;
      }
      const refusal = await dispatchRefusal(command.channelId, event.chatThreadKey, command.text);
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
        mirror: false,
      };
    },
    dispatchRefusal,
    start(bridge: Bridge): void {
      core = bridge;
      unsubscribe = api.subscribeSlackCommands(
        (ids) => {
          feedFailing = false;
          for (const id of ids) enqueue(id);
        },
        () => {
          if (!feedFailing) log("Office: the Slack command feed failed; waiting for Office.");
          feedFailing = true;
        },
      );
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
