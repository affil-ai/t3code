/** `slack_start`: post a Slack message for a T3 thread and bind that Slack thread to it. */
import type { Bridge } from "../bridge.ts";
import type { ChatPlatform } from "../platform.ts";
import { isPersonId, slackStartRefusal, type SlackStartRequest } from "../toolServer.ts";
import { slackWorkNote } from "./platform.ts";

export async function startSlackThread(
  deps: {
    readonly access: Parameters<typeof slackStartRefusal>[0];
    /** Set when the bridge serves every channel the bot is a member of (`slack.memberChannels`). */
    readonly isMemberChannel?: ((channelId: string) => Promise<boolean>) | undefined;
    readonly platform: ChatPlatform | undefined;
    readonly core: Pick<Bridge, "attachRefusal" | "attach" | "replyRefusal"> &
      Partial<Pick<Bridge, "slackDmThread">>;
    /**
     * Records the linked machine a thread runs on, or throws when it may not or the thread
     * isn't there. Without it `environmentId` is refused.
     */
    readonly locate?:
      | ((threadId: string, environmentId: string) => Promise<(keep: boolean) => void>)
      | undefined;
  },
  request: SlackStartRequest,
): Promise<string> {
  const listed = deps.access.channelProjects.some((route) => route.channelId === request.channel);
  const memberChannel =
    deps.isMemberChannel === undefined || listed || isPersonId(request.channel)
      ? undefined
      : await deps.isMemberChannel(request.channel);
  const destination = slackStartRefusal(deps.access, request.channel, memberChannel);
  if (destination !== undefined) throw new Error(destination);
  const startConversation = deps.platform?.startConversation;
  if (startConversation === undefined) throw new Error("Slack isn't connected.");
  if (request.environmentId !== undefined) {
    if (deps.locate === undefined)
      throw new Error("This bridge has no linked machines, so slack_start takes no environmentId.");
    const settle = await deps.locate(request.threadId, request.environmentId);
    // The machine is remembered only if the thread ends up bound.
    try {
      const result = await startOn(deps, request, startConversation);
      settle(true);
      return result;
    } catch (error) {
      settle(false);
      throw error;
    }
  }
  return startOn(deps, request, startConversation);
}

async function startOn(
  deps: Parameters<typeof startSlackThread>[0],
  request: SlackStartRequest,
  startConversation: NonNullable<ChatPlatform["startConversation"]>,
): Promise<string> {
  const replace = request.replace === true;
  // Same key shape as slack/host.ts, so a thread already bound elsewhere is refused before posting.
  // A person's DM thread is keyed by its D… channel, which the member id does not give; one the
  // bridge already has bound is found by its ts, so a conflict is refused before anything is
  // posted, as in a channel.
  const replyKey =
    request.replyTo === undefined
      ? undefined
      : isPersonId(request.channel)
        ? deps.core.slackDmThread?.(request.replyTo)
        : `slack:${request.channel}:${request.replyTo}`;
  let refusal: string | undefined;
  try {
    refusal = await deps.core.attachRefusal({
      threadId: request.threadId,
      chatThreadKey: replyKey,
      startingSlackDm: isPersonId(request.channel),
      replace,
    });
  } catch (error) {
    // A thread on a linked machine that the bridge did not start is unknown to it until told.
    if (request.environmentId === undefined && /thread_not_found/.test(String(error)))
      throw new Error(
        `The bridge found no thread ${request.threadId} on its own T3 server. If the thread runs on a linked machine, pass environmentId (the environmentId that t3_environment_read returns there).`,
        { cause: error },
      );
    throw error;
  }
  if (refusal !== undefined) throw new Error(refusal);
  // `replyTo` may be a reply, which posts under a root known only once posted.
  if (request.replyTo !== undefined) {
    const under = await deps.core.replyRefusal(
      isPersonId(request.channel) ? "slack:D" : `slack:${request.channel}:`,
      replyKey,
    );
    if (under !== undefined) throw new Error(under);
  }
  // The key replies arrive under: Slack's thread for the post, so a mention there follows up.
  const chatThreadKey = await startConversation(request.channel, request.text, request.replyTo);
  // A `replyTo` that names a reply lands under its root, which may already go to another thread.
  const taken = await deps.core.attachRefusal({
    threadId: request.threadId,
    chatThreadKey,
    replace,
  });
  if (taken !== undefined) throw new Error(`Posted, but didn't bind: ${taken}`);
  const channelId = chatThreadKey.split(":")[1] ?? request.channel;
  await deps.core.attach({
    chatThreadKey,
    channelId,
    threadId: request.threadId,
    createdByUserId: "",
    note: (chatKey) => slackWorkNote(chatThreadKey, chatKey),
  });
  return `Started a Slack thread (${chatThreadKey}) for thread ${request.threadId}: replies there continue it, and it posts there with chat_post.`;
}
