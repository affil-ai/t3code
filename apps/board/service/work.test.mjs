import * as NodeEvents from "node:events";
import * as NodeSqlite from "node:sqlite";
import { routing, serveInspector } from "./inspector.mjs";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { decodeResult, t3, threadLocator } from "./t3.mjs";
import { coordinator } from "./work.mjs";

const calendar = {
  title: "Update calendar reward multipliers",
  scopes: ["affil/product/42/reward-calendar"],
};
function setup(t, lookup, send) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-"));
  let time = 1700000000000;
  const notifications = [],
    offline = new Set();
  const start = () =>
    coordinator(
      dir,
      lookup ?? (async ({ env, thread }) => ({ env, thread, active: !offline.has(env) })),
      send ?? (async (w, id) => notifications.push([w.env, id])),
      () => time,
    );
  let service = start();
  t.after(async () => {
    await service.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const call = (env, tool, args = {}, id = crypto.randomUUID(), threadId = "thread") =>
    service.run(env, { threadId, tool: "board_" + tool, args, id });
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
function handoffs(t, send) {
  const moves = new Map(),
    stopped = new Set();
  const locate = threadLocator(
    async (name, input) => {
      NodeAssert.equal(name, "t3_thread_read");
      const { environmentId: env, threadId } = input;
      const movedTo = moves.get(env + "/" + threadId);
      if (movedTo === "offline") throw Error("Unavailable");
      if (typeof movedTo === "string") {
        const failure = { _tag: "OrchestratorMcpFailure", code: movedTo };
        return decodeResult(name, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
        });
      }
      // A departed copy can still have an apparently running status.
      return {
        thread: { threadId, status: stopped.has(env) ? "interrupted" : "running", movedTo },
      };
    },
    new Set(["a", "b", "c"]),
  );
  const fixture = setup(t, locate, send);
  const move = (source, environmentId, threadId) => moves.set(source, { environmentId, threadId });
  return { ...fixture, move, moves, stopped };
}

NodeTest.test("a completed move immediately resumes only the exact imported thread", async (t) => {
  const { call, move, restart, maintain, notifications } = handoffs(t);
  const requestId = crypto.randomUUID();
  const { item } = await call("a", "begin", calendar, requestId);
  const id = item.id;
  await call("b", "join", { id }, undefined, "thread:import:one");
  await call("c", "join", { id });
  move("a/thread", "b", "thread:import:one");
  const [resumed, wrong] = await Promise.all([
    call("b", "begin", calendar, undefined, "thread:import:one"),
    call("b", "begin", { ...calendar, takeover: id }, undefined, "thread:import:two"),
  ]);
  NodeAssert.equal(resumed.decision, "acquired");
  NodeAssert.equal(resumed.item.id, id);
  NodeAssert.equal(resumed.item.followers, 1);
  NodeAssert.equal(wrong.decision, "existing");
  await NodeAssert.rejects(call("a", "begin", calendar, requestId), /No active/);
  await NodeAssert.rejects(call("a", "finish", { id, note: "late" }), /No active/);
  await restart();
  const updated = await call(
    "b",
    "update",
    { id, note: "after restart" },
    undefined,
    "thread:import:one",
  );
  NodeAssert.equal(updated.item.owner, "t3-thread://v2/b/thread:import:one");
  move("b/thread:import:one", "a", "back");
  await maintain();
  NodeAssert.equal((await call("c", "search", { id })).items[0].owner, "t3-thread://v2/a/back");
  await call("a", "finish", { id, note: "verified" }, undefined, "back");
  await maintain();
  NodeAssert.deepEqual(notifications, [["c", id]]);
});

NodeTest.test(
  "waiting private work follows repeated moves without exposing its details",
  async (t) => {
    const { call, move, maintain } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", { ...calendar, private: true });
    await call("a", "update", { id, waiting: true, note: "on hold" });
    move("a/thread", "b", "middle");
    move("b/middle", "c", "final");
    await maintain();
    const mine = await call("c", "search", { mine: true }, undefined, "final");
    NodeAssert.equal(mine.items[0].id, id);
    NodeAssert.equal(mine.items[0].state, "waiting");
    const unrelated = await call("c", "begin", { ...calendar, takeover: id });
    NodeAssert.equal(unrelated.decision, "existing");
    NodeAssert.equal(unrelated.items[0].title, undefined);
    NodeAssert.equal(unrelated.items[0].state, "waiting");
    await NodeAssert.rejects(
      call("c", "begin", { ...calendar, private: false }, undefined, "final"),
      /Visibility/,
    );
    const resumed = await call("c", "begin", calendar, undefined, "final");
    NodeAssert.equal(resumed.item.id, id);
    NodeAssert.equal(resumed.item.private, true);
    NodeAssert.equal(resumed.item.note, "on hold");
    NodeAssert.equal((await call("b", "search", { id })).items.length, 0);
  },
);

NodeTest.test(
  "an interrupted source cannot be taken over while its destination runs",
  async (t) => {
    const { call, move, maintain, stopped } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", calendar);
    stopped.add("a");
    await maintain();
    move("a/thread", "b", "imported");
    const other = await call("c", "begin", { ...calendar, takeover: id });
    NodeAssert.equal(other.decision, "existing");
    NodeAssert.equal(other.items[0].owner, "t3-thread://v2/b/imported");
    NodeAssert.equal(other.items[0].state, "active");
    NodeAssert.equal((await call("b", "begin", calendar, undefined, "imported")).item.id, id);
  },
);

NodeTest.test(
  "unverified destinations cannot release, redirect or take over a claim",
  async (t) => {
    const { call, move, moves, maintain } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", calendar);
    move("a/thread", "unknown", "thread");
    NodeAssert.equal(
      (await call("b", "begin", { ...calendar, takeover: id })).decision,
      "existing",
    );
    move("a/thread", "b", "middle");
    move("b/middle", "a", "thread");
    NodeAssert.equal((await call("c", "begin", calendar)).decision, "existing");
    moves.set("b/middle", "offline");
    await NodeAssert.rejects(call("c", "finish", { id, note: "stale" }), /owner/);
    await maintain();
    const result = await call("c", "search", { id });
    NodeAssert.equal(result.items[0].owner, "t3-thread://v2/a/thread");
    NodeAssert.equal(result.items[0].state, "active");
    moves.delete("b/middle");
    const update = await call("b", "update", { id, note: "continued" }, undefined, "middle");
    NodeAssert.equal(update.item.owner, "t3-thread://v2/b/middle");
  },
);

NodeTest.test(
  "a confirmed deleted owner can be recovered after the normal grace period",
  async (t) => {
    const { call, moves, maintain } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", calendar);
    moves.set("a/thread", "thread_not_found");
    NodeAssert.equal(
      (await call("b", "begin", { ...calendar, takeover: id })).decision,
      "existing",
    );
    await maintain();
    NodeAssert.equal((await call("b", "search", { id })).items[0].state, "interrupted");
    const resumed = await call("b", "begin", { ...calendar, takeover: id });
    NodeAssert.equal(resumed.decision, "acquired");
    NodeAssert.equal(resumed.item.id, id);
  },
);

NodeTest.test(
  "offline or unlinked owners retain conflicts, followers and takeover protection",
  async (t) => {
    const { call, moves, maintain, notifications, stopped } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", calendar);
    for (const error of ["offline", "invalid_request"]) {
      moves.set("a/thread", error);
      await maintain();
      const conflict = await call("b", "begin", calendar);
      NodeAssert.equal(conflict.decision, "existing");
      NodeAssert.equal(conflict.items[0].id, id);
      NodeAssert.equal(conflict.items[0].state, "active");
      NodeAssert.equal((await call("b", "join", { id })).decision, "joined");
    }
    moves.clear();
    stopped.add("a");
    await maintain();
    moves.set("a/thread", "offline");
    const blocked = await call("c", "begin", { ...calendar, takeover: id });
    NodeAssert.equal(blocked.decision, "existing");
    NodeAssert.equal(blocked.items[0].state, "interrupted");
    moves.clear();
    stopped.clear();
    await call("a", "finish", { id, note: "verified" });
    await maintain();
    NodeAssert.deepEqual(notifications, [["b", id]]);
  },
);

NodeTest.test(
  "moved private followers can look up redacted outcomes and receive one notice",
  async (t) => {
    const { call, move, moves, maintain, notifications, restart } = handoffs(t);
    for (const rejoin of ["none", "verified", "offline"]) {
      moves.clear();
      const {
        item: { id },
      } = await call("a", "begin", { ...calendar, private: true });
      await call("b", "join", { id });
      move("b/thread", "c", "destination");
      const destination = (tool) => call("c", tool, { id }, undefined, "destination");
      if (rejoin === "offline") moves.set("b/thread", "offline");
      if (rejoin !== "none") await destination("join");
      if (rejoin === "verified")
        NodeAssert.equal((await call("a", "search", { id })).items[0].followers, 1);
      move("b/thread", "c", "destination");
      await call("a", "finish", { id, note: "private result" });
      const before = (await destination("search")).items[0];
      NodeAssert.equal(before.state, "done");
      NodeAssert.equal(before.note, undefined);
      await restart();
      await maintain();
      await maintain();
      NodeAssert.deepEqual(notifications.splice(0), [["c", id]]);
      const result = (await destination("search")).items[0];
      NodeAssert.equal(result.state, "done");
      NodeAssert.equal(result.title, undefined);
      NodeAssert.equal(result.owner, undefined);
      NodeAssert.equal(result.note, undefined);
      NodeAssert.deepEqual((await call("c", "search", { id })).items, []);
    }
  },
);

NodeTest.test(
  "a verified follower returns before a slow chain and cancels remaining lookups",
  async (t) => {
    let moved = false;
    const started = Promise.withResolvers();
    const canceled = Promise.withResolvers();
    const { call } = setup(t, async ({ env, thread }, signal) => {
      if (moved && env === "old") {
        await started.promise;
        return { env: "new", thread: "import", active: true };
      }
      if (moved && env === "slow") {
        started.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        canceled.resolve();
      }
      return { env, thread, active: true };
    });
    const {
      item: { id },
    } = await call("home", "begin", { ...calendar, private: true });
    await call("old", "join", { id });
    await call("slow", "join", { id });
    moved = true;
    const found = await call("new", "search", { id }, undefined, "import");
    NodeAssert.equal(found.items[0].state, "active");
    NodeAssert.equal(found.items[0].note, undefined);
    await canceled.promise;
  },
);

NodeTest.test("a follower deadline preserves redaction even if a peer answers late", async (t) => {
  const deadline = new AbortController();
  const started = Promise.withResolvers(),
    late = Promise.withResolvers();
  let delayed = false;
  const { call } = setup(t, async ({ env, thread }) => {
    if (delayed && env === "old") {
      started.resolve();
      await late.promise;
      return { env: "new", thread: "import", active: true };
    }
    return { env, thread, active: true };
  });
  const {
    item: { id },
  } = await call("home", "begin", { ...calendar, private: true });
  await call("old", "join", { id });
  delayed = true;
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const search = call("new", "search", { id }, undefined, "import");
  await started.promise;
  deadline.abort();
  NodeAssert.deepEqual((await search).items, []);
  late.resolve();
  NodeAssert.equal((await call("home", "search", { id })).items[0].followers, 1);
});

NodeTest.test("a failed peer lookup cannot hide another moved private follower", async (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lookup-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true }));
  const login = NodePath.join(dir, "login.json"),
    t3Url = "http://127.0.0.1:3773";
  NodeFS.writeFileSync(login, JSON.stringify({ t3Url, accessToken: crypto.randomUUID() }));
  let failure,
    delayed,
    moved = false,
    closed = 0;
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "close", async () => {
    closed++;
  });
  t.mock.method(
    Client.prototype,
    "callTool",
    async ({ arguments: { environmentId, threadId } }) => {
      if (delayed && (environmentId === "bad" || environmentId === "old")) {
        delayed.started.push(threadId);
        if (threadId !== "slow-0") await delayed.resume.promise;
      }
      if (environmentId === "bad" && failure) {
        if (failure === "transport") throw Error("disconnected");
        return {
          isError: true,
          structuredContent: { _tag: "OrchestratorMcpFailure", code: "invalid_request" },
        };
      }
      const movedTo =
        moved && environmentId === "old" ? { environmentId: "new", threadId: "import" } : undefined;
      return { structuredContent: { thread: { threadId, status: "running", movedTo } } };
    },
  );
  const api = t3({
    login,
    t3Url,
    environmentId: "home",
    machines: ["bad", "old", "new"].map((environmentId) => ({ environmentId })),
  });
  const { call } = setup(t, async (who) => {
    try {
      return await api.locate(who);
    } finally {
      if (who.thread === "slow-0") delayed?.firstDone.resolve();
    }
  });
  const {
    item: { id },
  } = await call("home", "begin", { ...calendar, private: true });
  for (let i = 0; i < 5; i++) await call("bad", "join", { id }, undefined, "slow-" + i);
  await call("old", "join", { id });
  moved = true;
  for (failure of ["tool", "transport"]) {
    delayed = { started: [], resume: Promise.withResolvers(), firstDone: Promise.withResolvers() };
    const search = call("new", "search", { id }, undefined, "import");
    // The first peer has failed. All other peers should be in flight, and
    // the failed client must stay open until those requests have settled.
    await delayed.firstDone.promise;
    const started = [...delayed.started];
    const earlyCloses = closed;
    delayed.resume.resolve();
    const { items } = await search;
    delayed = undefined;
    NodeAssert.deepEqual(started, ["slow-0", "slow-1", "slow-2", "slow-3", "slow-4", "thread"]);
    NodeAssert.equal(earlyCloses, 0);
    NodeAssert.equal(items[0].state, "active");
    NodeAssert.equal(items[0].title, undefined);
    NodeAssert.equal(closed, failure === "tool" ? 0 : 1);
  }
  await call("new", "join", { id }, undefined, "import");
  NodeAssert.equal((await call("home", "search", { id })).items[0].followers, 6);
});

