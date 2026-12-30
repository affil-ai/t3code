// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Slack's Events API and interactivity as signed HTTP requests, for an app that keeps its Request
 * URLs. It listens on loopback behind a reverse proxy and feeds the same receiver as Socket Mode
 * (`ingress.ts`): a request is answered 200 only once the receiver acknowledged it.
 */
import * as NodeCrypto from "node:crypto";

import { startWebhookServer } from "../webhookServer.ts";
import type {
  OpenSlackSocket,
  SlackEnvelope,
  SlackIngressLog,
  SlackSignedProof,
} from "./ingress.ts";

export const SLACK_EVENTS_PATH = "/slack/events";
export const SLACK_INTERACTIONS_PATH = "/slack/interactions";

/** Slack's own limit: an older request may be a replay. */
const MAX_AGE_SECONDS = 5 * 60;

const answer = (status: number, body: string | null = null) => new Response(body, { status });

/** The request as Slack signed it, or undefined when Slack didn't sign it or it is too old. */
function verified(
  headers: Headers,
  raw: Buffer,
  signingSecret: string,
  nowMs: number,
): SlackSignedProof | undefined {
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  const signature = headers.get("x-slack-signature") ?? "";
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(signature)) return undefined;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return undefined;
  // Over the bytes received, not the decoded text.
  const expected = NodeCrypto.createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:`)
    .update(raw)
    .digest();
  if (!NodeCrypto.timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex")))
    return undefined;
  try {
    // Fatal, and keeping a byte order mark, so `body` always encodes back to the signed bytes.
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    return { body, timestamp, signature };
  } catch {
    return undefined;
  }
}

/** The JSON object in `text`; undefined for anything else. Its parse error would quote the body. */
function parseObject(text: string | null): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function slackHttp(options: {
  readonly port: number;
  readonly signingSecret: string;
  readonly log: SlackIngressLog;
  readonly now?: (() => number) | undefined;
}): OpenSlackSocket {
  const now = options.now ?? Date.now;
  return async (onEnvelope) => {
    // An empty key would make every signature forgeable.
    if (options.signingSecret === "") throw new Error("Slack over HTTP needs a signing secret.");
    const receive =
      (type: "events_api" | "interactive") =>
      async (request: Request): Promise<Response> => {
        const raw = Buffer.from(await request.arrayBuffer());
        const proof = verified(request.headers, raw, options.signingSecret, now());
        if (proof === undefined) return answer(401);
        const body = parseObject(
          type === "events_api" ? proof.body : new URLSearchParams(proof.body).get("payload"),
        );
        if (body === undefined) return answer(400);
        if (type === "events_api" && body.type === "url_verification")
          return typeof body.challenge === "string" ? answer(200, body.challenge) : answer(400);
        let acknowledged = false;
        const envelope: SlackEnvelope = {
          // HTTP has no envelope id. The same bytes are the same request, so a replay is known.
          envelopeId: NodeCrypto.createHash("sha256").update(raw).digest("hex"),
          type,
          body,
          proof,
          ack: async () => {
            acknowledged = true;
          },
        };
        onEnvelope(envelope);
        // Not saved, or closing: Slack sends an event again, and shows whoever clicked a warning.
        return answer(acknowledged ? 200 : 503);
      };
    const server = await startWebhookServer(
      options.port,
      [
        { path: SLACK_EVENTS_PATH, handle: receive("events_api") },
        { path: SLACK_INTERACTIONS_PATH, handle: receive("interactive") },
      ],
      (line) => options.log.info(line),
    );
    return { appId: undefined, close: async () => server.close() };
  };
}
