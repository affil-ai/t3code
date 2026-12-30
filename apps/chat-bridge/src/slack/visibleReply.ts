// @effect-diagnostics nodeBuiltinImport:off -- Plain Node bridge.
import * as NodeCrypto from "node:crypto";

import { checkSlackTable } from "./replyStyle.ts";
import type { Binding, BridgeStore } from "../store.ts";
import type { T3Threads } from "../threads.ts";
import type { OutboundMessage } from "../platform.ts";

const HEADING = "**Slack reply**";
export const VISIBLE_REPLY_RULE =
  'For a Slack question, blocker, answer or result, show the reply in this T3 conversation with send_to_user first. Start that message with "**Slack reply**", a blank line, then the exact public Markdown (up to 4,000 characters including heading). Next call chat_post with the chatKey, kind and fromItemId "latest" instead of text. Keep attachments on chat_post. Do not repeat a successful post in your final message. If send_to_user is unavailable, the reply is longer or this is a handoff, use chat_post with text and show the sent answer in your T3 response. Never send a private T3 message to Slack.';

export function slackRequestTag(chatKey: string, eventId: string): string {
  return NodeCrypto.createHmac("sha256", chatKey).update(eventId).digest("hex").slice(0, 24);
}

const unavailable =
  "No matching public reply in this Slack turn. Nothing posted. Use chat_post with explicit public text.";
const prefix = HEADING + "\n\n";

/** Only stock T3's completed, displayed message is eligible. Ignore other tools, including chat_post. */
export function displayedReply(raw: string): string | undefined {
  try {
    const call = JSON.parse(raw);
    if (
      typeof call?.toolName !== "string" ||
      !/^(?:(?:mcp__)?t3[-_]code(?:[-_]direct)?(?:__|[.:/]))?send_to_user$/i.test(call.toolName)
    )
      return undefined;
    const message = call.input?.message;
    const output = typeof call.output === "string" ? JSON.parse(call.output) : call.output;
    const confirmation = output?.structuredContent ?? output;
    if (
      typeof message !== "string" ||
      !message.startsWith(prefix) ||
      message.length > 4000 ||
      output?.isError ||
      confirmation?.isError ||
      confirmation?.sentMessage !== message
    )
      return undefined;
    return message.slice(prefix.length).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function postVisibleReply(
  store: BridgeStore,
  threads: Pick<T3Threads, "latestVisibleReply" | "environmentOf" | "activeRun">,
  binding: Binding,
  requested: string,
  message: OutboundMessage,
  post: (message: OutboundMessage) => Promise<void>,
): Promise<string> {
  const { threadId, chatThreadKey, chatKey } = binding;
  const environment = threads.environmentOf(threadId);
  const active = await threads.activeRun(threadId);
  if (!active || !chatThreadKey.startsWith("slack:") || binding.muted || !requested)
    throw new Error(unavailable);
  const key = "slack_request:" + active;
  const saved = store.meta(key);
  if (!saved) throw new Error(unavailable);
  const [destination, tag] = JSON.parse(saved);
  if (destination !== chatThreadKey || !tag) throw new Error(unavailable);
  const target = store.recipients(chatThreadKey);
  if (target.filter((k) => k.startsWith("slack:")).length !== 1) throw new Error(unavailable);
  const reply = await threads.latestVisibleReply(threadId, active, tag);
  if (
    !reply ||
    (requested !== "latest" && requested !== reply.itemId) ||
    reply.text.includes(chatKey) ||
    (await threads.activeRun(threadId)) !== active
  )
    throw new Error(unavailable);

  checkSlackTable(reply.text, target);
  // No await between the binding recheck and the durable claim. If a send times out,
  // the next caller must reconcile in Slack instead of repeating a possible delivery.
  const current = store.binding(chatThreadKey);
  if (
    current?.chatKey !== chatKey ||
    current.threadId !== threadId ||
    current.muted ||
    store.meta(key) !== saved ||
    threads.environmentOf(threadId) !== environment ||
    JSON.stringify(store.recipients(chatThreadKey)) !== JSON.stringify(target)
  )
    throw new Error(unavailable);
  const receipt =
    "slack_visible:" +
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify([environment, threadId, chatThreadKey, active, reply.itemId]))
      .digest("hex");
  const previous = store.transaction(() => {
    const value = store.meta(receipt);
    if (!value) store.setMeta(receipt, "pending");
    return value;
  });
  if (previous === "posted") return "Already posted. No second Slack message sent.";
  const uncertain =
    "Delivery unconfirmed. Check the original Slack thread before retrying. Do not repost automatically.";
  if (previous) throw new Error(uncertain);
  try {
    await post({ ...message, text: reply.text, eventId: receipt });
    store.setMeta(receipt, "posted");
  } catch {
    if (store.meta(key) === saved && store.binding(chatThreadKey)?.chatKey === chatKey)
      store.deleteMeta("answer_wanted:" + chatThreadKey);
    throw new Error(uncertain);
  }
  return "Posted. The reply is already visible in T3.";
}
