// @effect-diagnostics nodeBuiltinImport:off -- Tests for a plain Node module.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, expect, it } from "vite-plus/test";

import { BridgeStore, ensureSchema } from "../store.ts";
import { createPeer, parsePeerConfig } from "./index.ts";
import { observationFor } from "./observe.ts";
import { startPeerServer } from "./server.ts";
import { CHANNEL, configOf, harness, request, TOKEN, turn } from "./testHarness.ts";

it("has no peer without config, and refuses config it doesn't understand", () => {
  assert.equal(parsePeerConfig(undefined), undefined);
  const base = { name: "office", socketPath: "/run/x/p.sock", route: { projectId: "p" } };
  expect(parsePeerConfig(base)).toMatchObject({
    displayName: "Office",
    channels: [],
    tokenEnv: "T3_CHAT_BRIDGE_PEER_TOKEN",
    observe: { channels: [], actionIds: [], callbackIds: [], responseUrls: false },
  });
  for (const wrong of [
    null,
    { ...base, name: "slack" },
    { ...base, name: "a:b" },
    { ...base, socketPath: "p.sock" },
    { ...base, socketPath: `/${"x".repeat(120)}` },
    { ...base, token: "in-the-file" },
    { ...base, route: {} },
    { ...base, channels: ["D0PRIVATE"] },
    { ...base, channels: "C0GRANTED" },
    { ...base, observe: { channels: ["G0PRIVATE"] } },
  ])
    expect(() => parsePeerConfig(wrong), JSON.stringify(wrong)).toThrow("Invalid config: peer");
});

it("needs a token, taken out of the environment", () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const make = () =>
    createPeer({
      config: configOf("/tmp/none/p.sock", { tokenEnv: "PEER_TEST_TOKEN" }),
      store: new BridgeStore(db),
      slack: undefined,
      localEnvironmentId: "env-local",
      log: () => {},
    });
  expect(make).toThrow("PEER_TEST_TOKEN");
  process.env.PEER_TEST_TOKEN = "short";
  expect(make).toThrow("PEER_TEST_TOKEN");
  process.env.PEER_TEST_TOKEN = TOKEN;
  make();
  assert.equal(process.env.PEER_TEST_TOKEN, undefined);
});

it("answers only its token, on a socket only its user can open", async () => {
  await using h = await harness();
  assert.equal(NodeFS.statSync(h.socketPath).mode & 0o777, 0o600);
  assert.equal(NodeFS.statSync(NodePath.dirname(h.socketPath)).mode & 0o777, 0o700);
  const status = async (path: string, options: Parameters<typeof request>[3], body: unknown = {}) =>
    (await request(h.socketPath, path, body, options)).status;
  assert.equal(await status("/v1/poll", { token: "" }), 401);
  assert.equal(await status("/v1/poll", { token: `${TOKEN}x` }), 401);
  assert.equal(await status("/nothing", { token: "wrong" }), 401);
  assert.equal(await status("/nothing", {}), 404);
  assert.equal(await status("/v1/poll", { method: "PUT" }), 405);
  assert.equal(await status("/v1/poll", { type: "text/plain" }), 415);
  assert.equal(await status("/v1/poll", { raw: "{" }), 400);
  assert.equal(await status("/v1/poll", {}, { all: true }), 400);
  assert.equal(await status("/v1/ack", {}, {}), 400);
  assert.equal(await status("/v1/submit", { token: "wrong" }, turn("event:1")), 401);
  expect(h.db.prepare("SELECT * FROM peer_submission").all()).toEqual([]);
  expect((await request(h.socketPath, "/v1/ack", { id: "unknown" })).body).toEqual({ ok: true });
});

it("replaces a dead socket, but never a live one, another file or an open directory", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "peer-server-"));
  const start = (socketPath: string) =>
    startPeerServer({
      socketPath,
      token: TOKEN,
      log: () => {},
      calls: {
        submit: () => ({}),
        file: () => ({}),
        poll: () => ({}),
        ack: () => ({}),
        refuse: () => ({}),
        release: () => ({}),
      },
    });
  try {
    const socketPath = NodePath.join(home, "p.sock");
    const live = await start(socketPath);
    await expect(start(socketPath)).rejects.toThrow("in use");
    await live.close();

    // A killed process leaves its socket behind.
    const script = `require("net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))`;
    const killed = NodeChildProcess.spawnSync(process.execPath, ["-e", script, socketPath]);
    assert.equal(killed.signal, "SIGKILL");
    assert.isTrue(NodeFS.existsSync(socketPath));
    await (await start(socketPath)).close();

    const file = NodePath.join(home, "file");
    NodeFS.writeFileSync(file, "keep");
    await expect(start(file)).rejects.toThrow("not a socket");
    assert.equal(NodeFS.readFileSync(file, "utf8"), "keep");
    const open = NodePath.join(home, "open");
    NodeFS.mkdirSync(open);
    NodeFS.chmodSync(open, 0o755);
    await expect(start(NodePath.join(open, "p.sock"))).rejects.toThrow("0700");
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});

