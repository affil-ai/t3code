// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "vite-plus/test";

import type { InboundEvent } from "../bridge.ts";
import { startChatHost } from "../chatHost.ts";
import { createChatState } from "../chatState.ts";
import { ANSWER_ACTION_ID } from "../questions.ts";
import { fakeSlackApi } from "./fakeSlackApi.ts";
import {
  fakeSlackSocket,
  INSTALLATION_API,
  slackEventBody,
  slackInteractionBody,
  slackSocketServer,
} from "./fakeSlackSocket.ts";
import { createSlackHost, type SlackChatHostOptions } from "./host.ts";
import { SLACK_EVENTS_PATH, SLACK_INTERACTIONS_PATH } from "./http.ts";
import {
  currentSlackEnvelope,
  INGRESS_CONCURRENCY,
  INGRESS_MAX_ATTEMPTS,
  isChatSdkDedupeKey,
  type SlackSignedProof,
} from "./ingress.ts";

const memory = () => new NodeSqlite.DatabaseSync(":memory:");
const never = () => new Promise<void>(() => {});

const mention = (id: string, extra: Record<string, unknown> = {}, ts = "100.1") => ({
  ...slackEventBody(id, {
    type: "app_mention",
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    ts,
    event_ts: ts,
    text: "<@UBOT> fix the build",
    team: "T1",
  }),
  ...extra,
});

/** The Slack host and a real `Chat` on `db`, wired as the bridge wires them. */
async function slackOn(
  db: NodeSqlite.DatabaseSync,
  options: Partial<SlackChatHostOptions> & {
    readonly onStop?: (at: number | undefined) => void;
    readonly api?: Parameters<typeof fakeSlackApi>[0];
  } = {},
) {
  const { onStop, api: handlers, ...host } = options;
  const api = await fakeSlackApi({
    ...INSTALLATION_API,
    "users.info": (args) => ({ ok: true, user: { id: args.user, name: "ada", real_name: "Ada" } }),
    ...handlers,
  });
  const socket = fakeSlackSocket();
  const events: Array<InboundEvent> = [];
  const logs: Array<string> = [];
  const parts = createSlackHost({
    botToken: "xoxb-test",
    transport: { kind: "socket", appToken: "xapp-test" },
    botUserId: "UBOT",
    apiUrl: api.apiUrl,
    database: db,
    openSocket: socket.open,
    ingressTimers: { sleep: async () => {}, timeout: never, grace: async () => {} },
    onEvent: async (event) => {
      events.push(event);
      return { type: "pending" };
    },
    log: (_level, line) => void logs.push(line),
    ...host,
  });
  const chat = await startChatHost({
    adapters: { slack: parts.adapter },
    deliver: { slack: parts.deliver },
    state: createChatState(db, {
      reclaim: (key) => currentSlackEnvelope()?.redispatch === true && isChatSdkDedupeKey(key),
    }),
    onError: () => {},
    onStop: async () => onStop?.(currentSlackEnvelope()?.eventTimeMs),
    log: () => {},
  });
  const ingress = parts.ingress!;
  return {
    ...socket,
    parts,
    ingress,
    events,
    logs,
    close: async () => {
      await ingress.close();
      await chat.shutdown();
      await api.close();
    },
  };
}

const rows = (db: NodeSqlite.DatabaseSync) =>
  db.prepare("SELECT envelope_key, state, body FROM slack_ingress ORDER BY seq").all();

it("commits an event before its acknowledgement leaves, with T3 stalled, and runs a redelivery once", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "slack-ingress-"));
  const file = NodePath.join(dir, "bridge.db");
  const db = new NodeSqlite.DatabaseSync(file);
  const other = new NodeSqlite.DatabaseSync(file);
  const server = await slackSocketServer();
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => (release = resolve));
  let handOffs = 0;
  const slack = await slackOn(db, {
    openSocket: undefined,
    api: { "apps.connections.open": () => ({ ok: true, url: server.url }) },
    onEvent: async () => {
      handOffs += 1;
      await stalled;
      return { type: "pending" };
    },
  });
  try {
    await slack.ingress.start();
    await server.send("envelope-1", "events_api", mention("Ev1"));
    // Another connection sees only what was committed.
    assert.deepInclude(rows(other)[0], { envelope_key: "event:Ev1", state: "pending" });
    await server.send("envelope-2", "events_api", mention("Ev1"));
    release();
    await slack.ingress.idle();
    assert.strictEqual(handOffs, 1);
    assert.deepStrictEqual(
      rows(other).map((row) => ({ ...row })),
      [{ envelope_key: "event:Ev1", state: "handled", body: "" }],
    );
  } finally {
    await slack.close();
    await server.close();
    other.close();
    db.close();
    NodeFS.rmSync(dir, { recursive: true });
  }
});

