// The installer must outlive the service it updates. Recovery only starts units;
// it never repeats an update, restarts resumed work, or rolls back live data.
export function assertIndependentInstaller(cgroup) {
  if (cgroup.split("\n").some((line) => line.split("/").includes("t3code.service"))) {
    throw Error("Linux activation must run in the detached release unit, outside t3code.service");
  }
}

export function activationUnitArgs({ node, script, version, home, state }) {
  return [
    "--user",
    "--unit=t3-fork-activation",
    "--collect",
    "--wait",
    "--property=Type=exec",
    "--property=UMask=0077",
    `--setenv=T3CODE_HOME=${home}`,
    `--setenv=T3_FORK_RELEASE_STATE=${state}`,
    node,
    script,
    "install-detached",
    version,
  ];
}

export function assertPreservedQueue(before, after) {
  const current = new Map(after.map((row) => [row.run_id, row]));
  for (const [index, row] of before.entries()) {
    const next = current.get(row.run_id);
    if (
      !next ||
      next.thread_id !== row.thread_id ||
      next.status !== row.status ||
      next.payload_json !== row.payload_json ||
      after[index]?.run_id !== row.run_id
    ) {
      throw Error(
        `Pre-handoff queued request changed: ${row.run_id}; reconcile without releasing work`,
      );
    }
  }
  return { expected: before.length, preserved: before.length, payloadsUnchanged: true };
}

export async function waitReady(
  check,
  { attempts = 40, pause = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await check();
    } catch (error) {
      failure = error;
      if (attempt + 1 < attempts) await pause(1000);
    }
  }
  throw failure;
}

export async function runLinuxActivation({
  update,
  start,
  serverReady,
  verify,
  checkpoint,
  pause,
  attempts = 40,
}) {
  let updaterError;
  await checkpoint({ phase: "updating" });
  try {
    await update();
  } catch (error) {
    updaterError = error.message;
    await checkpoint({ phase: "updater-failed", updaterError });
  }
  let failure;
  for (let pass = 1; pass <= 2; pass++) {
    try {
      await checkpoint({
        phase: pass === 1 ? "starting-server" : "recovering",
        recoveryAttempts: pass,
        updaterError,
      });
      // start is idempotent. A failure after reconciliation must not cut active turns again.
      await start("t3code.service");
      await waitReady(serverReady, { attempts, pause });
      await checkpoint({ phase: "starting-proxy", recoveryAttempts: pass });
      // systemd starts the existing required token-refresh oneshot before the proxy.
      // Never mint a credential here or edit service/security configuration.
      await start("t3code-browser-proxy.service");
      await start("t3-work-web.service");
      const health = await waitReady(verify, { attempts, pause });
      const result = {
        ...health,
        phase: "origin-verified",
        updaterError,
        recovered: Boolean(updaterError) || pass > 1,
        recoveryAttempts: pass,
      };
      await checkpoint(result);
      return result;
    } catch (error) {
      failure = error;
      await checkpoint({
        phase: pass === 2 ? "failed" : "recovery-required",
        recoveryAttempts: pass,
        updaterError,
        reason: error.message,
      });
    }
  }
  throw failure;
}
