// @effect-diagnostics nodeBuiltinImport:off -- A test stand-in for Slack's socket; it does not use Effect.
/**
 * Slack's Socket Mode for tests: `fakeSlackSocket` in memory, and `slackSocketServer` as a real
 * WebSocket on loopback, for what only the wire shows, such as when an acknowledgement leaves.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { SlackMethodHandler } from "./fakeSlackApi.ts";
import type { OpenSlackSocket, SlackEnvelope } from "./ingress.ts";

export const TEST_TEAM = "T1";
export const TEST_APP = "A1";

/** What the receiver asks Slack to learn whose tokens it has. */
export const INSTALLATION_API: Readonly<Record<string, SlackMethodHandler>> = {
  "auth.test": () => ({
    ok: true,
    user_id: "UBOT",
    bot_id: "BBOT",
    team_id: TEST_TEAM,
    url: "https://example.slack.com/",
  }),
  "bots.info": () => ({ ok: true, bot: { id: "BBOT", app_id: TEST_APP } }),
};

/** An Events API body for one event. */
export const slackEventBody = (eventId: string, event: Record<string, unknown>) => ({
  type: "event_callback",
  team_id: TEST_TEAM,
  api_app_id: TEST_APP,
  event_id: eventId,
  event,
});

/** An interaction payload from this installation. */
export const slackInteractionBody = (payload: Record<string, unknown>) => ({
  api_app_id: TEST_APP,
  team: { id: TEST_TEAM },
  user: { id: "U1" },
  ...payload,
});

export function fakeSlackSocket(appId: string | undefined = TEST_APP) {
  let deliver: ((envelope: SlackEnvelope) => void) | undefined;
  let count = 0;
  const open: OpenSlackSocket = async (onEnvelope) => {
    deliver = onEnvelope;
    return { appId, close: async () => {} };
  };
  return {
    open,
    /** Sends one envelope; true when it was acknowledged. */
    send: (type: "events_api" | "interactive", body: unknown): boolean => {
      if (deliver === undefined) throw new Error("The socket isn't open.");
      let acknowledged = false;
      deliver({
        envelopeId: `envelope-${++count}`,
        type,
        body,
        ack: async () => {
          acknowledged = true;
        },
      });
      return acknowledged;
    },
  };
}

function frame(opcode: number, payload: Buffer): Buffer {
  const { length } = payload;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]);
  return Buffer.concat([head, payload]);
}

/** Complete masked client frames in `data`, and the bytes left over. */
function readFrames(data: Buffer) {
  const frames: Array<{ readonly opcode: number; readonly payload: Buffer }> = [];
  let rest = data;
  while (rest.length >= 6) {
    const short = rest[1]! & 0x7f;
    const start = short === 126 ? 4 : 2;
    const length = short === 126 ? rest.readUInt16BE(2) : short;
    const end = start + 4 + length;
    if (rest.length < end) break;
    const mask = rest.subarray(start, start + 4);
    const payload = Buffer.from(rest.subarray(start + 4, end)).map(
      (byte, index) => byte ^ mask[index % 4]!,
    );
    frames.push({ opcode: rest[0]! & 0x0f, payload: Buffer.from(payload) });
    rest = rest.subarray(end);
  }
  return { frames, rest };
}

export async function slackSocketServer(appId: string = TEST_APP) {
  const server = NodeHttp.createServer();
  let client: NodeNet.Socket | undefined;
  const acks = new Map<string, () => void>();
  server.on("upgrade", (request, socket: NodeNet.Socket) => {
    client = socket;
    const accept = NodeCrypto.createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on("error", () => {});
    let buffered: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = readFrames(Buffer.concat([buffered, chunk]));
      buffered = rest;
      for (const { opcode, payload } of frames) {
        if (opcode === 1) {
          const { envelope_id } = JSON.parse(payload.toString()) as { envelope_id: string };
          acks.get(envelope_id)?.();
        } else if (opcode === 9) socket.write(frame(10, payload));
        else if (opcode === 8) socket.end(frame(8, payload));
      }
    });
    socket.write(
      frame(1, Buffer.from(JSON.stringify({ type: "hello", connection_info: { app_id: appId } }))),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/`,
    /** Sends one envelope and resolves when its acknowledgement arrives. */
    send: (envelopeId: string, type: string, payload: unknown): Promise<void> =>
      new Promise((resolve) => {
        acks.set(envelopeId, resolve);
        client!.write(
          frame(1, Buffer.from(JSON.stringify({ envelope_id: envelopeId, type, payload }))),
        );
      }),
    close: async () => {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