it("leaves an event it could not save unacknowledged, so Slack's redelivery is handled", async () => {
  const db = memory();
  const slack = await slackOn(db);
  await slack.ingress.start();
  db.exec("PRAGMA query_only = ON");
  assert.isFalse(slack.send("events_api", mention("Ev1")));
  db.exec("PRAGMA query_only = OFF");
  assert.isTrue(slack.send("events_api", mention("Ev1")));
  await slack.ingress.idle();
  assert.lengthOf(slack.events, 1);
  await slack.close();
});

it("hands on after a restart what the last process acknowledged but never finished", async () => {
  const db = memory();
  let reached!: () => void;
  const inCore = new Promise<void>((resolve) => (reached = resolve));
  // Past the Chat SDK's dedupe mark, then the process dies.
  const before = await slackOn(db, {
    onEvent: () => {
      reached();
      return new Promise(() => {});
    },
  });
  await before.ingress.start();
  assert.isTrue(before.send("events_api", mention("Ev1")));
  await inCore;
  await before.close();

  const after = await slackOn(db);
  await after.ingress.start();
  await after.ingress.idle();
  assert.deepStrictEqual(
    after.events.map((event) => [event.eventId, event.text]),
    [["slack:C1:100.1", "fix the build"]],
  );
  await after.close();
});

it("tries again when the core could not take an event, and sets a hopeless one aside", async () => {
  const db = memory();
  const tries = new Map<string, number>();
  const slack = await slackOn(db, {
    onEvent: async ({ messageId }) => {
      const count = (tries.get(messageId) ?? 0) + 1;
      tries.set(messageId, count);
      if (messageId === "200.1" || count === 1) throw new Error("the inbox is full");
      return { type: "pending" };
    },
  });
  await slack.ingress.start();
  slack.send("events_api", mention("Ev1", {}, "100.1"));
  slack.send("events_api", mention("Ev2", {}, "200.1"));
  await slack.ingress.idle();
  assert.deepStrictEqual(Object.fromEntries(tries), {
    "100.1": 2,
    "200.1": INGRESS_MAX_ATTEMPTS,
  });
  assert.deepStrictEqual(
    rows(db).map((row) => row.state),
    ["handled", "failed"],
  );
  assert.isTrue(slack.logs.some((line) => line.includes("set aside event event:Ev2")));
  assert.isFalse(slack.logs.some((line) => line.includes("fix the build")));
  await slack.close();
});

it("handles only this installation's events, by what Slack authorized", async () => {
  const db = memory();
  const slack = await slackOn(db);
  await slack.ingress.start();
  slack.send("events_api", mention("Other-app", { api_app_id: "A2" }, "1.1"));
  slack.send("events_api", mention("Other-team", { team_id: "T2" }, "2.1"));
  slack.send(
    "events_api",
    mention("Other-install", { authorizations: [{ team_id: "T2" }] }, "3.1"),
  );
  slack.send("interactive", slackInteractionBody({ type: "block_actions", team: { id: "T2" } }));
  // Slack Connect: the other company's workspace, sent for this installation.
  slack.send(
    "events_api",
    mention("Connect", { team_id: "T2", authorizations: [{ team_id: "T1" }] }, "4.1"),
  );
  await slack.ingress.idle();
  assert.deepStrictEqual(
    rows(db).map((row) => row.envelope_key),
    ["event:Connect"],
  );
  assert.deepStrictEqual(
    slack.events.map((event) => event.messageId),
    ["4.1"],
  );
  await slack.close();
});

it("uses the connected app for a shortcut with no app id, still checking the team", async () => {
  const clicks: string[] = [];
  const slack = await slackOn(memory(), {
    onInteraction: async (body) => {
      clicks.push(body);
      return true;
    },
  });
  await slack.ingress.start();
  const shortcut = { type: "message_action", callback_id: "mine", api_app_id: undefined };
  slack.send("interactive", slackInteractionBody({ ...shortcut, team: { id: "T2" } }));
  slack.send("interactive", slackInteractionBody({ ...shortcut, api_app_id: "A2" }));
  slack.send("interactive", slackInteractionBody(shortcut));
  await slack.ingress.idle();
  assert.lengthOf(clicks, 1);
  await slack.close();
});

