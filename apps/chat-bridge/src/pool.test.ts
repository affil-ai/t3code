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

it("places on what the machines report, counting running threads, and forgets starts after two minutes", async () => {
  const answering: Record<string, MachineLoad | undefined> = { "env-a": {}, "env-b": {} };
  const running: Record<string, number> = {};
  let clock = 0;
  const lines: Array<string> = [];
  const pools = new MachinePools({
    t3: {
      upload: async () => {},
      call: async <T>(tool: string, args: Record<string, unknown>) => {
        const environmentId = String(args.environmentId);
        const machine = answering[environmentId];
        if (machine === undefined) throw new Error("no answer");
        if (tool === "t3_thread_list") {
          assert.deepInclude(args, { allProjects: true, includeSubagents: true, limit: 1 });
          return { total: running[environmentId] ?? 0, threads: [] } as T;
        }
        assert.strictEqual(tool, "t3_environment_read");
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
  assert.strictEqual((await pools.place(route, "e2")).environmentId, "env-b", "they take turns");
  // Chats that arrive together don't all land on the machine that looked idle to each.
  clock = 500_000;
  const together = await Promise.all([pools.place(route, "e3"), pools.place(route, "e4")]);
  assert.sameMembers(
    together.map((each) => each.environmentId),
    ["env-a", "env-b"],
  );
  // Running threads count even when the CPU is quiet.
  clock = 1_000_000;
  running["env-a"] = 3;
  assert.strictEqual((await pools.place(route, "e5")).environmentId, "env-b");
  assert.match(lines.at(-1)!, /env-a cpu 0%, 3 running/);
  running["env-a"] = 0;
  // A machine that does not answer is skipped; with none answering the first is tried.
  clock = 1_500_000;
  answering["env-a"] = undefined;
  assert.strictEqual((await pools.place(route, "e6")).environmentId, "env-b");
  answering["env-b"] = undefined;
  assert.strictEqual((await pools.place(route, "e7")).environmentId, "env-a");
  assert.match(lines.at(-1)!, /no machine in its pool answered/);
  // A route without a pool, or with one machine, reads nothing.
  const plain = { projectId: "p", environmentId: "env-z" };
  assert.strictEqual(await pools.place(plain, "e8"), plain);
  assert.strictEqual((await pools.place({ ...route, pool: [B] }, "e9")).projectId, "p-b");
});
