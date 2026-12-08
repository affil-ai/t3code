import { assert, it } from "vite-plus/test";

import { loadScore, type MachineLoad, MachinePools, pickMachine, pressureLevel } from "./pool.ts";

const A = { environmentId: "env-a", projectId: "p-a" };
const B = { environmentId: "env-b", projectId: "p-b" };
const C = { environmentId: "env-c", projectId: "p-c" };
const loads = (entries: Record<string, MachineLoad | undefined>) =>
  new Map(Object.entries(entries));

it("picks the least loaded machine that answered", () => {
  assert.strictEqual(
    pickMachine(
      [A, B, C],
      loads({
        "env-a": { cpuUsedPercent: 40, memoryAvailableGb: 20, memoryTotalGb: 32 },
        "env-b": { cpuUsedPercent: 10, memoryAvailableGb: 4, memoryTotalGb: 32 },
        "env-c": { cpuUsedPercent: 30, memoryAvailableGb: 24, memoryTotalGb: 32 },
      }),
    ),
    C,
    "memory counts as much as CPU: the busier of the two is the load",
  );
  assert.strictEqual(pickMachine([A, B], loads({ "env-a": undefined, "env-b": {} })), B);
  assert.isUndefined(pickMachine([A, B], loads({})));
  // Pressure outranks the numbers, and a nearly full disk counts as severe.
  assert.strictEqual(
    pickMachine(
      [A, B, C],
      loads({
        "env-a": { cpuUsedPercent: 0, pressure: { io: "severe" } },
        "env-b": { cpuUsedPercent: 0, pressure: { memory: "some" } },
        "env-c": { cpuUsedPercent: 90, pressure: { memory: "none", io: "none" } },
      }),
    ),
    C,
  );
  assert.strictEqual(pressureLevel({ diskFreeGb: 2 }), 2);
  assert.strictEqual(pressureLevel({ pressure: { cpu: "none" }, diskFreeGb: 80 }), 0);
  // Only a pressed machine answers: it still takes the chat.
  assert.strictEqual(pickMachine([A, B], loads({ "env-a": { pressure: { io: "severe" } } })), A);
});

it("counts recent starts until the machine's own load shows them, and takes turns on a tie", () => {
  const idle = loads({ "env-a": { cpuUsedPercent: 0 }, "env-b": { cpuUsedPercent: 0 } });
  assert.strictEqual(pickMachine([A, B], idle), A, "list order breaks a full tie");
  assert.strictEqual(pickMachine([A, B], idle, new Map([["env-a", [10]]])), B);
  assert.isAbove(loadScore({ cpuUsedPercent: 10 }, 2), loadScore({ cpuUsedPercent: 30 }, 0));
});

it("remembers a placement per event and forgets starts after two minutes", async () => {
  const meta = new Map<string, string>();
  const answering: Record<string, MachineLoad | undefined> = { "env-a": {}, "env-b": {} };
  let clock = 0;
  const lines: Array<string> = [];
  const pools = new MachinePools({
    store: { meta: (key) => meta.get(key), setMeta: (key, value) => void meta.set(key, value) },
    t3: {
      upload: async () => {},
      call: async <T>(tool: string, args: Record<string, unknown>) => {
        assert.strictEqual(tool, "t3_environment_read");
        const machine = answering[String(args.environmentId)];
        if (machine === undefined) throw new Error("no answer");
        return { machine } as T;
      },
    },
    now: () => clock,
    log: (line) => lines.push(line),
  });
  const route = { projectId: "p-a", environmentId: "env-a", pool: [A, B], worktreeFrom: "dev" };
  assert.deepStrictEqual(await pools.place(route, "e1"), {
    projectId: "p-a",
    environmentId: "env-a",
    worktreeFrom: "dev",
  });
  clock = 1000;
  assert.strictEqual((await pools.place(route, "e2")).environmentId, "env-b");
  assert.strictEqual((await pools.place(route, "e1")).environmentId, "env-a", "the same event again");
  // The machine an event was placed on stops answering: the retry moves.
  answering["env-a"] = undefined;
  assert.strictEqual((await pools.place(route, "e1")).environmentId, "env-b");
  assert.match(lines.at(-1)!, /moved from env-a/);
  // Nothing answers: the saved choice stands, and the launch's own retries apply.
  answering["env-b"] = undefined;
  assert.strictEqual((await pools.place(route, "e1")).environmentId, "env-b");
  assert.strictEqual((await pools.place(route, "e9")).environmentId, "env-a");
  assert.match(lines.at(-1)!, /no machine in its pool answered/);
  // Old starts no longer count: with both idle again the list's first machine is first again.
  answering["env-a"] = {};
  answering["env-b"] = {};
  clock = 500_000;
  assert.strictEqual((await pools.place(route, "e3")).environmentId, "env-a");
  // A route without a pool, or with one machine, reads nothing.
  const plain = { projectId: "p", environmentId: "env-z" };
  assert.strictEqual(await pools.place(plain, "e4"), plain);
  assert.strictEqual((await pools.place({ ...route, pool: [B] }, "e5")).projectId, "p-b");
});
