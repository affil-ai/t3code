import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  runLinuxActivation,
  assertIndependentInstaller,
  activationUnitArgs,
  assertPreservedQueue,
} from "./linux.mjs";

test("the verifier refuses the server's control group and dispatches an independent unit", () => {
  assert.throws(() => assertIndependentInstaller("0::/app.slice/t3code.service"), /detached/);
  assertIndependentInstaller("0::/app.slice/t3-fork-release.service");
  const args = activationUnitArgs({
    node: "/usr/bin/node",
    script: "/repo/activate.mjs",
    version: "0.1.0-stable.fork.70",
    home: "/fixture/home",
    state: "/fixture/state",
  });
  assert.ok(args.includes("--unit=t3-fork-activation"));
  assert.ok(args.includes("--wait"));
  assert.ok(args.includes("--property=UMask=0077"));
  assert.ok(args.includes("install-detached"));
});

test("queue reconciliation fails on unholds, removal, ownership or position changes without changing rows", () => {
  const before = [
    {
      run_id: "held",
      thread_id: "owner",
      status: "queued",
      payload_json: '{"status":"queued","queueHeld":true,"queuePosition":3}',
    },
  ];
  const original = JSON.stringify(before);
  assert.equal(assertPreservedQueue(before, structuredClone(before)).preserved, 1);
  for (const change of [
    [],
    [{ ...before[0], thread_id: "other" }],
    [{ ...before[0], payload_json: '{"status":"queued","queueHeld":false,"queuePosition":3}' }],
    [{ ...before[0], payload_json: '{"status":"queued","queueHeld":true,"queuePosition":4}' }],
  ])
    assert.throws(() => assertPreservedQueue(before, change), /changed/);
  assert.equal(JSON.stringify(before), original);
});
test("a stopped dependent proxy is started only after bounded server readiness", async () => {
  const events = [];
  let probes = 0;
  const result = await runLinuxActivation({
    update: async () => events.push("update"),
    start: async (unit) => events.push(unit),
    serverReady: async () => {
      events.push("probe");
      if (++probes < 3) throw Error("starting");
    },
    verify: async () => ({ version: "target", api: "healthy" }),
    checkpoint: async (value) => events.push(value.phase),
    pause: async () => {},
  });
  assert.equal(result.phase, "origin-verified");
  assert.deepEqual(events.slice(0, 7), [
    "updating",
    "update",
    "starting-server",
    "t3code.service",
    "probe",
    "probe",
    "probe",
  ]);
  assert.ok(events.indexOf("t3code-browser-proxy.service") > events.lastIndexOf("probe"));
  assert.ok(events.includes("t3-work-web.service"));
});

test("an updater that stops the service then fails recovers without rerunning the update", async () => {
  let updates = 0;
  const started = [];
  const result = await runLinuxActivation({
    update: async () => {
      updates++;
      throw Error("updater exited");
    },
    start: async (unit) => started.push(unit),
    serverReady: async () => {},
    verify: async () => ({ version: "target" }),
    checkpoint: async () => {},
    pause: async () => {},
  });
  assert.equal(updates, 1);
  assert.equal(result.updaterError, "updater exited");
  assert.equal(result.recovered, true);
  assert.deepEqual(started, [
    "t3code.service",
    "t3code-browser-proxy.service",
    "t3-work-web.service",
  ]);
});

test("permanent startup failure is bounded, preserves a durable failure, and never starts proxy early", async () => {
  const root = await mkdtemp(join(tmpdir(), "fork-recovery-"));
  try {
    const { atomicJson } = await import("./release.mjs");
    const receipt = join(root, "activation.json");
    const started = [];
    let probes = 0;
    await assert.rejects(
      runLinuxActivation({
        update: async () => {},
        start: async (unit) => started.push(unit),
        serverReady: async () => {
          probes++;
          throw Error("wrong version");
        },
        verify: async () => assert.fail("must not verify a stopped server"),
        checkpoint: (value) => atomicJson(receipt, value),
        pause: async () => {},
        attempts: 3,
      }),
      /wrong version/,
    );
    assert.equal(probes, 6, "two bounded passes, not an infinite retry");
    assert.deepEqual(started, ["t3code.service", "t3code.service"]);
    const failure = JSON.parse(await readFile(receipt, "utf8"));
    assert.equal(failure.phase, "failed");
    assert.equal(failure.recoveryAttempts, 2);
    assert.equal(failure.reason, "wrong version");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a transient proxy failure retries starts, never restarts or repeats an update", async () => {
  let verifies = 0;
  let updates = 0;
  const states = [];
  const result = await runLinuxActivation({
    update: async () => {
      updates++;
    },
    start: async () => {},
    serverReady: async () => {},
    verify: async () => {
      if (++verifies === 1) throw Error("proxy unavailable");
      return { publicBrowser: { status: "inconclusive", reason: "Access login required" } };
    },
    checkpoint: async (value) => states.push(value.phase),
    pause: async () => {},
    attempts: 1,
  });
  assert.equal(updates, 1);
  assert.equal(verifies, 2);
  assert.equal(result.recovered, true);
  assert.equal(result.publicBrowser.status, "inconclusive");
  assert.ok(states.includes("recovering"));
});
