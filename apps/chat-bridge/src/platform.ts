/**
 * What the core needs from a chat platform beyond Chat SDK: access, routes,
 * how it reads to the agent, and optional extras. Chat thread keys start with
 * the platform id and a colon (`slack:…`, `imessage:42`).
 */
import type { PlanStep, RunStep } from "./activity.ts";
import type { EarlierMessage, InboundEvent, SessionState, TurnOutcome } from "./bridge.ts";

export class RetryAfter extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number, why = "Conversation history is being compacted.") {
    super(why);
    this.retryAfterMs = retryAfterMs;
  }
}

/** Where a new thread goes: a T3 project, and optionally a new worktree. */
/** One machine of a pool: a linked machine and the project on it. */
export interface PoolMachine {
  readonly environmentId: string;
  readonly projectId: string;
}

export interface ThreadRoute {
  /** With a `pool`, its first member's project, until a member is chosen for a new chat. */
  readonly projectId: string;
  /**
   * The linked machine the project is on, as the T3 server's `t3_environment_links` names it.
   * Without it, the T3 server itself, or `t3EnvironmentId` when that is set.
   */
  readonly environmentId?: string | undefined;
  /**
   * Machines a new chat may start on; the least loaded one that answers takes it (`pool.ts`).
   * Without it, `environmentId`.
   */
  readonly pool?: ReadonlyArray<PoolMachine> | undefined;
  /** Start each thread in a new worktree from this branch on origin, such as "dev". Without it, the project's checkout. */
  readonly worktreeFrom?: string | undefined;
  /**
   * Start the thread's worktree from this commit instead, by full SHA: links into the
   * machine's read-only checkout. Set only by `Bridge.launchRoute`, for an Office job that never
   * changes the repository. The project, and so what the agent may use, stays the route's.
   */
  readonly readOnlyBase?: string | undefined;
  /** Added to the thread's first turn, such as limits on what the agent may run. */
  readonly note?: string | undefined;
}

/** A channel's route. A channel may have several; the first that matches wins. */
export interface ChannelRoute extends ThreadRoute {
  /** Also place new Office conversations linked to this Slack channel here. */
  readonly routeOffice?: boolean;
  readonly channelId: string;
  /** Only messages containing this text, any case, such as "[webapp]". Without it, any message. */
  readonly match?: string | undefined;
}

/** Who may use the bot on one platform. */
export interface Access {
  /** Always allowed. */
  readonly allowedUserIds: ReadonlyArray<string>;
  /** Also allow everyone the platform counts as eligible; see `ChatPlatform.isEligible`. */
  readonly allowEveryone?: boolean | undefined;
}

export interface OutboundFile {
  readonly data: Buffer;
  readonly filename: string;
}

/**
 * What a message is for: the run's final `answer` (or a notice ending the
 * exchange), a `question` that waits for the person, or an `update` mid-run.
 * Linear ends a session's turn only on an answer; others post all alike.
 */
export type OutboundKind = "answer" | "question" | "update";

export interface OutboundMessage {
  /** Stable delivery identity, independent of the message text. */
  readonly eventId?: string | undefined;
  readonly chatThreadKey: string;
  readonly text: string;
  readonly files?: ReadonlyArray<OutboundFile> | undefined;
  /** Without it, an answer. */
  readonly kind?: OutboundKind | undefined;
  /** The kind the agent gave `chat_post`; the core reads it, platforms don't. */
  readonly postKind?: PostKind | undefined;
  /** A question's options, for platforms that offer them to pick; `text` has them numbered. */
  readonly choices?:
    | { readonly question: string; readonly options: ReadonlyArray<string> }
    | undefined;
}

/**
 * A final message that is only this posts nothing. Claude Code answers a run
 * that ends with no text by asking for a visible reply, so ending silently
 * isn't enough to stay quiet.
 */
export const QUIET_REPLY = "NO_REPLY";