it("refuses to start with another app's token, or without a database", async () => {
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => assert.fail("it started"),
      (error: Error) => error.message,
    );
  const mixed = await slackOn(memory(), { openSocket: fakeSlackSocket("A2").open });
  assert.include(await failure(mixed.ingress.start()), "different Slack apps");
  await mixed.close();
  const unsaved = await slackOn(memory(), { database: undefined });
  assert.include(await failure(unsaved.ingress.start()), "database");
  await unsaved.close();
});

it("shows an observer channel events and other apps' clicks, never direct messages or its own", async () => {
  const seen: Array<[string, Record<string, unknown>]> = [];
  const db = memory();
  const slack = await slackOn(db, {
    onObservation: (kind, payload) => void seen.push([kind, payload as Record<string, unknown>]),
    onInteraction: async (body) =>
      new URLSearchParams(body).get("payload")!.includes('"callback_id":"mine"'),
  });
  await slack.ingress.start();
  slack.send("events_api", { ...mention("Ev1"), token: "verification" });
  for (const [id, event] of [
    ["Ev2", { type: "message", channel: "D1", channel_type: "im" }],
    ["Ev3", { type: "message", channel: "G1", channel_type: "mpim" }],
    ["Ev4", { type: "reaction_added", reaction: "eyes", item: { channel: "D1", ts: "1.1" } }],
  ] as const)
    slack.send(
      "events_api",
      slackEventBody(id, { user: "U1", ts: "1.1", text: "private", ...event }),
    );
  slack.send("interactive", slackInteractionBody({ type: "message_action", callback_id: "mine" }));
  const click = (action_id: string) =>
    slackInteractionBody({
      type: "block_actions",
      channel: { id: "D1" },
      message: { ts: "5.1", text: "private" },
      actions: [{ action_id, value: "v" }],
    });
  slack.send("interactive", click(`${ANSWER_ACTION_ID}:0`));
  slack.send("interactive", click("approve"));
  await slack.ingress.idle();
  assert.deepStrictEqual(
    seen.map(([kind, payload]) => [kind, payload.event_id ?? payload.actions]),
    [
      ["event", "Ev1"],
      ["interaction", [{ action_id: "approve", value: "v" }]],
    ],
  );
  assert.deepStrictEqual(seen[1]![1].message, { ts: "5.1" });
  assert.notInclude(JSON.stringify(seen), "verification");
  await slack.close();
});

it("lets a stop and a click past messages that wait on T3", async () => {
  const db = memory();
  let clicked!: () => void;
  let stoppedAt!: (at: number | undefined) => void;
  const click = new Promise<void>((resolve) => (clicked = resolve));
  const stop = new Promise<number | undefined>((resolve) => (stoppedAt = resolve));
  const slack = await slackOn(db, {
    onEvent: () => new Promise(() => {}),
    onInteraction: async () => {
      clicked();
      return true;
    },
    onStop: (at) => stoppedAt(at),
  });
  await slack.ingress.start();
  for (let index = 0; index <= INGRESS_CONCURRENCY; index++)
    slack.send("events_api", mention(`Ev${index}`, {}, `${100 + index}.1`));
  slack.send("interactive", slackInteractionBody({ type: "message_action" }));
  slack.send(
    "events_api",
    slackEventBody("Stop", {
      type: "agent_session_stopped",
      channel: "C1",
      thread_ts: "100.1",
      user: "U1",
      event_ts: "150.5",
    }),
  );
  await click;
  assert.strictEqual(await stop, 150_500);
  const untouched = db.prepare("SELECT envelope_key FROM slack_ingress WHERE attempts = 0").all();
  assert.deepStrictEqual(
    untouched.map((row) => row.envelope_key),
    [`event:Ev${INGRESS_CONCURRENCY}`],
  );
  await slack.close();
});

it("refuses a request the receiver didn't make, so the handler is safe if served over HTTP", async () => {
  const slack = await slackOn(memory());
  const response = await slack.parts.adapter.handleWebhook(
    new Request("http://127.0.0.1/slack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(mention("Forged")),
    }),
  );
  assert.strictEqual(response.status, 401);
  assert.isEmpty(slack.events);
  await slack.close();
});

const SECRET = "test-signing-secret";
const NOW = 1_800_000_000_000;

const sign = (body: string | Buffer, timestamp = String(NOW / 1000), secret = SECRET) => ({
  "x-slack-request-timestamp": timestamp,
  "x-slack-signature": `v0=${NodeCrypto.createHmac("sha256", secret)
    .update(`v0:${timestamp}:`)
    .update(body)
    .digest("hex")}`,
});

