import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { machinePass, protectedRefs, render } from "./machine.mjs";
import { parseSettings } from "./settings.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const example = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "fleet.example.json"), "utf8"),
);
function temporary(t) {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "machine-")));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

NodeTest.test("protected refs cover every worktree with a HEAD and flag unknown ones", () => {
  const refs = protectedRefs([
    { path: "/a", branch: "feature/x", head: SHA, reasons: ["dirty-including-untracked"] },
    { path: "/b", branch: null, head: OTHER, reasons: [] },
    { path: "/c", reasons: ["orphan-directory-without-git-metadata"] },
    { path: "/d", reasons: ["check-failed-or-timed-out"] },
  ]);
  NodeAssert.deepEqual(refs.branches, ["feature/x"]);
  NodeAssert.deepEqual(refs.heads, [SHA, OTHER]);
  NodeAssert.deepEqual(refs.unknown, ["/d"]);
});

const owned = { app: "dev/worktree/" };
const settings = parseSettings({
  resources: { command: ["false"], owned, reportKey: "deploymentState" },
  global: { command: ["false"], file: "inventory.json" },
});

NodeTest.test(
  "a pass only removes the exact resource still paired with a removed checkout",
  (t) => {
    const dir = temporary(t);
    const path = NodePath.join(dir, "old");
    const hash = NodeCrypto.createHash("sha256").update(path).digest("hex").slice(0, 10);
    const state = {
      workspacePath: path,
      app: "app",
      name: "old-test-1",
      reference: "dev/worktree/branch-" + hash,
    };
    const row = { path, head: SHA, branch: "branch", eligible: true, boundThreadIds: ["thread"] };
    for (const override of [
      null,
      { reference: "preview/branch" },
      { reference: "dev/worktree/other-0000000000" },
      { worktreeExists: true },
      { name: "other-1" },
      { app: "constructor" },
      { always: true, reference: "preview/branch-" + hash },
      { always: true, app: "constructor" },
    ]) {
      const { always, ...change } = override ?? {};
      let calls = 0;
      const deletes = [];
      const report = machinePass(
        { live: true },
        {
          settings,
          check(args) {
            if (args[0] === "--cache-only") return { results: [] };
            return {
              scanned: 1,
              results: [{ ...row, removed: args.includes("--remove"), pruneError: "failed" }],
            };
          },
          provider(action, ...args) {
            if (action === "state")
              return JSON.stringify([calls++ || always ? { ...state, ...change } : state]);
            deletes.push(args);
            return JSON.stringify({ result: "deleted" });
          },
        },
      );
      NodeAssert.equal(report.worktreesAfter, 0);
      NodeAssert.deepEqual(deletes, override ? [] : [[state.app, state.name, state.reference]]);
      NodeAssert.ok(Array.isArray(report.deploymentState));
      NodeFS.writeFileSync(
        NodePath.join(dir, "machine-test.json"),
        JSON.stringify({ ...report, machineLabel: "test", pressure: { alert: false } }),
      );
      const summary = render(dir, { settings });
      NodeAssert.equal(summary.actionFailures, 1);
      NodeAssert.ok(summary.needs.some((need) => need.includes("prune failed")));
      NodeAssert.ok(summary.needs.includes("fleet-wide pass did not run"));
    }
  },
);

NodeTest.test(
  "a dry pass changes nothing and counts what a finished-job extension takes once",
  () => {
    const rows = [
      { path: "/a", head: SHA, branch: "a", eligible: true, reasons: [] },
      { path: "/b", head: SHA, branch: "b", eligible: false, reasons: ["recent"] },
      { path: "/c", head: SHA, branch: "c", eligible: false, reasons: ["recent"] },
    ];
    const offered = [];
    const report = machinePass(
      { live: false },
      {
        settings: parseSettings({ jobs: { module: "x.mjs", reportKey: "savedJobs" } }),
        check: (args) => {
          NodeAssert.ok(!args.includes("--remove"));
          return args.includes("--cache-only") ? { results: [] } : { scanned: 3, results: rows };
        },
        provider: (action) => {
          NodeAssert.equal(action, "state");
          return "[]";
        },
        jobs: ({ live, paths }) => {
          offered.push(live, ...paths);
          return {
            stats: { candidates: 1, eligible: 1, removed: 0, kept: {} },
            removals: [{ path: "/b", outcome: "would-remove", deployments: [] }],
          };
        },
      },
    );
    NodeAssert.deepEqual(offered, [false, "/b", "/c"]);
    NodeAssert.deepEqual(
      report.removals.map((r) => r.path),
      ["/a", "/b"],
    );
    NodeAssert.deepEqual(
      report.kept.map((r) => r.path),
      ["/c"],
    );
    NodeAssert.equal(report.worktreesAfter, 3);
    NodeAssert.equal(report.savedJobs.eligible, 1);
  },
);

NodeTest.test("the fleet-wide section comes from the private pass", (t) => {
  const dir = temporary(t);
  NodeFS.writeFileSync(
    NodePath.join(dir, "inventory.json"),
    JSON.stringify({ lines: ["12 of 300", { not: "text" }], needs: ["one stale"] }),
  );
  const result = render(dir, { settings, expectedMachines: ["host-a"] });
  NodeAssert.deepEqual(result.needs, ["host-a: no report this night", "one stale"]);
  NodeAssert.match(
    NodeFS.readFileSync(result.report, "utf8"),
    /## Fleet-wide inventory\n\n12 of 300\n/,
  );
  NodeFS.unlinkSync(result.report);
  NodeAssert.deepEqual(render(dir, { settings: parseSettings({}) }).needs, []);
});

NodeTest.test("settings refuse mistakes instead of dropping a protection", () => {
  parseSettings(example);
  NodeAssert.deepEqual(parseSettings({}).stores, [".t3", ".t3-stock"]);
  for (const bad of [
    { cleanup: { outputMarker: ["x"] } },
    { cleanup: { outputMarkers: "x" } },
    { cleanup: { stores: [] } },
    { cleanup: { stores: ["../other"] } },
    { cleanup: { checkoutParents: ["/srv"] } },
    { cleanup: { checkoutParents: ["work/.."] } },
    { resources: { command: [], owned } },
    { resources: { command: ["x"], owned: { app: "" } } },
    { unsetEnv: ["not a name"] },
  ])
    NodeAssert.throws(() => parseSettings(bad), /invalid fleet setting/, JSON.stringify(bad));
});

NodeTest.test("a broken extension stops the pass before anything is read or removed", (t) => {
  const home = temporary(t);
  const file = NodePath.join(home, "fleet.json");
  for (const module of ["missing.mjs", "empty.mjs"]) {
    NodeFS.writeFileSync(NodePath.join(home, "empty.mjs"), "");
    NodeFS.writeFileSync(file, JSON.stringify({ jobs: { module: NodePath.join(home, module) } }));
    const run = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "machine.mjs"), "machine", "--live"],
      { env: { ...process.env, HOME: home, CLEANUP_HOME: home, CLEANUP_SETTINGS: file } },
    );
    NodeAssert.equal(run.status, 1, module);
    NodeAssert.equal(run.stdout.length, 0);
  }
});
