/**
 * Where a peer's work may go. A submission names a Slack thread; these rules decide whether the
 * peer may reach it, from the config's channels and what the bridge already has on record. Each
 * refusal is a reason in plain words, without any text of the work.
 */
import { type Bridge, routeFor } from "../bridge.ts";
import type { ChatPlatform } from "../platform.ts";
import type { BridgeStore } from "../store.ts";
import type { PeerConfig } from "./config.ts";
import type { PeerLink } from "./protocol.ts";

/** A granted channel's thread, from its key; direct messages never match. */
const CHANNEL_THREAD = /^slack:([CG][A-Z0-9]{2,30}):(\d{9,11}\.\d{1,6})$/;

export const slackKeyOf = (link: Pick<PeerLink, "channelId" | "threadTs">): string =>
  `slack:${link.channelId}:${link.threadTs}`;

export function createGrants(options: {
  readonly config: PeerConfig;
  readonly store: BridgeStore;
  readonly slack: ChatPlatform | undefined;
  readonly core: () => Bridge;
  /** The conversation a Slack thread was started for, when the peer had it started. */
  readonly rootOwner: (slackKey: string) => string | undefined;
}) {
  const { config, store, slack } = options;

  /** Every conversation that shares turns or answers with this one, itself included. */
  const group = (key: string): ReadonlyArray<string> => {
    const binding = store.binding(key);
    const seed = store.seed(key);
    return [
      key,
      ...(binding
        ? store.bindingsForThread(binding.threadId).map((each) => each.chatThreadKey)
        : []),
      ...options.core().linkedConversations(key),
      ...(seed ? store.seeds(seed.chatId).map((each) => each.chatThreadKey) : []),
    ];
  };

  /** The channel and thread of a Slack conversation the peer may know of. */
  function grantedThread(key: string): { channelId: string; threadTs: string } | undefined {
    const match = CHANNEL_THREAD.exec(key);
    return match !== null && config.channels.includes(match[1]!)
      ? { channelId: match[1]!, threadTs: match[2]! }
      : undefined;
  }

  /** The two are linked just so already: naming the link again gives the peer nothing new. */
  function linkedAlready(peerKey: string, slackKey: string, sync: boolean): boolean {
    const mine = store.binding(peerKey);
    if (mine !== undefined)
      return (
        store.binding(slackKey)?.threadId === mine.threadId && store.synced(mine.threadId) === sync
      );
    const seed = store.seed(peerKey);
    const other = store.seed(slackKey);
    return (
      seed !== undefined &&
      other !== undefined &&
      seed.chatId === other.chatId &&
      seed.oldThreadId === other.oldThreadId &&
      seed.sync === sync &&
      other.sync === sync
    );
  }

  /** Whether the peer may name this link at all; an old link outside its channels still counts. */
  const mayLink = (peerKey: string, link: PeerLink): boolean =>
    slack !== undefined &&
    (grantedThread(slackKeyOf(link)) !== undefined ||
      linkedAlready(peerKey, slackKeyOf(link), link.sync));

  /** Why the two may not be linked now, or nothing when they may. */
  function linkRefusal(peerKey: string, link: PeerLink): string | undefined {
    if (!mayLink(peerKey, link)) return "the Slack channel is not one this peer may use";
    const slackKey = slackKeyOf(link);
    if (linkedAlready(peerKey, slackKey, link.sync)) return undefined;
    const owner = options.rootOwner(slackKey);
    if (owner !== undefined && owner !== peerKey)
      return "the Slack thread was started for another conversation";
    const mine = store.binding(peerKey);
    const theirs = store.binding(slackKey);
    if (theirs?.muted) return "the Slack thread is muted";
    if (mine !== undefined && theirs !== undefined && mine.threadId !== theirs.threadId)
      return "another T3 thread answers the Slack thread";
    const threadId = mine?.threadId ?? theirs?.threadId;
    // Other topics on the thread may stay, linked quietly: nothing may widen who hears what.
    const others = [...group(peerKey), ...group(slackKey)].filter(
      (key) => key !== peerKey && key !== slackKey,
    );
    if (
      others.length > 0 &&
      (threadId === undefined ||
        link.sync ||
        store.synced(threadId) ||
        others.some((key) => store.binding(key)?.threadId !== threadId))
    )
      return "the chat or Slack thread already reaches another conversation";
    return undefined;
  }

  /** Whether the peer may start Slack threads in this channel. */
  const mayStart = (channelId: string): boolean =>
    slack?.startConversation !== undefined && config.channels.includes(channelId);

  /** Why this conversation may not get a new Slack thread now, or nothing when it may. */
  function rootRefusal(peerKey: string, channelId: string): string | undefined {
    if (!mayStart(channelId)) return "the Slack channel is not one this peer may use";
    // A new thread would join, or widen, whatever already hears this conversation.
    if (group(peerKey).some((key) => key !== peerKey))
      return "the chat already reaches another conversation";
    return undefined;
  }

  /** Links the two. The caller has checked `linkRefusal`. */
  async function link(peerKey: string, wanted: PeerLink, actorId: string): Promise<void> {
    const slackKey = slackKeyOf(wanted);
    if (linkedAlready(peerKey, slackKey, wanted.sync)) return;
    await options.core().linkConversations(
      [
        {
          chatThreadKey: peerKey,
          channelId: peerKey.slice(config.name.length + 1),
          createdByUserId: actorId,
        },
        { chatThreadKey: slackKey, channelId: wanted.channelId, createdByUserId: actorId },
      ],
      wanted.sync,
    );
  }

  /**
   * Whether a Slack message with the job's text would have a route here: a channel with routes of
   * its own needs one matching the text, and only other channels take a member route. A failed
   * membership read throws, so the core tries the handoff again rather than refusing it.
   */
  async function routed(channelId: string, text: string): Promise<boolean> {
    if (slack === undefined) return false;
    const routes = slack.channelRoutes ?? [];
    return routes.some((route) => route.channelId === channelId)
      ? routeFor(routes, channelId, text) !== undefined
      : (await slack.memberRoute?.(channelId)) !== undefined;
  }

  /**
   * Why text no person typed may not run in this Slack thread now, or nothing when it may. `pair`
   * is the peer's own conversation joined with the thread: those two may reach each other, and
   * nothing else may reach either.
   */
  async function jobRefusal(
    slackKey: string,
    text: string,
    pair?: string,
  ): Promise<string | undefined> {
    const thread = grantedThread(slackKey);
    if (thread === undefined) return "the Slack channel is not one this peer may use";
    if (!(await routed(thread.channelId, text)))
      return "its channel has no route for it on this bridge";
    const binding = store.binding(slackKey);
    if (binding?.muted) return "the Slack thread is muted";
    const own = pair === undefined ? [slackKey] : [slackKey, pair];
    const shared = own.flatMap((key) => group(key)).some((key) => !own.includes(key));
    // A job may run beside quiet topics on the thread; a conversation joined in shares it with none.
    if (shared && (pair !== undefined || binding === undefined || store.synced(binding.threadId)))
      return "the Slack thread's answers reach another conversation";
    const paired = pair === undefined ? undefined : store.binding(pair);
    if (paired !== undefined && paired.threadId !== binding?.threadId)
      return "the peer's conversation already has another T3 thread";
    if (store.openQuestions(slackKey).length > 0)
      return "the Slack thread waits on an answer to the agent's question";
    return undefined;
  }

  /**
   * Why a private job may not run in the conversation `slackKey` shares with `peerKey`, its case's
   * earlier chat: the two must be exactly one pair already, waiting as seeds or bound, with
   * nothing asked. `jobRefusal` with the pair refuses any third conversation.
   */
  function legacyRefusal(slackKey: string, peerKey: string): string | undefined {
    const chatId = peerKey.slice(config.name.length + 1);
    const [slackSeed, peerSeed] = [store.seed(slackKey), store.seed(peerKey)];
    const [slackBinding, peerBinding] = [store.binding(slackKey), store.binding(peerKey)];
    const seeded =
      slackBinding === undefined &&
      peerBinding === undefined &&
      slackSeed?.chatId === chatId &&
      peerSeed?.chatId === chatId &&
      slackSeed.oldThreadId === peerSeed.oldThreadId;
    const bound =
      slackSeed === undefined &&
      peerSeed === undefined &&
      slackBinding !== undefined &&
      peerBinding?.threadId === slackBinding.threadId &&
      !slackBinding.muted &&
      !peerBinding.muted;
    if (!seeded && !bound) return "the Slack thread and the earlier chat are not one pair here";
    if (seeded && !(slackSeed.sync && peerSeed.sync))
      return "the earlier chat isn't synced; a new thread would carry its private turns";
    if (store.openQuestions(peerKey).length > 0)
      return "the earlier chat waits on an answer to the agent's question";
    return undefined;
  }

  /**
   * True while the Slack thread has a message of its own on the way to a first T3 thread. Linking
   * now would pull that message into the peer's thread.
   */
  const starting = (peerKey: string, link: PeerLink): boolean => {
    const slackKey = slackKeyOf(link);
    return (
      store.binding(slackKey) === undefined &&
      !options.core().linkedConversations(peerKey).includes(slackKey) &&
      store.inbox(slackKey, 1).length > 0
    );
  };

  return {
    grantedThread,
    mayLink,
    mayStart,
    rootRefusal,
    linkRefusal,
    starting,
    link,
    jobRefusal,
    legacyRefusal,
  };
}