/** The Slack host receiving signed HTTP, as Slack reaches it through a proxy. */
async function slackOverHttp(
  db: NodeSqlite.DatabaseSync,
  options: Parameters<typeof slackOn>[1] = {},
) {
  const probe = NodeHttp.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as NodeNet.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const slack = await slackOn(db, {
    transport: { kind: "http", port, signingSecret: SECRET },
    ingressTimers: {
      now: () => NOW,
      sleep: async () => {},
      timeout: never,
      grace: async () => {},
    },
    ...options,
  });
  await slack.ingress.start();
  const post = async (path: string, body: string | Buffer, headers = sign(body)) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { ...headers, connection: "close" },
      body: new Uint8Array(Buffer.from(body)),
    });
    return { status: response.status, text: await response.text() };
  };
  return {
    ...slack,
    post,
    event: async (body: unknown) => (await post(SLACK_EVENTS_PATH, JSON.stringify(body))).status,
    interact: async (payload: unknown) =>
      (await post(SLACK_INTERACTIONS_PATH, interactionForm(payload))).status,
  };
}

const interactionForm = (payload: unknown) =>
  new URLSearchParams({ payload: JSON.stringify(payload) }).toString();

const button = (action_id: string, extra: Record<string, unknown> = {}) =>
  slackInteractionBody({
    type: "block_actions",
    channel: { id: "C1" },
    trigger_id: "trigger-1",
    actions: [{ action_id, value: "v" }],
    ...extra,
  });

it("over HTTP, saves an event before answering 200, and runs a redelivery once", async () => {
  const db = memory();
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => (release = resolve));
  let handOffs = 0;
  const slack = await slackOverHttp(db, {
    onEvent: async () => {
      handOffs += 1;
      await stalled;
      return { type: "pending" };
    },
  });
  assert.strictEqual(await slack.event(mention("Ev1")), 200);
  assert.deepInclude(rows(db)[0], { envelope_key: "event:Ev1", state: "pending" });
  assert.strictEqual(await slack.event(mention("Ev1", { event_time: 5 })), 200);
  release();
  await slack.ingress.idle();
  assert.strictEqual(handOffs, 1);

  db.exec("PRAGMA query_only = ON");
  assert.strictEqual(await slack.event(mention("Ev2", {}, "200.1")), 503);
  db.exec("PRAGMA query_only = OFF");
  assert.strictEqual(await slack.event(mention("Ev2", {}, "200.1")), 200);
  await slack.ingress.idle();
  assert.strictEqual(handOffs, 2);
  await slack.close();
});

it("over HTTP, refuses what Slack didn't sign, or signed too long ago", async () => {
  const db = memory();
  const slack = await slackOverHttp(db);
  const body = JSON.stringify(mention("Ev1"));
  const at = (seconds: number) => sign(body, String(NOW / 1000 + seconds));
  const status = async (headers: Record<string, string>, sent: string | Buffer = body) =>
    (await slack.post(SLACK_EVENTS_PATH, sent, headers as ReturnType<typeof sign>)).status;
  assert.strictEqual(await status({}), 401);
  assert.strictEqual(await status(sign(body, undefined, "another-secret")), 401);
  assert.strictEqual(await status(sign(body), `${body} `), 401);
  assert.strictEqual(await status({ ...at(0), "x-slack-signature": "v0=short" }), 401);
  assert.strictEqual(await status(at(-301)), 401);
  assert.strictEqual(await status(at(301)), 401);
  // Bytes that no string stands for can't be handed on as they were signed.
  const broken = Buffer.from([0x7b, 0xff, 0x7d]);
  assert.strictEqual(await status(sign(broken), broken), 401);
  assert.strictEqual(await status(sign("not json"), "not json"), 400);
  assert.isEmpty(rows(db));
  assert.strictEqual(await status(at(-300)), 200);
  await slack.ingress.idle();
  assert.lengthOf(slack.events, 1);
  assert.notInclude(slack.logs.join("\n"), "fix the build");
  assert.notInclude(slack.logs.join("\n"), "not json");
  assert.notInclude(slack.logs.join("\n"), "v0=");
  await slack.close();
});

it("over HTTP, answers a signed URL challenge and nothing on other paths", async () => {
  const db = memory();
  const slack = await slackOverHttp(db);
  const challenge = JSON.stringify({ type: "url_verification", challenge: "abc" });
  assert.deepStrictEqual(await slack.post(SLACK_EVENTS_PATH, challenge), {
    status: 200,
    text: "abc",
  });
  const forged = await slack.post(SLACK_EVENTS_PATH, challenge, sign(challenge, undefined, "x"));
  assert.deepStrictEqual(forged, { status: 401, text: "" });
  assert.strictEqual((await slack.post("/slack", challenge)).status, 404);
  assert.isEmpty(rows(db));
  await slack.close();
});

