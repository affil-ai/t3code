import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { coordinator } from "./work.mjs";

const calendar = {
  title: "Update calendar reward multipliers",
  scopes: ["affil/product/42/reward-calendar"],
};
function setup(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-"));
  let time = 1700000000000;
  const notifications = [],
    offline = new Set();
  const start = () =>
    coordinator(
      dir,
      async (w) => !offline.has(w.env),
      async (w, id) => notifications.push([w.env, id]),
      () => time,
    );
  let service = start();
  t.after(async () => {
    await service.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const call = (env, tool, args = {}, id = crypto.randomUUID()) =>
    service.run(env, { threadId: "thread", tool: "board_" + tool, args, id });
  return {
    call,
    notifications,
    offline,
    maintain: async () => {
      time += 310000;
      await service.maintain();
    },
    restart: async () => {
      await service.close();
      service = start();
    },
  };
}

NodeTest.test(
  "one winner across environments, alternate phrasing and descendant scopes",
  async (t) => {
    const { call, restart, maintain, notifications } = setup(t);
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        call(
          "client" + i,
          "begin",
          i % 2
            ? { title: "Fix rotating categories", scopes: ["affil/product/42/rotating-categories"] }
            : calendar,
        ),
      ),
    );
    NodeAssert.equal(results.filter((x) => x.decision === "acquired").length, 1);
    const id = results[0].item.id;
    NodeAssert.ok(results.slice(1).every((x) => x.decision === "existing" && x.items[0].id === id));
    await call("client1", "join", { id });
    await call("client1", "join", { id });
    await NodeAssert.rejects(call("client1", "finish", { id, note: "no" }), /owner/);
    await call("client0", "update", { id, note: "reviewing", waiting: true });
    await restart();
    NodeAssert.equal(
      (await call("client1", "begin", { ...calendar, scopes: [calendar.scopes[0] + "/2027-q1"] }))
        .decision,
      "existing",
    );
    await call("client0", "begin", calendar);
    await maintain();
    await call("client0", "finish", { id, note: "Checked projection" });
    await restart();
    await maintain();
    await maintain();
    NodeAssert.deepEqual(notifications, [["client1", id]]);
    NodeAssert.equal((await call("client1", "search", { id })).items[0].state, "done");
    NodeAssert.equal((await call("client1", "begin", calendar)).decision, "acquired");
  },
);

NodeTest.test("scope expansion is atomic, related language only suggests matches", async (t) => {
  const { call } = setup(t);
  const {
    item: { id },
  } = await call("a", "begin", calendar);
  const other = { title: "Fix rotating categories", scopes: ["affil/product/99/reward-calendar"] };
  NodeAssert.equal((await call("b", "begin", other)).decision, "possible");
  NodeAssert.equal(
    (await call("b", "begin", { ...other, distinctFrom: [id] })).decision,
    "acquired",
  );
  NodeAssert.equal(
    (await call("a", "update", { id, note: "extend", scopes: other.scopes })).decision,
    "overlap",
  );
  NodeAssert.equal(
    (await call("c", "begin", { ...calendar, scopes: ["affil/product"] })).decision,
    "overlap",
  );
  NodeAssert.deepEqual((await call("a", "search", { id })).items[0].scopes, calendar.scopes);
  NodeAssert.equal(
    (await call("a", "update", { id, note: "extended", scopes: ["repo/org/project/calendar"] }))
      .decision,
    "updated",
  );
  await call("a", "finish", { id, note: "superseded", dropped: true });
});
NodeTest.test(
  "interrupted ownership requires explicit handoff, stale owners cannot write",
  async (t) => {
    const { call, maintain, offline, restart } = setup(t);
    const {
      item: { id },
    } = await call("a", "begin", calendar);
    offline.add("a");
    await restart();
    await maintain();
    NodeAssert.equal((await call("b", "begin", calendar)).items[0].state, "interrupted");
    NodeAssert.equal(
      (await call("b", "begin", { ...calendar, takeover: id })).decision,
      "acquired",
    );
    offline.delete("a");
    await NodeAssert.rejects(call("a", "finish", { id, note: "late" }), /owner/);
  },
);
NodeTest.test("private claims hide details, including from followers", async (t) => {
  const { call } = setup(t);
  const {
    item: { id },
  } = await call("a", "begin", { ...calendar, private: true });
  NodeAssert.deepEqual((await call("b", "search", {})).items, []);
  for (const x of [
    (await call("b", "begin", calendar)).items[0],
    (await call("b", "join", { id })).item,
  ]) {
    NodeAssert.equal(x.owner, undefined);
    NodeAssert.equal(x.title, undefined);
    NodeAssert.equal(x.scopes, undefined);
  }
});
NodeTest.test("retries survive restart and never authorize a different sender", async (t) => {
  const { call, restart, offline } = setup(t);
  const id = crypto.randomUUID();
  const result = await call("a", "begin", calendar, id);
  await restart();
  NodeAssert.deepEqual(await call("a", "begin", calendar, id), result);
  await NodeAssert.rejects(call("b", "begin", calendar, id), /reused/);
  await call("a", "finish", { id: result.item.id, note: "verified" });
  await NodeAssert.rejects(call("a", "begin", calendar, id), /Claim changed/);
  offline.add("b");
  await NodeAssert.rejects(call("b", "search"), /active/);
});

NodeTest.test("reusing a parent scope cannot silently discard a privacy request", async (t) => {
  const { call, offline, maintain } = setup(t);
  const { item } = await call("a", "begin", calendar);
  await NodeAssert.rejects(
    call("a", "begin", { ...calendar, private: true, scopes: [calendar.scopes[0] + "/q1"] }),
    /Visibility mismatch/,
  );
  offline.add("a");
  await maintain();
  await NodeAssert.rejects(
    call("b", "begin", { ...calendar, private: true, takeover: item.id }),
    /Visibility mismatch/,
  );
  NodeAssert.equal((await call("b", "search", { id: item.id })).items[0].state, "interrupted");
});

NodeTest.test(
  "restart past the SDK lease recovers holds, progress, completion and abandoned work",
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
    const { call, restart, maintain, offline } = setup(t);
    const ids = {};
    for (const name of ["finish", "wait", "update", "interrupt"]) {
      ids[name] = (await call(name, "begin", { title: name, scopes: ["repo/" + name] })).item.id;
    }
    await restart();
    t.mock.timers.setTime(1700003600000);
    NodeAssert.equal(
      (await call("finish", "finish", { id: ids.finish, note: "verified" })).decision,
      "done",
    );
    NodeAssert.equal(
      (await call("wait", "update", { id: ids.wait, note: "waiting", waiting: true })).item.state,
      "waiting",
    );
    NodeAssert.equal(
      (await call("update", "update", { id: ids.update, note: "progress" })).item.state,
      "active",
    );
    offline.add("interrupt");
    await maintain();
    NodeAssert.equal(
      (await call("other", "search", { id: ids.interrupt })).items[0].state,
      "interrupted",
    );
  },
);
