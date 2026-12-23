import { NotSentError } from "../delivery.ts";
/** Slack as a `ChatPlatform`: what the core needs, on top of the Socket Mode host. */
import {
  type Access,
  type ChannelRoute,
  type ChatPlatform,
  DELIVER_FIRST,
  type OutboundMessage,
  postRules,
  type ThreadRoute,
} from "../platform.ts";
import type { SlackChatHost } from "./host.ts";
import { SLACK_REPLY_STYLE } from "./replyStyle.ts";

/**
 * How the agent acknowledges a request in Slack: the status line, and an eyes reaction
 * only when an answer won't come soon. The tool server refuses a second eyes per request.
 */
export const SLACK_ACKNOWLEDGE =
  "React rarely. Use chat_react (eyes) at most once per request, on the message that asks you for work you won't answer within about a minute. Don't react when you'll answer in this run, or to follow-ups, answers to your questions, thanks, asides or messages not addressed to you. When you take on work, set chat_status to the step you're on, and again at each new step.";

/** Added to the first turn of a chat started by someone in `noReactionUserIds`. */
export const NO_REACT_TO_STARTER =
  "The person who started this chat asked not to get reactions: don't react to their messages (no chat_react, eyes included).";

/** Tells the agent how its answer reaches Slack, once per thread. */
export function slackFirstTurnNote(chatKey: string): string {
  return [
    postRules("Slack thread"),
    SLACK_ACKNOWLEDGE,
    DELIVER_FIRST,
    SLACK_REPLY_STYLE,
    "To mention someone there, write <@USERID>, such as <@U0123ABCD>.",
    `The chat tools take chatKey "${chatKey}". chat_post sends text, files from your workspace, or both; chat_react takes the message id and an emoji name.`,
  ].join(" ");
}

/** What a thread that started its own Slack thread is told, with the key for the chat tools. */
export function slackWorkNote(chatThreadKey: string, chatKey: string): string {
  return [
    `You started a Slack thread (${chatThreadKey}). Replies there continue this thread.`,
    slackFirstTurnNote(chatKey),
    `Chat key: ${chatKey}`,
  ].join("\n\n");
}

/**
 * Slack for the bridge core. `host` is read on each call, so the core can be
 * built before Slack connects; a call before then throws.
 */
const live = <T>(value: T | (() => T)): T =>
  typeof value === "function" ? (value as () => T)() : value;

// Match stock T3 hostedThreadLink. IDs may already contain literal percent escapes.
function hostedSegment(id: string): string {
  return encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function slackPlatform(options: {
  readonly localEnvironmentId?: string;
  readonly host: () => SlackChatHost | undefined;
  readonly access: Access;
  /** Routes may be given as functions, read on every message, so a reloaded config applies without a restart. */
  readonly channelRoutes: ReadonlyArray<ChannelRoute> | (() => ReadonlyArray<ChannelRoute>);
  readonly directRoute?: ThreadRoute | (() => ThreadRoute | undefined) | undefined;
  /** Continue threads the bot posted in that the bridge has no record of; see `slack.adoptOwnThreads`. */
  readonly adoptOwnThreads?: boolean | undefined;
  /** Where a mention in an unlisted channel the bot is a member of starts; see `slack.memberChannels`. */
  readonly memberRoute?: ThreadRoute | (() => ThreadRoute | undefined) | undefined;
  /**
   * Who `allowEveryone` admits. `workspace` (the default): full members only. `person`: anyone
   * who can reach the app, guests and Slack Connect users included; bots stay out.
   */
  readonly eligibility?: "workspace" | "person";
  /** Slack member ids of people who don't want reactions; the agent is told when they start a chat. */
  readonly noReactionUserIds?: ReadonlyArray<string> | undefined;
  /** Told of each post once Slack confirmed it. */
  readonly onPosted?: ((message: OutboundMessage, messageTs?: string) => void) | undefined;
}): ChatPlatform {
  const connected = () => {
    const host = options.host();
    if (host === undefined) throw new NotSentError("Slack is not connected yet.");
    return host;
  };
  return {
    id: "slack",
    name: "Slack",
    place: "Slack thread",
    access: options.access,
    isEligible: (userId) =>
      options.eligibility === "person"
        ? connected().isPerson(userId)
        : connected().isWorkspaceMember(userId),
    get channelRoutes() {
      return live(options.channelRoutes);
    },
    ...(options.memberRoute === undefined
      ? {}
      : {
          memberRoute: async (channelId: string) => {
            const route = live(options.memberRoute);
            return route !== undefined && (await connected().isMemberChannel(channelId))
              ? route
              : undefined;
          },
        }),
    get directRoute() {
      return live(options.directRoute);
    },
    person: (userId, name) => `${name} (<@${userId}>)`,
    firstTurnNote: (chatKey, start) =>
      options.noReactionUserIds?.includes(start.author.userId)
        ? `${slackFirstTurnNote(chatKey)} ${NO_REACT_TO_STARTER}`
        : slackFirstTurnNote(chatKey),
    refusal: (userId) =>
      `Sorry, you can't use this bot yet. Ask whoever runs it to add your Slack member ID (${userId}) to its allowed users.`,
    post: async (message) => {
      const { confirmed, messageTs } = await connected().post(message);
      if (!confirmed) return;
      try {
        options.onPosted?.(message, messageTs);
      } catch {
        // The post is in Slack: what follows it never fails it, so it is never sent again.
      }
    },
    react: (reaction) => connected().react(reaction),
    postBlocks: (message) => connected().postBlocks(message),
    updateBlocks: (message) => connected().updateBlocks(message),
    // Before Slack connects there is no status to set.
    setState: async (chatThreadKey, state, text) =>
      options.host()?.setState(chatThreadKey, state, text),
    rename: (chatThreadKey, title) => connected().rename(chatThreadKey, title),
    download: (url) => connected().download(url),
    history: (chatThreadKey, messageId) => connected().history(chatThreadKey, messageId),
    message: (chatThreadKey, messageId) => connected().message(chatThreadKey, messageId),
    ...(options.adoptOwnThreads
      ? { tookPart: (chatThreadKey, messageId) => connected().tookPart(chatThreadKey, messageId) }
      : {}),
    bound: (chatThreadKey) => connected().follow(chatThreadKey),
    threadStarted: async (chatThreadKey, threadId, remote, authorId) => {
      const environment = remote ?? options.localEnvironmentId;
      if (!environment) return;
      const channel = chatThreadKey.split(":")[1] ?? "";
      const host = connected();
      // Skip Slack Connect channels and DMs from guests or external users.
      const internal = channel.startsWith("D")
        ? await host.isWorkspaceMember(authorId)
        : await host.isMemberChannel(channel);
      if (!internal) return;
      const url = `https://app.t3.codes/threads/${hostedSegment(environment)}/${hostedSegment(threadId)}`;
      await host.postBlocks({
        chatThreadKey,
        text: "Agent started. Open in T3 Code",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: "*Agent started*" },
          },
          {
            type: "actions",
            elements: [
              {
                type: "button",
                action_id: "open_t3_thread",
                text: { type: "plain_text", text: "Open in T3 Code" },
                url,
              },
            ],
          },
        ],
      });
    },
    silentByDefault: true,
    backgroundStatus: true,
    startConversation: (channel, text, replyTo) => connected().startThread(channel, text, replyTo),
  };
}