NodeTest.test(
  "an offline follower retry recognizes delivery at an intermediate address",
  async (t) => {
    const { call, move, moves, maintain, notifications, restart } = handoffs(t);
    const {
      item: { id },
    } = await call("a", "begin", { ...calendar, private: true });
    await call("b", "join", { id });
    moves.set("b/thread", "offline");
    await call("c", "join", { id });
    await call("a", "finish", { id, note: "private" });
    await maintain();
    NodeAssert.deepEqual(notifications, [["c", id]]);
    await restart();
    move("c/thread", "b", "latest");
    move("b/thread", "c", "thread");
    await maintain();
    await maintain();
    NodeAssert.deepEqual(notifications, [["c", id]]);
    const result = await call("b", "search", { id }, undefined, "latest");
    NodeAssert.equal(result.items[0].state, "done");
    NodeAssert.equal(result.items[0].note, undefined);
  },
);

NodeTest.test(
  "a failed close notice retries from the persisted follower address after a second move",
  async (t) => {
    const attempts = [];
    const { call, move, moves, maintain, restart } = handoffs(t, async (who, id, delivery) => {
      attempts.push([who, id, delivery]);
      if (attempts.length === 1) throw Error("offline");
    });
    const {
      item: { id },
    } = await call("a", "begin", { ...calendar, private: true });
    await call("b", "join", { id });
    await call("a", "finish", { id, note: "done" });
    move("b/thread", "c", "first");
    await maintain();
    await restart();
    moves.set("b/thread", "offline");
    move("c/first", "b", "second");
    await maintain();
    await maintain();
    NodeAssert.deepEqual(attempts, [
      [{ env: "c", thread: "first" }, id, id + "-0"],
      [{ env: "b", thread: "second" }, id, id + "-0"],
    ]);
    const { items } = await call("b", "search", { id }, undefined, "second");
    NodeAssert.equal(items[0].state, "done");
    NodeAssert.equal(items[0].note, undefined);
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

NodeTest.test(
  "Inspector preserves owners, isolates private work and shares replies across restart",
  async (t) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-web-"));
    const cfg = {
      environmentId: "home",
      machines: [{ name: "worker-2", environmentId: "peer" }],
      inspector: {
        machine: "home-1",
        channels: { C1: "engineering", C2: "support" },
        fallback: "general",
        routes: { "affil/product": "support" },
      },
    };
    const offline = new Set();
    let moved = false;
    let time = 1700000000000;
    const start = (config) =>
      coordinator(
        dir,
        async ({ env, thread }) => ({
          env: moved && env === "home" ? "peer" : env,
          thread,
          active: !offline.has(env),
        }),
        async () => {},
        () => time,
        config,
      );
    let service = start();
    t.after(async () => {
      await service.close();
      NodeFS.rmSync(dir, { recursive: true });
    });
    const run = (env, tool, args) =>
      service.run(env, { threadId: "test", tool: "board_" + tool, args, id: crypto.randomUUID() });
    const { item } = await run("peer", "begin", calendar);
    await run("home", "begin", { private: true, title: "hidden record", scopes: ["test/private"] });
    await service.close();
    service = start(cfg);
    await service.seed();
    const origin = "https://example.org";
    const call = async (path, body, from = origin) => {
      const res = await service.inspect(
        new Request(origin + "/board" + path, {
          method: body ? "POST" : "GET",
          headers: {
            "x-inspect-token": "page",
            "x-board-profile": "alex",
            "content-type": "application/json",
            origin: from,
            "x-actor": "worker-2",
          },
          body: JSON.stringify(body),
        }),
      );
      return { status: res.status, ...(await res.json()) };
    };
    NodeAssert.deepEqual((await call("/channels")).channels.map((c) => c.path).sort(), [
      "engineering",
      "general",
      "support",
    ]);
    const { tasks } = await call("/tasks?state=all");
    NodeAssert.equal(tasks.length, 1);
    const { message } = tasks[0];
    NodeAssert.equal(message.channel, "support");
    NodeAssert.equal(message.task.owner, "t3:user:worker-2");
    NodeAssert.equal(
      (await call("/actors")).actors.find((a) => a.id === message.task.owner).name,
      "worker-2",
    );
    NodeAssert.equal(
      (await call("/tasks/" + message.id + "/cancel", { reason: "no" })).status,
      403,
    );
    NodeAssert.equal((await call("/messages/" + message.id + "/edit", { text: "no" })).status, 403);
    NodeAssert.equal(
      (await call("/messages", { re: message.id, text: "no" }, "https://evil.example")).status,
      403,
    );
    NodeAssert.equal((await call("/messages", { re: message.id, text: "reviewed" })).status, 201);
    const manual = await call("/tasks", { channel: "engineering", text: "A human task" });
    NodeAssert.equal(manual.task.task.owner, "t3:user:inspector");
    NodeAssert.equal((await run("peer", "search", {})).inspectorTasks[0].title, "A human task");
    NodeAssert.equal(
      (await call("/tasks/" + manual.task.id + "/cancel", { reason: "own task" })).status,
      200,
    );
    await service.close();
    service = start(cfg);
    await service.seed();
    const result = (await run("home", "search", { id: item.id })).items[0];
    NodeAssert.deepEqual(result.comments, ["reviewed"]);
    NodeAssert.equal(result.machine, "worker-2");
    NodeAssert.equal((await run("home", "begin", calendar)).decision, "existing");
    await run("peer", "update", { id: item.id, note: "check", waiting: true });
    await run("peer", "finish", { id: item.id, note: "verified" });
    NodeAssert.equal((await call("/tasks?state=all")).tasks.length, 2);
    const next = await run("peer", "begin", calendar);
    offline.add("peer");
    time += 310000;
    await service.maintain();
    const transfer = await run("home", "begin", { ...calendar, takeover: next.item.id });
    NodeAssert.equal(transfer.item.machine, "home-1");
    const open = (await call("/tasks?state=open")).tasks;
    NodeAssert.equal(open.length, 1);
    NodeAssert.equal(open[0].message.task.owner, "t3:user:home-1");
    NodeAssert.equal(open[0].message.task.claim.token, undefined);
    offline.delete("peer");
    moved = true;
    const resumed = await run("peer", "begin", calendar);
    NodeAssert.equal(resumed.item.id, next.item.id);
    NodeAssert.equal(resumed.item.machine, "worker-2");
    const cards = (await call("/tasks?state=open")).tasks;
    NodeAssert.equal(cards.length, 1);
    NodeAssert.equal(cards[0].message.task.owner, "t3:user:worker-2");
  },
);

NodeTest.test("channel routing respects the bridge environment and the public directory", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-route-"));
  const bridge = NodePath.join(dir, "fixture.db");
  const db = new NodeSqlite.DatabaseSync(bridge);
  db.exec(`CREATE TABLE binding(thread_id TEXT,channel_id TEXT,muted INTEGER);
    CREATE TABLE thread_environment(thread_id TEXT,environment_id TEXT);
    INSERT INTO binding VALUES ('local','C1',0), ('linked','C2',0), ('private','C3',0), ('muted','C1',1), ('many','C1',0), ('many','C2',0);
    INSERT INTO thread_environment VALUES ('linked','remote');`);
  db.close();
  const r = routing({
    environmentId: "home",
    machines: [],
    inspector: {
      machine: "home-1",
      channels: { C1: "design", C2: "engineering" },
      fallback: "general",
      bridge,
    },
  });
  t.after(() => {
    r.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const name = (thread, env = "home") => r.channel({ thread, env, scopes: [] });
  NodeAssert.equal(name("local"), "design");
  NodeAssert.equal(name("linked", "remote"), "engineering");
  for (const thread of ["linked", "muted", "many", "private", "unknown"])
    NodeAssert.equal(name(thread), "general");
});

NodeTest.test("Inspector authenticates the page and API and strips the password", async (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "board-http-"));
  const passwordFile = NodePath.join(dir, "password");
  const password = crypto.randomUUID();
  NodeFS.writeFileSync(passwordFile, password);
  const server = serveInspector(
    { host: "127.0.0.1", port: 0, origin: "https://example.org", passwordFile },
    async (req) =>
      Response.json({
        url: req.url,
        credentials: req.headers.has("authorization"),
        body: await req.text(),
      }),
  );
  await NodeEvents.once(server, "listening");
  t.after(() => {
    server.close();
    NodeFS.rmSync(dir, { recursive: true });
  });
  const url = "http://127.0.0.1:" + server.address().port;
  for (const path of ["/", "/tasks", "/board/tasks", "/app.js"])
    NodeAssert.equal((await fetch(url + path)).status, 401);
  const headers = { authorization: "Basic " + Buffer.from("board:" + password).toString("base64") };
  const res = await fetch(url + "/board/messages", { method: "POST", headers, body: "hello" });
  NodeAssert.deepEqual(await res.json(), {
    url: "https://example.org/board/messages",
    credentials: false,
    body: "hello",
  });
});