/** True for a final message that asks to post nothing, allowing stray quotes, backticks or a full stop. */
export const isQuietReply = (text: string): boolean =>
  text.trim().replace(/^[`"']+|[`"'.]+$/g, "") === QUIET_REPLY;

/**
 * The idle fallback in a `silentByDefault` conversation, told to the agent so a
 * decision to stay quiet ends in NO_REPLY rather than a note that gets posted.
 */
export const FALLBACK_RULE = [
  "In Slack, use the conversation to tell when someone is asking you a follow-up, even without an @mention. If you answer a question or carry out a request, use chat_post to send the answer or result once before ending the turn. Stay quiet during side conversations between other people.",
  "Do not rely on automatic posting. For a mention or direct message, the bridge posts your final message once if you haven't posted the answer. An acknowledgement before doing the work doesn't count as an answer.",
  `When you decide a message needs no reply, make your whole final message exactly ${QUIET_REPLY} and nothing is posted.`,
].join(" ");

/**
 * How the agent stays quiet, and how to treat wake-ups from its subagents and background work.
 * Wakes that restated earlier posts were the bridge's repeats in practice (a "second check"
 * wake re-posting the first answer and its question), so the rule is "only what's new".
 */
export const QUIET_RULES = [
  `If a run needs no reply, make your whole final message exactly ${QUIET_REPLY} and nothing is posted.`,
  "A subagent or background command can wake you more than once, and a wake can come before its work is done. While it runs, don't promise to post a recap when it reports.",
  "Every post says only what is new since your last post in this chat: never restate what you already posted, and never re-ask a question you already asked.",
  `When a wake adds nothing new, or only says the work is still going, answer ${QUIET_REPLY}.`,
].join(" ");

/** The person waits on their deliverable, not on the repository's gates. Office repeats it per request; Slack says it on a thread's first turn. */
export const DELIVER_FIRST =
  "Send the requester's deliverable (files with chat_post, or the answer) as soon as it is built and checked. Run repository gates after that, or skip them for draft-only changes. Tell delegated agents the same.";

/**
 * What a `chat_post` is for, on a platform that is `silentByDefault`. The agent
 * names it on each post; the bridge keeps nothing about it between turns.
 */
export const POST_KINDS = ["question", "blocked", "done", "answer"] as const;
export type PostKind = (typeof POST_KINDS)[number];

/**
 * How the agent speaks in a `silentByDefault` conversation: only on a question,
 * a blocker, the result, or a direct answer. Progress shows in the status line.
 */
export function postRules(place: string): string {
  return [
    `Only chat_post reaches this ${place}. Each post names its kind:`,
    "`question` when you need a person to decide or tell you something;",
    "`blocked` when you can't go on until someone acts;",
    "`done` with the result once the request is finished;",
    "`answer` for a direct reply to something a person asked you.",
    "Between those, work silently: the status line shows your progress. Post a result once you have it, in place of a promise to report later.",
    "A wake from a subagent or background work posts only when it brings a question, a blocker or the result.",
    "Read every message in the conversation; post only for those addressed to you that need your answer.",
    FALLBACK_RULE,
  ].join(" ");
}

/**
 * Added to a conversation's first turn where the platform asks for it, so the
 * person hears back in the agent's own words before long work.
 */
export const ACKNOWLEDGE_FIRST = [
  "Unless your full answer will be ready within about 15 seconds, first use chat_post to send one short sentence, in your own words, saying what you're about to do; no canned phrase. Then do the work and post the result.",
  `Never end a turn addressed to you with ${QUIET_REPLY} while work continues.`,
].join("\n");

export interface Reaction {
  readonly chatThreadKey: string;
  /** The message id the turn showed. */
  readonly messageId: string;
  /** An emoji name without colons, such as `eyes`. */
  readonly emoji: string;
}

/** A message the bridge posts with blocks, such as a question with buttons. */
export interface BlockMessage {
  readonly chatThreadKey: string;
  /** Shown in notifications, and where blocks can't be. */
  readonly text: string;
  readonly blocks: ReadonlyArray<Record<string, unknown>>;
}

/** What became of a private DM. `unknown`: it may have been sent, so it is never sent again. */
export type DirectSend =
  | { readonly kind: "sent"; readonly chatThreadKey: string }
  | { readonly kind: "refused"; readonly code: string }
  | { readonly kind: "unknown" };

/** Private DMs from an agent to a teammate; see `slack/teammateDm.ts`. */
export interface TeammateDms {
  /** Whether this person is an active teammate the bridge may DM. A failed lookup throws. */
  readonly isTeammate: (userId: string) => Promise<boolean>;
  /** Sends one DM, once. `tag` travels with it, unseen. */
  readonly send: (message: {
    readonly userId: string;
    readonly text: string;
    readonly tag: string;
  }) => Promise<DirectSend>;
  /** The tag of the bot's own message that starts this DM thread, if it has one. */
  readonly tagOf: (chatThreadKey: string) => Promise<string | undefined>;
}

export interface ChatPlatform {
  readonly teammateDms?: TeammateDms | undefined;
  /** The chat thread key prefix, such as "slack". */
  readonly id: string;
  /** As people and agents know it, such as "Slack". */
  readonly name: string;
  /** What one conversation is called, such as "Slack thread" or "iMessage conversation". */
  readonly place: string;
  readonly access: Access;
  /**
   * With `allowEveryone`, whether this person counts, such as a full member
   * of the Slack workspace. Without it, everyone counts.
   */
  readonly isEligible?: (userId: string) => Promise<boolean>;
  /** Routes for messages outside a bound thread that aren't direct. */
  readonly channelRoutes?: ReadonlyArray<ChannelRoute>;
  /**
   * The route for a channel with no `channelRoutes` entry that the platform serves anyway,
   * such as a Slack channel the bot is a member of. Without it, only routed channels.
   */
  readonly memberRoute?: (channelId: string) => Promise<ThreadRoute | undefined>;
  /** Where a new direct conversation starts. Without it, new direct conversations are ignored. */
  readonly directRoute?: ThreadRoute | undefined;

  /** A person as the agent sees them in a turn, with whatever it needs to mention them. */
  readonly person: (userId: string, name: string) => string;
  /** How the agent's answers reach the conversation and how it uses the chat tools, once per thread. */
  readonly firstTurnNote: (chatKey: string, event: InboundEvent) => string;
  /** Why someone can't use the bot, and what to ask for. */
  readonly refusal: (userId: string) => string;
  /** Refreshes request context just before handoff, without saving it to the inbox. Undefined rejects it. */
  readonly prepare?: (event: InboundEvent) => Promise<InboundEvent | undefined>;
  /** A tagged, externally owned thread receives this message without a bridge binding or answer watch. */
  readonly feedbackTarget?: (
    event: InboundEvent,
  ) => Promise<{ threadId: string; note: string } | undefined>;
  /**
   * Associates prepared resources with the accepted run, including steers.
   * Called again after a restart until it succeeds, and before the run's end is reported.
   */
  readonly dispatched?: (eventId: string, runId: string) => Promise<void>;
  /**
   * Releases resources for this run, without touching a concurrent run's, once the run
   * and the delegated work it started have settled (or following that work stopped).
   */
  readonly runEnded?: (chatThreadKey: string, runId: string) => Promise<void>;
  /**
   * A `livePost` review this platform prepared completed in `runId` (`InboundEvent.review`).
   * Saves what to report before returning, then reports the run's verdict line once on its own.
   */
  readonly reviewEnded?: (review: {
    readonly commandId: string;
    readonly chatThreadKey: string;
    readonly threadId: string;
    readonly runId: string;
  }) => void;

  /**
   * The run's final message isn't posted: only the agent's `chat_post`, the
   * questions T3 relays and a failed or stopped run's notice reach the
   * conversation. Absent: the final message is the answer, as on Linear.
   */
  readonly silentByDefault?: boolean;
  /**
   * On a `silentByDefault` platform, whether a person's message asks the agent for an
   * answer, so the final message is posted if the thread goes idle without one. Absent:
   * `addressed`, such as a Slack mention or DM.
   */
  readonly asksForAnswer?: (event: InboundEvent) => boolean;
  /** Posts an answer or a notice. */
  readonly post: (message: OutboundMessage) => Promise<void>;
  /** Reacts to a message; absent when the platform can't. */
  readonly react?: (reaction: Reaction) => Promise<void>;
  /**
   * Where reactions exist but nobody sees them, what `chat_react` tells the
   * agent instead of reacting, such as how else to acknowledge.
   */
  readonly reactionsUnseen?: string;
  /**
   * Posts a question with buttons and returns its message id. Without it,
   * questions are posted as text and answered by replying.
   */
  readonly postBlocks?: (message: BlockMessage) => Promise<string>;
  /** Replaces a message posted with `postBlocks`. */
  readonly updateBlocks?: (message: BlockMessage & { readonly messageId: string }) => Promise<void>;
  /**
   * Shows the conversation's agent state, and what it is doing while it
   * processes. `active` after a turn carries how the turn ended.
   */
  readonly setState?: (
    chatThreadKey: string,
    state: SessionState,
    text: string,
    outcome?: TurnOutcome,
  ) => Promise<void>;
  /** Lists one finished step of the run, such as a command it ran; absent where steps show only as the state's text. */
  readonly step?: (chatThreadKey: string, step: RunStep) => Promise<void>;
  /** Shows the run's to-do list, replaced whole on each change; absent where it isn't shown. */
  readonly plan?: (chatThreadKey: string, steps: ReadonlyArray<PlanStep>) => Promise<void>;
  /** Sets the conversation's title to the T3 thread's. */
  readonly rename?: (chatThreadKey: string, title: string) => Promise<void>;
  /** Downloads a file on an inbound message. Without it, files are named but not imported. */
  readonly download?: (url: string) => Promise<Uint8Array>;
  /** The messages before `messageId`, oldest first, read when a message starts a binding. */
  readonly history?: (
    chatThreadKey: string,
    messageId: string,
  ) => Promise<ReadonlyArray<EarlierMessage>>;
  /** One message of the conversation, for telling the agent what a reaction was on. */
  readonly message?: (
    chatThreadKey: string,
    messageId: string,
  ) => Promise<{ readonly name: string; readonly own: boolean; readonly text: string } | undefined>;
  /**
   * Whether the bot posted in the thread before `messageId`. When present, a reply in a thread
   * the bridge has no record of, but the bot took part in, starts a thread that continues it:
   * for a bridge whose record of earlier conversations was left behind on another server.
   */
  readonly tookPart?: (chatThreadKey: string, messageId: string) => Promise<boolean>;
  /**
   * Starts a new conversation for a thread that asks for one, such as a Slack
   * thread under an opening message, and returns its chat thread key. With
   * `replyTo`, the opening message is a reply under that existing message.
   */
  readonly startConversation?: (where: string, text: string, replyTo?: string) => Promise<string>;
  /**
   * A run ended without an answer: `NO_REPLY` or no final message. Ends
   * anything still waiting on one, such as a Linear session showing the
   * agent at work.
   */
  readonly quiet?: (chatThreadKey: string) => Promise<void>;
  /** Only for a new chat launch, never an attachment, resume or follow-up. */
  readonly threadStarted?: (
    chatThreadKey: string,
    threadId: string,
    environmentId: string | undefined,
    authorId: string,
  ) => Promise<void>;
  /** Called once a conversation is bound, so the platform can follow it. */
  readonly bound?: (chatThreadKey: string) => Promise<void>;
  /** The first turn, which starts the T3 thread, carries `ACKNOWLEDGE_FIRST`; follow-ups don't. */
  readonly acknowledgeFirst?: boolean;
  /**
   * While a thread's delegated work goes on after its turn ended, `setState`
   * shows `processing` with `BACKGROUND_STATUS`, refreshed, and `active` once
   * the work settles. Absent: the state stays as the turn left it.
   */
  readonly backgroundStatus?: boolean;
}

/** The status text while delegated work goes on after the turn. */
export const BACKGROUND_STATUS = "Working in the background…";

/**
 * Reacts on the conversation's platform for `chat_react`. Returns what to tell
 * the agent instead where reactions exist but nobody sees them.
 */
export async function reactOn(
  platforms: ReadonlyArray<ChatPlatform>,
  reaction: Reaction,
): Promise<string | undefined> {
  const platform = platformFor(platforms, reaction.chatThreadKey);
  if (platform.reactionsUnseen !== undefined) return platform.reactionsUnseen;
  if (platform.react === undefined) throw new Error(`${platform.name} has no reactions.`);
  await platform.react(reaction);
  return undefined;
}

/** The platform a chat thread key belongs to. */
export function platformFor(
  platforms: ReadonlyArray<ChatPlatform>,
  chatThreadKey: string,
): ChatPlatform {
  const id = chatThreadKey.slice(0, chatThreadKey.indexOf(":"));
  const platform = platforms.find((each) => each.id === id);
  if (platform === undefined) throw new Error(`No chat platform for ${chatThreadKey}.`);
  return platform;
}
