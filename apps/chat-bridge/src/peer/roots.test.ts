// @effect-diagnostics nodeBuiltinImport:off -- Tests for a plain Node module.
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import { assert, expect, it } from "vite-plus/test";

import type { PeerDelivery } from "./protocol.ts";
import {
  CHANNEL,
  fakeSlack,
  harness,
  link,
  request,
  ROOT,
  SLACK_KEY,
  turn,
} from "./testHarness.ts";

const handoffs = (told: ReadonlyArray<PeerDelivery>) =>
  told.filter(
    (each): each is Extract<PeerDelivery, { kind: "handoff" }> => each.kind === "handoff",
  );

const TEXT = "*New case*\n\n[Open it](https://example.com/case/1)";
/** As Slack shows the same message. */
const SHOWN = "*New case*\n\n<https://example.com/case/1|Open it>";

const root = (id: string, overrides: Record<string, unknown> = {}) => ({
  kind: "root",
  id,
  conversation: "chat-1",
  channelId: CHANNEL,
  actorId: "member-1",
  text: TEXT,
  ...overrides,
});

/** Slack that answers each new thread with the next of `answers`: its key, or an error. */
function slackStarting(...answers: Array<string | Error>) {
  const started: Array<{ channel: string; text: string }> = [];
  const slack = fakeSlack({
    startConversation: async (channel, text) => {
      started.push({ channel, text });
      const answer = answers.shift() ?? SLACK_KEY;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { slack, started };
}
const lost = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
const refused = (error: string) =>
  Object.assign(new Error("An API error occurred"), {
    code: "slack_webapi_platform_error",
    data: { error },
  });
/** The bot's own message in the granted channel, posted `after` ms into the test. */
const shown = (now: number, overrides: Record<string, unknown> = {}) => {
  const ts = `${Math.floor(now / 1000)}.000100`;
  return {
    api_app_id: "A1",
    event_id: `Ev${ts}`,
    event: { type: "message", app_id: "A1", channel: CHANNEL, ts, text: SHOWN, ...overrides },
  };
};

it("starts a conversation's Slack thread once, and links the turn that follows to it", async () => {
  const { slack, started } = slackStarting();
  await using h = await harness({ slack });
  const first = root("root:1", { expiresAt: h.clock.now + 60_000 });
  assert.equal(await h.submit(first), "accepted");
  expect(started).toEqual([{ channel: CHANNEL, text: TEXT }]);
  const answer = {
    kind: "handoff",
    id: "root:1",
    status: "stored",
    slackThread: { channelId: CHANNEL, threadTs: ROOT },
  };
  expect(await h.drain()).toEqual([answer]);
  // The peer lost the answer after acknowledging it, and asks again.
  assert.equal(await h.submit(first), "accepted");
  expect(await h.drain()).toEqual([answer]);
  // Another request of the same conversation gets the thread it has.
  await h.submit(root("root:2", { text: "Other words" }));
  expect(await h.drain()).toEqual([{ ...answer, id: "root:2" }]);
  assert.equal(started.length, 1);

  await h.submit(turn("event:1", { link: link(), mirror: false }));
  assert.equal(h.store.binding(SLACK_KEY)?.threadId, "thread-1");
  expect(handoffs(await h.drain())).toMatchObject([{ id: "event:1", status: "stored" }]);
  // Its text is kept nowhere.
  for (const table of ["peer_root", "peer_submission"])
    expect(JSON.stringify(h.db.prepare(`SELECT * FROM ${table}`).all())).not.toContain("case");
  expect(h.logs.join("\n")).not.toContain("case");
});

it("starts none outside its channels, for direct messages, or beside another conversation", async () => {
  const { slack, started } = slackStarting();
  await using h = await harness({
    slack,
    before: (store) => {
      for (const key of ["office:chat-2", "slack:C0OTHER:1700000000.000900"])
        store.insertBinding({
          chatThreadKey: key,
          channelId: "c",
          projectId: "p",
          threadId: "thread-a",
          chatKey: `k-${key}`,
          createdByUserId: "U1",
        });
    },
  });
  for (const overrides of [
    { channelId: "C0OTHER" },
    { channelId: "D0PRIVATE" },
    { channelId: "U0PERSON" },
    { text: "  " },
    { text: "x".repeat(12_001) },
    { actorId: undefined },
    { threadTs: ROOT },
  ])
    assert.equal(await h.submit(root("root:1", overrides)), "denied", JSON.stringify(overrides));
  await h.submit(root("root:2", { conversation: "chat-2" }));
  expect(await h.drain()).toMatchObject([
    { status: "rejected", reason: "the chat already reaches another conversation" },
  ]);
  expect(started).toEqual([]);
});

it("keeps a started thread for the conversation it was started for", async () => {
  const { slack } = slackStarting();
  await using h = await harness({ slack });
  await h.submit(root("root:1"));
  await h.submit(turn("event:1", { conversation: "chat-2", link: link() }));
  expect(handoffs(await h.drain()).at(-1)).toMatchObject({
    id: "event:1",
    status: "rejected",
    reason: "the Slack thread was started for another conversation",
  });
  expect(h.t3.named("t3_thread_launch")).toEqual([]);
});

it("takes a thread whose answer was lost from Slack's own traffic, without posting again", async () => {
  const { slack, started } = slackStarting(lost());
  await using h = await harness({ slack });
  await h.submit(root("root:1"));
  await h.advance(10_000);
  expect(await h.drain()).toEqual([]);
  // A reply, another channel and other words aren't it.
  h.peer.observe("event", shown(h.clock.now, { thread_ts: ROOT }));
  h.peer.observe("event", shown(h.clock.now, { channel: "C0OTHER" }));
  h.peer.observe("event", shown(h.clock.now, { text: "New case" }));
  await h.settle();
  expect(await h.drain()).toEqual([]);
  h.peer.observe("event", shown(h.clock.now));
  await h.settle();
  expect(handoffs(await h.drain())).toMatchObject([
    { id: "root:1", status: "stored", slackThread: { channelId: CHANNEL } },
  ]);
  assert.equal(started.length, 1);
});

it("gives a start Slack never confirms up, across a restart, and posts again only for a person who asks", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const { slack, started } = slackStarting(lost());
  {
    await using h = await harness({ db, slack });
    await h.submit(root("root:1"));
  }
  await using h = await harness({ db, slack });
  await h.advance(60_000);
  expect(await h.drain()).toEqual([]);
  await h.advance(120_000);
  await h.advance(60_000);
  const unconfirmed = { status: "rejected", code: "unconfirmed" };
  expect(await h.drain()).toMatchObject([{ id: "root:1", ...unconfirmed }]);
  await h.submit(root("root:2"));
  expect(await h.drain()).toMatchObject([{ id: "root:2", ...unconfirmed }]);
  assert.equal(started.length, 1);
  await h.submit(root("root:3", { repost: true }));
  expect(await h.drain()).toMatchObject([{ id: "root:3", status: "stored" }]);
  assert.equal(started.length, 2);
});

it("never guesses between two conversations' starts with the same words", async () => {
  const { slack } = slackStarting(lost(), lost());
  await using h = await harness({ slack });
  await h.submit(root("root:1"));
  await h.submit(root("root:2", { conversation: "chat-2" }));
  h.peer.observe("event", shown(h.clock.now));
  await h.settle();
  expect(await h.drain()).toEqual([]);
});

it("tries again what Slack certainly didn't take, and ends what it refuses for good", async () => {
  const { slack, started } = slackStarting(
    Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    refused("not_in_channel"),
  );
  await using h = await harness({ slack });
  await h.submit(root("root:1"));
  expect(await h.drain()).toEqual([]);
  await h.advance(5_000);
  expect(await h.drain()).toMatchObject([
    { id: "root:1", status: "rejected", reason: "Slack refused the new thread (not_in_channel)" },
  ]);
  assert.equal(started.length, 2);
  // Nothing was posted, so another request may start one.
  await h.submit(root("root:2"));
  expect(await h.drain()).toMatchObject([{ id: "root:2", status: "stored" }]);
});

it("calls off a thread a stop came before, and a grant taken away before it was posted", async () => {
  const busy = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const { slack, started } = slackStarting(busy, busy);
  {
    await using h = await harness({ db, slack });
    await h.submit(root("root:1"));
    await h.submit({ kind: "stop", id: "event:9", conversation: "chat-1", actorId: "m" });
    expect(handoffs(await h.drain())).toMatchObject([
      { id: "root:1", status: "rejected", reason: "it was stopped before it started" },
      { id: "event:9", status: "stored" },
    ]);
    await h.submit(root("root:2", { conversation: "chat-2" }));
  }
  await using h = await harness({ db, slack, config: { channels: [] } });
  await h.advance(60_000);
  expect(handoffs(await h.drain())).toMatchObject([
    { id: "root:2", status: "rejected", reason: "the Slack channel is not one this peer may use" },
  ]);
  assert.equal(started.length, 2);
});

it("uses a thread posted before the peer had a journal", async () => {
  const { slack, started } = slackStarting();
  await using h = await harness({
    slack,
    before: (store) => store.setMeta("office_slack:old", SLACK_KEY),
  });
  await h.submit(root("root:old"));
  expect(await h.drain()).toMatchObject([{ id: "root:old", slackThread: { threadTs: ROOT } }]);
  expect(started).toEqual([]);
});

it("says work nothing was tried with expired, so it can be submitted anew", async () => {
  await using h = await harness();
  const expiresAt = h.clock.now + 5_000;
  await h.submit({
    kind: "link",
    id: "command:1",
    conversation: "chat-1",
    actorId: "m",
    link: link(),
    expiresAt,
  });
  h.t3.failures.add("t3_thread_launch");
  // A launch that may have happened is asked for again under its own id, never called expired.
  await h.submit(turn("event:1", { expiresAt }));
  await h.advance(60_000);
  expect(handoffs(await h.drain())).toMatchObject([{ id: "command:1", code: "expired" }]);
  h.t3.failures.clear();
  await h.advance(60_000);
  expect(handoffs(await h.drain())).toMatchObject([{ id: "event:1", status: "stored" }]);
});

it("renews an expired message under the request id T3 first saw, and nothing else", async () => {
  await using h = await harness({
    before: (store) => {
      for (const chat of ["chat-1", "chat-2"])
        store.insertBinding({
          chatThreadKey: `office:${chat}`,
          channelId: chat,
          projectId: "p",
          threadId: `thread-${chat}`,
          chatKey: `k-${chat}`,
          createdByUserId: "U1",
        });
    },
  });
  h.t3.failures.add("t3_thread_send");
  await h.submit(turn("event:1", { expiresAt: h.clock.now + 5_000 }));
  h.t3.failures.clear();
  await h.advance(60_000);
  expect(handoffs(await h.drain())).toMatchObject([{ id: "event:1", code: "expired" }]);
  await h.submit(turn("event:1.r2", { renews: "event:1", conversation: "chat-2" }));
  await h.submit(turn("event:1.r3", { renews: "event:unknown" }));
  await h.submit(turn("event:1.r4", { renews: "event:1" }));
  expect(handoffs(await h.drain()).map((each) => [each.id, each.status])).toEqual([
    ["event:1.r2", "rejected"],
    ["event:1.r3", "rejected"],
    ["event:1.r4", "stored"],
  ]);
  const ids = h.t3.named("t3_thread_send").map((args) => args.clientRequestId);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

it("takes a turn's files ahead of it, whole and within bounds", async () => {
  const limits = { submissions: 5, fileBytes: 40, deliveries: 100, deliveryBytes: 1_000_000 };
  await using h = await harness({ limits });
  const send = async (base64: string) =>
    (await request(h.socketPath, "/v1/file", { base64 })).body as { status: string };
  const data = Buffer.from("hello");
  const sha256 = NodeCrypto.createHash("sha256").update(data).digest("hex");
  const files = [{ name: "a.txt", mimeType: "text/plain", sha256 }];
  assert.equal(await h.submit(turn("event:1", { files })), "missingFiles");
  expect(h.db.prepare("SELECT * FROM peer_submission").all()).toEqual([]);
  expect(await send(data.toString("base64"))).toEqual({ status: "stored" });
  expect(await send(data.toString("base64"))).toEqual({ status: "stored" });
  expect(await send("not base64")).toEqual({ status: "denied" });
  expect(await send(Buffer.alloc(36).toString("base64"))).toEqual({ status: "busy" });
  assert.equal(
    await h.submit(turn("event:2", { files: [{ name: "a", sha256, base64: "aGk=" }] })),
    "denied",
  );
  assert.equal(await h.submit(turn("event:1", { files })), "accepted");
  assert.equal(h.t3.named("t3_attachment_prepare_upload").length, 1);
  for (const table of ["peer_file", "peer_upload"])
    expect(h.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);

  // One no turn named is forgotten after a day.
  await send(data.toString("base64"));
  await h.advance(25 * 3_600_000);
  expect(h.db.prepare("SELECT * FROM peer_upload").all()).toEqual([]);
});

it("lets the peer look past deliveries it can't take, and set aside ones it never will", async () => {
  await using h = await harness({ config: { observe: { channels: ["C0PUBLIC"] } } });
  const observed = (index: number) =>
    h.peer.observe("event", {
      event_id: `Ev${index}`,
      event: { type: "message", channel: "C0PUBLIC", channel_type: "channel", text: `t${index}` },
    });
  for (let index = 0; index < 101; index++) observed(index);
  const first = await h.poll();
  assert.equal(first.length, 100);
  const call = async (path: string, body: unknown) =>
    (await request(h.socketPath, path, body)).body;
  const skip = first.map((each) => each.id);
  const next = (await call("/v1/poll", { skip })) as { deliveries: Array<{ id: string }> };
  assert.equal(next.deliveries.length, 1);

  const [bad] = first;
  expect(await call("/v1/refuse", { id: bad!.id, code: "INVALID_PAYLOAD" })).toEqual({ ok: true });
  expect(await call("/v1/refuse", { id: bad!.id, code: "a person's words" })).toHaveProperty(
    "error",
  );
  assert.equal((await h.drain()).length, 100);
  // Slack repeating it changes nothing; it is still here, not acknowledged, until released.
  observed(0);
  expect(await h.poll()).toEqual([]);
  expect(h.logs.join("\n")).toContain("INVALID_PAYLOAD");
  expect(await call("/v1/release", { id: bad!.id })).toEqual({ ok: true });
  expect(await h.poll()).toEqual([bad]);
  expect(await call("/v1/release", { id: "unknown" })).toEqual({ ok: false });
});
