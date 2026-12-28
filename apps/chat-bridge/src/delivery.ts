/**
 * Whether a send that threw may be tried again. A chat platform can accept a message and still
 * fail the call, so only an error that proves nothing was posted allows another try; anything
 * else is held for a person to check, never sent twice.
 */
import type { ChatPlatform, OutboundMessage } from "./platform.ts";
import { slackPosts } from "./slack/tables.ts";

/** `sent`: the platform confirmed it. `held`: it may have arrived, so it is not sent again. */
export type SendResult = "sent" | "held";

/** The platform threw before anything left this process, or the chat refused it whole. */
export class NotSentError extends Error {}

/** A send that may have arrived. */
export class UncertainSendError extends Error {}

/** Slack answered, but says part of the request may have gone through. */
const SLACK_UNCLEAR = new Set([
  "fatal_error",
  "internal_error",
  "request_timeout",
  "service_unavailable",
]);
/** The connection was never made. */
const NEVER_CONNECTED = new Set(["EAI_AGAIN", "ECONNREFUSED", "ENOTFOUND"]);
const LOST = new Set([
  "ABORT_ERR",
  "ECONNABORTED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

interface Failure {
  readonly code?: unknown;
  readonly data?: { readonly error?: unknown };
  readonly cause?: unknown;
  readonly original?: unknown;
}

/** The error and what it wraps, outermost first. */
function chain(error: unknown): Array<Failure> {
  const found: Array<Failure> = [];
  let next: unknown = error;
  while (typeof next === "object" && next !== null && found.length < 5) {
    const failure = next as Failure;
    found.push(failure);
    next = failure.cause ?? failure.original;
  }
  return found;
}

/** True when nothing was posted, so the same message may be sent again. */
export function provenUnsent(
  platform: Pick<ChatPlatform, "id" | "isPeer">,
  message: Pick<OutboundMessage, "text" | "files">,
  error: unknown,
): boolean {
  // A peer drops a delivery id it already has, so sending again is always safe.
  if (platform.isPeer === true) return true;
  const failures = chain(error);
  if (failures.some((each) => each instanceof UncertainSendError)) return false;
  if (failures.some((each) => each instanceof NotSentError)) return true;
  // A message Slack takes in several calls may be partly there, whichever call was refused.
  if (
    platform.id === "slack" &&
    ((message.files?.length ?? 0) > 0 || slackPosts(message.text).length > 1)
  )
    return false;
  const codes = failures.map((each) => String(each.code));
  if (codes.some((code) => NEVER_CONNECTED.has(code))) return true;
  if (platform.id !== "slack") return !codes.some((code) => LOST.has(code));
  if (codes.includes("slack_webapi_rate_limited_error") || codes.includes("RATE_LIMITED"))
    return true;
  const refused = failures.find((each) => each.code === "slack_webapi_platform_error");
  return refused !== undefined && !SLACK_UNCLEAR.has(String(refused.data?.error));
}
