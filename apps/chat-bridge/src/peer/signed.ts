// @effect-diagnostics nodeBuiltinImport:off -- Node-only local storage.
/**
 * A downstream application can require Slack's original signature for its own buttons.
 * Only an explicitly named action goes to the configured peer. Keep the replayable form
 * encrypted in the journal, and never pass a direct message to the observation feed.
 */
import * as NodeCrypto from "node:crypto";
import type { SlackSignedProof } from "../slack/ingress.ts";
import type { PeerConfig } from "./config.ts";

const PREFIX = "sealed-action-v1:";
export const signedPrefix = "signed-action-v1:";

export function signedActions(config: PeerConfig, token: string, now: () => number) {
  const key = Buffer.from(
    NodeCrypto.hkdfSync("sha256", token, config.name, "signed-action-v1", 32),
  );
  function permitted(proof: SlackSignedProof): boolean {
    if (
      !/^\d{1,12}$/.test(proof.timestamp) ||
      Math.abs(now() - Number(proof.timestamp) * 1000) > 300_000
    )
      return false;
    const form = new URLSearchParams(proof.body);
    const parts = form.getAll("payload");
    if (parts.length !== 1) return false;
    const payload = JSON.parse(parts[0]!);
    if (
      payload.type !== "block_actions" ||
      !Array.isArray(payload.actions) ||
      payload.actions.length !== 1 ||
      !payload.user?.id
    )
      return false;
    const channel = payload.channel?.id;
    if (
      typeof channel !== "string" ||
      !channel ||
      (payload.container?.channel_id && payload.container.channel_id !== channel)
    )
      return false;
    const action = payload.actions[0]?.action_id;
    if (typeof action !== "string") return false;
    if (/^D[A-Z0-9]+$/.test(channel))
      return config.observe.signedDirectActionIds?.includes(action) === true;
    return (
      config.channels.includes(channel) && config.observe.signedActionIds?.includes(action) === true
    );
  }

  function open(payload: string): SlackSignedProof | undefined {
    if (!payload.startsWith(PREFIX)) return undefined;
    const bytes = Buffer.from(payload.slice(PREFIX.length), "base64");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const clear = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    return JSON.parse(clear.toString("utf8")) as SlackSignedProof;
  }

  return {
    seal(proof: SlackSignedProof) {
      if (!permitted(proof)) return undefined;
      const iv = NodeCrypto.randomBytes(12);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(proof)), cipher.final()]);
      const identity = "signed:" + NodeCrypto.createHash("sha256").update(proof.body).digest("hex");
      const payload =
        PREFIX + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
      return { identity, payload };
    },
    isSealed: (payload: string) => payload.startsWith(PREFIX),
    forPeer(payload: string) {
      try {
        const proof = open(payload);
        return proof && permitted(proof) ? signedPrefix + JSON.stringify(proof) : undefined;
      } catch {
        // Rotating the peer credential invalidates outstanding forms. Never block Slack startup.
        return undefined;
      }
    },
  };
}
