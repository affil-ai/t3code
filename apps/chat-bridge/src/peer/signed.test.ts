import { expect, it } from "vite-plus/test";
import { parseConfig } from "../config.ts";
import { signedActions, signedPrefix } from "./signed.ts";
import { CHANNEL, configOf, harness, TOKEN } from "./testHarness.ts";

const observe = { signedActionIds: ["release"], signedDirectActionIds: ["decide"] };
function click(channel: string, ids: string[], container = channel) {
  const payload = JSON.stringify({
    type: "block_actions",
    channel: { id: channel },
    container: { channel_id: container },
    user: { id: "U123" },
    actions: ids.map((action_id) => ({ action_id })),
    message: { text: "private note" },
  });
  return {
    body: new URLSearchParams({ payload }).toString(),
    timestamp: "1800000000",
    signature: "v0=" + "b".repeat(64),
  };
}

it("requires direct HTTP and distinct channel and direct-message grants for signed clicks", () => {
  const peer = {
    name: "example",
    route: { projectId: "p" },
    socketPath: "/tmp/example/sock",
    observe,
  };
  const raw = { t3Url: "http://localhost", allowedUserIds: [], channelProjects: [], peer };
  expect(() => parseConfig(raw)).toThrow(/http/);
  expect(parseConfig({ ...raw, slack: { transport: "http" } }).peer?.name).toBe("example");
  const actions = signedActions(configOf(peer.socketPath, { observe }), TOKEN, () => 1800000000000);
  expect(actions.seal(click(CHANNEL, ["release"]))).toBeDefined();
  for (const proof of [
    click("CUNKNOWN", ["release"]),
    click(CHANNEL, ["decide"]),
    click("D123", ["release"]),
    click("D123", ["decide", "release"]),
    click("D123", ["decide"], CHANNEL),
  ]) {
    expect(actions.seal(proof)).toBeUndefined();
  }
  const sealed = actions.seal(click("D123", ["decide"]))!;
  expect(
    signedActions(configOf(peer.socketPath), TOKEN, () => 1800000000000).forPeer(sealed.payload),
  ).toBeUndefined();
  expect(
    signedActions(
      configOf(peer.socketPath, { observe }),
      TOKEN + "new",
      () => 1800000000000,
    ).forPeer(sealed.payload),
  ).toBeUndefined();
});

it("journals one encrypted form, redelivers it exactly and discards expired clicks", async () => {
  await using h = await harness({ config: { observe } });
  const proof = click("D123", ["decide"]);
  expect(h.peer.signedInteraction(proof)).toBe(true);
  expect(h.peer.signedInteraction(proof)).toBe(true);
  const rows = h.db.prepare("SELECT body FROM peer_delivery").all();
  expect(rows).toHaveLength(1);
  expect(String(rows[0]!.body)).toContain("sealed-action-v1:");
  expect(String(rows[0]!.body)).not.toContain(proof.signature);
  const first = await h.poll();
  expect(first[0]?.body).toEqual({
    kind: "interaction",
    payload: signedPrefix + JSON.stringify(proof),
  });
  expect(await h.poll()).toEqual(first);
  h.clock.now += 300001;
  expect(await h.poll()).toEqual([]);
  expect(h.peer.signedInteraction(proof)).toBe(false);
});
