import type { Binding, BridgeStore } from "../store.ts";
import type { T3Tools } from "../t3Client.ts";
import type { SlackChatHost } from "./host.ts";

export interface SlackLookup {
  readonly host: Pick<SlackChatHost, "isMemberChannel" | "messageRoot" | "workspaceUrl">;
  readonly store: Pick<BridgeStore, "binding" | "threadEnvironment" | "recipients">;
  readonly localEnvironmentId: string;
  readonly t3: Pick<T3Tools, "call">;
}

function parsePermalink(value: string, workspaceUrl: string) {
  const invalid = new Error(
    "Use a channel message permalink from this Slack workspace, with an unambiguous parent.",
  );
  const match =
    /^https:\/\/([a-z0-9-]+(?:\.enterprise)?\.slack\.com)\/archives\/([CG][A-Z0-9]{2,20})\/p([0-9]{9,12})([0-9]{6})\/?(?:[?#]|$)/.exec(
      value,
    );
  if (
    !match ||
    value.length > 2048 ||
    !URL.canParse(workspaceUrl) ||
    new URL(workspaceUrl).hostname !== match[1]
  )
    throw invalid;
  const url = new URL(value);
  const channel = match[2]!;
  const message = `${match[3]}.${match[4]}`;
  const param = (key: string) => {
    const values = url.searchParams.getAll(key);
    if (values.length > 1) throw invalid;
    return values[0];
  };
  const parent = param("thread_ts");
  if (
    (param("channel") ?? channel) !== channel ||
    (param("cid") ?? channel) !== channel ||
    (param("message_ts") ?? message) !== message ||
    (parent !== undefined && !/^\d{9,12}\.\d{6}$/.test(parent))
  )
    throw invalid;
  return { channel, message, parent };
}

/** Resolve through the current binding. Never expose the binding's posting key or thread text. */
export async function resolveSlackThread(
  { host, store, localEnvironmentId, t3 }: SlackLookup,
  permalink: string,
  expectedThread?: string,
  posting?: Binding,
) {
  const unavailable = new Error(
    "No verified, available Slack binding. Stop and check the original permalink.",
  );
  const workspaceUrl = await host.workspaceUrl().catch(() => undefined);
  if (workspaceUrl === undefined) throw unavailable;
  const { channel, message, parent } = parsePermalink(permalink, workspaceUrl);
  if (!(await host.isMemberChannel(channel).catch(() => false))) throw unavailable;
  const root = await host.messageRoot(channel, message, parent).catch(() => undefined);
  if (!root || !/^\d{9,12}\.\d{6}$/.test(root) || (parent !== undefined && parent !== root))
    throw unavailable;
  const key = `slack:${channel}:${root}`;
  const binding = store.binding(key);
  if (!binding || binding.muted || binding.channelId !== channel) throw unavailable;
  const { threadId } = binding;
  const remote = store.threadEnvironment(threadId);
  const environmentId = remote ?? localEnvironmentId;
  const link = `t3-thread://v2/${environmentId}/${threadId}`;
  if (expectedThread !== undefined && expectedThread !== link)
    throw new Error("Slack thread and expected T3 recipient differ. Do not send.");
  const read = await t3
    .call<{ thread: { threadId: string; archived: boolean } }>(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
      { environmentId: remote },
    )
    .catch(() => undefined);
  const current = store.binding(key);
  if (
    read?.thread?.threadId !== threadId ||
    read.thread.archived !== false ||
    current?.threadId !== threadId ||
    current.muted ||
    current.chatKey !== binding.chatKey ||
    store.threadEnvironment(threadId) !== remote
  )
    throw unavailable;
  if (store.recipients(key).filter((item) => item.startsWith("slack:")).length !== 1)
    throw new Error(
      "Several Slack threads receive these replies. Stop and verify the destination.",
    );
  if (posting) {
    const destination = store.binding(posting.chatThreadKey);
    const slack = store
      .recipients(posting.chatThreadKey)
      .filter((item) => item.startsWith("slack:"));
    if (
      destination?.threadId !== threadId ||
      destination.chatKey !== posting.chatKey ||
      posting.threadId !== threadId ||
      slack.length !== 1 ||
      slack[0] !== key
    )
      throw new Error(
        "The chat does not post to exactly the requested Slack thread. Nothing posted.",
      );
  }
  return { channelId: channel, threadTs: root, environmentId, threadId, link };
}