it("passes on only public messages and its own buttons from granted channels, without credentials", () => {
  const config = configOf("/run/x/p.sock", {
    observe: { channels: ["C0PUBLIC"], actionIds: ["approve"], callbackIds: ["its_modal"] },
  });
  const message = (event: Record<string, unknown>) => ({
    token: "verification-token",
    event_id: "Ev1",
    event: { type: "message", channel: "C0PUBLIC", channel_type: "channel", text: "hi", ...event },
  });
  const click = (extra: Record<string, unknown> = {}) => ({
    type: "block_actions",
    token: "verification-token",
    trigger_id: "trigger",
    response_url: "https://hooks.slack.com/actions/secret",
    channel: { id: "C0PUBLIC" },
    actions: [{ action_id: "approve", value: "1" }],
    ...extra,
  });
  const event = observationFor(config, "event", message({}));
  assert.equal(event?.identity, "event:Ev1");
  expect(event?.payload).toContain('"text":"hi"');
  const button = observationFor(config, "interaction", click());
  expect(button?.payload).toContain("approve");
  for (const secret of ["verification-token", "trigger", "hooks.slack.com"])
    expect(`${event?.payload}${button?.payload}`).not.toContain(secret);

  for (const hidden of [
    message({ channel: "C0OTHER" }),
    message({ channel_type: "group" }),
    message({ channel: "D0PRIVATE", channel_type: "im" }),
    message({ channel_type: undefined }),
    message({ type: "reaction_added" }),
    "text",
  ])
    assert.equal(observationFor(config, "event", hidden), undefined, JSON.stringify(hidden));
  for (const hidden of [
    click({ channel: { id: "D0PRIVATE" } }),
    click({ channel: { id: "C0OTHER" } }),
    click({ container: { channel_id: "D0PRIVATE" } }),
    click({ channel: undefined }),
    click({ actions: [{ action_id: "approve" }, { action_id: "other" }] }),
    click({ actions: [] }),
    { type: "view_submission", view: { callback_id: "other" } },
  ])
    assert.equal(observationFor(config, "interaction", hidden), undefined, JSON.stringify(hidden));
  assert.isDefined(
    observationFor(config, "interaction", {
      type: "view_submission",
      view: { callback_id: "its_modal" },
    }),
  );
});

it("takes response_url out of clicks saved before it was withdrawn, refused ones too", async () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const observe = { actionIds: ["approve"] };
  const click = (user: string) => ({
    type: "block_actions",
    channel: { id: CHANNEL },
    user: { id: user },
    response_url: "https://hooks.slack.com/actions/secret",
    response_urls: [{ response_url: "https://hooks.slack.com/actions/secret" }],
    actions: [{ action_id: "approve" }],
  });
  let refused = "";
  {
    await using h = await harness({ db, config: { observe: { ...observe, responseUrls: true } } });
    h.peer.observe("interaction", click("U1"));
    h.peer.observe("interaction", click("U2"));
    const waiting = await h.poll();
    expect(waiting).toHaveLength(2);
    expect(JSON.stringify(waiting)).toContain("hooks.slack.com");
    refused = waiting[0]!.id;
    await request(h.socketPath, "/v1/refuse", { id: refused, code: "LATER" });
  }
  await using h = await harness({ db, config: { observe: { ...observe, responseUrls: false } } });
  expect(JSON.stringify(db.prepare("SELECT body FROM peer_delivery").all())).not.toContain("hooks");
  expect(await h.poll()).toHaveLength(1);
  await request(h.socketPath, "/v1/release", { id: refused });
  const told = await h.poll();
  expect(told.map((each) => each.id)).toContain(refused);
  expect(told).toHaveLength(2);
  expect(JSON.stringify(told)).not.toContain("hooks");
  for (const { body } of told)
    expect(JSON.parse((body as { payload: string }).payload)).toMatchObject({
      actions: [{ action_id: "approve" }],
    });
});
