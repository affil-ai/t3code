/**
 * What of Slack's own traffic the peer gets: public messages in the channels it was granted, clicks
 * on its own buttons, and the bridge's replies in threads it may know of. Everything else,
 * direct messages above all, is dropped here.
 */
import * as NodeCrypto from "node:crypto";

import type { PeerConfig } from "./config.ts";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export interface Observation {
  readonly kind: "event" | "interaction";
  /** The same Slack event or click has the same identity when Slack or a restart repeats it. */
  readonly identity: string;
  readonly payload: string;
}

/** One of the bridge's own messages in Slack, as Slack sent it back. */
export interface OwnMessage {
  readonly channelId: string;
  readonly threadTs: string;
  readonly messageTs: string;
  readonly text: string;
}

/** The payload without what would let its holder act in Slack. */
function withoutCredentials(payload: Json, responseUrls: boolean): string {
  const secret = new Set(["token", "bot_access_token", "trigger_id", "authed_users"]);
  if (!responseUrls) for (const key of ["response_url", "response_urls"]) secret.add(key);
  return JSON.stringify(payload, (key, value: unknown) => (secret.has(key) ? undefined : value));
}

/** The message, when this event is one the bot itself posted. */
export function ownMessage(payload: unknown): OwnMessage | undefined {
  if (!isRecord(payload) || !isRecord(payload.event)) return undefined;
  const { event } = payload;
  if (event.type !== "message") return undefined;
  if (![undefined, "bot_message", "file_share", "thread_broadcast"].includes(str(event.subtype)))
    return undefined;
  const app = str(payload.api_app_id);
  const author =
    str(event.app_id) ?? (isRecord(event.bot_profile) ? str(event.bot_profile.app_id) : undefined);
  if (app === undefined || author !== app) return undefined;
  const [channelId, messageTs, text] = [str(event.channel), str(event.ts), str(event.text)];
  if (channelId === undefined || messageTs === undefined || text === undefined) return undefined;
  return { channelId, messageTs, threadTs: str(event.thread_ts) ?? messageTs, text };
}

/** The peer's copy of an event or click, or undefined for one that isn't its business. */
export function observationFor(
  config: PeerConfig,
  kind: "event" | "interaction",
  payload: unknown,
): Observation | undefined {
  if (!isRecord(payload)) return undefined;
  const allowed =
    kind === "event" ? publicMessage(config, payload) : ownInteraction(config, payload);
  if (!allowed) return undefined;
  const eventId = kind === "event" ? str(payload.event_id) : undefined;
  if (kind === "event" && eventId === undefined) return undefined;
  const whole = JSON.stringify(payload);
  return {
    kind,
    identity: `${kind}:${eventId ?? NodeCrypto.createHash("sha256").update(whole).digest("hex")}`,
    payload: withoutCredentials(payload, config.observe.responseUrls),
  };
}

function publicMessage(config: PeerConfig, payload: Json): boolean {
  const event = payload.event;
  return (
    isRecord(event) &&
    event.type === "message" &&
    // Slack calls a private channel "group", and direct messages "im" and "mpim".
    event.channel_type === "channel" &&
    config.observe.channels.includes(str(event.channel) ?? "")
  );
}

function ownInteraction(config: PeerConfig, payload: Json): boolean {
  const { channels, actionIds, callbackIds } = config.observe;
  // Slack names the channel in either place. One that names none, such as a modal, has no
  // conversation in it; one that names any other is not shown.
  const named = [
    isRecord(payload.channel) ? payload.channel.id : undefined,
    isRecord(payload.container) ? payload.container.channel_id : undefined,
  ].filter((id) => id !== undefined);
  const granted = named.every(
    (id) => typeof id === "string" && (config.channels.includes(id) || channels.includes(id)),
  );
  if (!granted) return false;
  switch (payload.type) {
    case "block_actions": {
      const actions = payload.actions;
      return (
        named.length > 0 &&
        Array.isArray(actions) &&
        actions.length > 0 &&
        actions.every(
          (action) => isRecord(action) && actionIds.includes(str(action.action_id) ?? ""),
        )
      );
    }
    case "message_action":
      return named.length > 0 && callbackIds.includes(str(payload.callback_id) ?? "");
    case "shortcut":
      return callbackIds.includes(str(payload.callback_id) ?? "");
    case "view_submission":
    case "view_closed":
      return isRecord(payload.view) && callbackIds.includes(str(payload.view.callback_id) ?? "");
    default:
      return false;
  }
}