it("over HTTP, handles only this installation, and shortcuts that don't name the app", async () => {
  const db = memory();
  const taken: Array<string> = [];
  const offered: Array<SlackSignedProof> = [];
  const slack = await slackOverHttp(db, {
    onInteraction: async (body) => {
      taken.push(JSON.parse(new URLSearchParams(body).get("payload")!).callback_id);
      return true;
    },
    onSignedInteraction: (proof) => {
      offered.push(proof);
      return false;
    },
  });
  await slack.event(mention("Other-app", { api_app_id: "A2" }, "1.1"));
  await slack.event(mention("No-app", { api_app_id: undefined }, "2.1"));
  await slack.event(mention("Other-team", { team_id: "T2" }, "3.1"));
  await slack.interact(button("approve", { api_app_id: "A2" }));
  await slack.interact(button("approve", { team: { id: "T2" } }));
  assert.isEmpty(rows(db));
  assert.isEmpty(offered);
  await slack.interact(
    slackInteractionBody({
      type: "message_action",
      callback_id: "switch_model",
      api_app_id: undefined,
    }),
  );
  await slack.ingress.idle();
  assert.deepStrictEqual(taken, ["switch_model"]);
  assert.lengthOf(offered, 1);
  assert.isEmpty(slack.events);
  await slack.close();
});

it("over HTTP, hands a granted click on as Slack signed it, once and to nobody else", async () => {
  const db = memory();
  const granted: Array<SlackSignedProof> = [];
  const observed: Array<unknown> = [];
  const local: Array<string> = [];
  let peerUp = false;
  const slack = await slackOverHttp(db, {
    onObservation: (_kind, payload) => void observed.push(payload),
    onInteraction: async (body) => {
      local.push(new URLSearchParams(body).get("payload")!);
      return false;
    },
    onSignedInteraction: (proof) => {
      const payload = new URLSearchParams(proof.body).get("payload")!;
      assert.notInclude(payload, ANSWER_ACTION_ID);
      if (!payload.includes('"action_id":"approve"')) return false;
      if (!peerUp) throw new Error("the outbox is full");
      granted.push(proof);
      return true;
    },
  });
  // Encoded as Slack might and `URLSearchParams` wouldn't, so only the original bytes verify.
  const body = `payload=${encodeURIComponent(JSON.stringify(button("approve", { note: "é b" })))}`;
  assert.strictEqual((await slack.post(SLACK_INTERACTIONS_PATH, body)).status, 503);
  assert.isEmpty(rows(db));
  peerUp = true;
  assert.strictEqual((await slack.post(SLACK_INTERACTIONS_PATH, body)).status, 200);
  assert.strictEqual((await slack.post(SLACK_INTERACTIONS_PATH, body)).status, 200);
  await slack.ingress.idle();
  const headers = sign(body);
  assert.deepStrictEqual(granted, [
    {
      body,
      timestamp: headers["x-slack-request-timestamp"],
      signature: headers["x-slack-signature"],
    },
  ]);
  assert.isEmpty(observed);
  assert.isEmpty(local);
  assert.deepStrictEqual(
    rows(db).map((row) => [row.state, row.body]),
    [["handled", ""]],
  );

  assert.strictEqual(await slack.interact(button("other")), 200);
  assert.strictEqual(await slack.interact(button("other")), 200);
  assert.strictEqual(await slack.interact(button(`${ANSWER_ACTION_ID}:0`)), 200);
  await slack.ingress.idle();
  assert.lengthOf(granted, 1);
  assert.lengthOf(observed, 1);
  assert.lengthOf(local, 2);
  await slack.close();
});

it("over HTTP, a restart hands on what was answered but not finished", async () => {
  const db = memory();
  let reached!: () => void;
  const inCore = new Promise<void>((resolve) => (reached = resolve));
  const before = await slackOverHttp(db, {
    onEvent: () => {
      reached();
      return new Promise(() => {});
    },
  });
  assert.strictEqual(await before.event(mention("Ev1")), 200);
  await inCore;
  await before.close();
  // The same database serves either transport.
  const after = await slackOn(db);
  await after.ingress.start();
  assert.isTrue(after.send("events_api", mention("Ev1")));
  await after.ingress.idle();
  assert.lengthOf(after.events, 1);
  await after.close();
});
