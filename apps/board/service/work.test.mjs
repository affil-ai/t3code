import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coordinator } from "./work.mjs";

const calendar = {
  title: "Update calendar reward multipliers",
  scopes: ["affil/product/42/reward-calendar"],
};
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "board-"));
  let time = Date.now();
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
    rmSync(dir, { recursive: true });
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

test("one winner across environments, alternate phrasing and descendant scopes", async (t) => {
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
  assert.equal(results.filter((x) => x.decision === "acquired").length, 1);
  const id = results[0].item.id;
  assert.ok(results.slice(1).every((x) => x.decision === "existing" && x.items[0].id === id));
  await call("client1", "join", { id });
  await call("client1", "join", { id });
  await assert.rejects(call("client1", "finish", { id, note: "no" }), /owner/);
  await call("client0", "update", { id, note: "reviewing", waiting: true });
  await restart();
  assert.equal(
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
  assert.deepEqual(notifications, [["client1", id]]);
  assert.equal((await call("client1", "search", { id })).items[0].state, "done");
  assert.equal((await call("client1", "begin", calendar)).decision, "acquired");
});

test("scope expansion is atomic, related language only suggests matches", async (t) => {
  const { call } = setup(t);
  const {
    item: { id },
  } = await call("a", "begin", calendar);
  const other = { title: "Fix rotating categories", scopes: ["affil/product/99/reward-calendar"] };
  assert.equal((await call("b", "begin", other)).decision, "possible");
  assert.equal((await call("b", "begin", { ...other, distinctFrom: [id] })).decision, "acquired");
  assert.equal(
    (await call("a", "update", { id, note: "extend", scopes: other.scopes })).decision,
    "overlap",
  );
  assert.equal(
    (await call("c", "begin", { ...calendar, scopes: ["affil/product"] })).decision,
    "overlap",
  );
  assert.deepEqual((await call("a", "search", { id })).items[0].scopes, calendar.scopes);
  assert.equal(
    (await call("a", "update", { id, note: "extended", scopes: ["repo/org/project/calendar"] }))
      .decision,
    "updated",
  );
  await call("a", "finish", { id, note: "superseded", dropped: true });
});
test("interrupted ownership requires explicit handoff, stale owners cannot write", async (t) => {
  const { call, maintain, offline, restart } = setup(t);
  const {
    item: { id },
  } = await call("a", "begin", calendar);
  offline.add("a");
  await restart();
  await maintain();
  assert.equal((await call("b", "begin", calendar)).items[0].state, "interrupted");
  assert.equal((await call("b", "begin", { ...calendar, takeover: id })).decision, "acquired");
  offline.delete("a");
  await assert.rejects(call("a", "finish", { id, note: "late" }), /owner/);
});
test("private claims hide details, including from followers", async (t) => {
  const { call } = setup(t);
  const {
    item: { id },
  } = await call("a", "begin", { ...calendar, private: true });
  assert.deepEqual((await call("b", "search", {})).items, []);
  for (const x of [
    (await call("b", "begin", calendar)).items[0],
    (await call("b", "join", { id })).item,
  ]) {
    assert.equal(x.owner, undefined);
    assert.equal(x.title, undefined);
    assert.equal(x.scopes, undefined);
  }
});
test("retries survive restart and never authorize a different sender", async (t) => {
  const { call, restart, offline } = setup(t);
  const id = crypto.randomUUID();
  const result = await call("a", "begin", calendar, id);
  await restart();
  assert.deepEqual(await call("a", "begin", calendar, id), result);
  await assert.rejects(call("b", "begin", calendar, id), /reused/);
  await call("a", "finish", { id: result.item.id, note: "verified" });
  await assert.rejects(call("a", "begin", calendar, id), /Claim changed/);
  offline.add("b");
  await assert.rejects(call("b", "search"), /active/);
});

test("reusing a parent scope cannot silently discard a privacy request", async (t) => {
  const { call, offline, maintain } = setup(t);
  const { item } = await call("a", "begin", calendar);
  await assert.rejects(
    call("a", "begin", { ...calendar, private: true, scopes: [calendar.scopes[0] + "/q1"] }),
    /Visibility mismatch/,
  );
  offline.add("a");
  await maintain();
  await assert.rejects(
    call("b", "begin", { ...calendar, private: true, takeover: item.id }),
    /Visibility mismatch/,
  );
  assert.equal((await call("b", "search", { id: item.id })).items[0].state, "interrupted");
});

test("restart past the SDK lease recovers holds, progress, completion and abandoned work", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { call, restart, maintain, offline } = setup(t);
  const ids = {};
  for (const name of ["finish", "wait", "update", "interrupt"]) {
    ids[name] = (await call(name, "begin", { title: name, scopes: ["repo/" + name] })).item.id;
  }
  await restart();
  t.mock.timers.setTime(Date.now() + 3600000);
  assert.equal(
    (await call("finish", "finish", { id: ids.finish, note: "verified" })).decision,
    "done",
  );
  assert.equal(
    (await call("wait", "update", { id: ids.wait, note: "waiting", waiting: true })).item.state,
    "waiting",
  );
  assert.equal(
    (await call("update", "update", { id: ids.update, note: "progress" })).item.state,
    "active",
  );
  offline.add("interrupt");
  await maintain();
  assert.equal(
    (await call("other", "search", { id: ids.interrupt })).items[0].state,
    "interrupted",
  );
});
