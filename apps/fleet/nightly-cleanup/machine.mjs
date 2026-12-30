// One host's cleanup pass, and the fleet report. Dry run unless --live is given. Every
// removal re-checks its gates first. External resources paired with a worktree go only with
// that worktree, through the private `resources` command in fleet.json (see README.md).
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { HOME, main as checker } from "./cleanup.mjs";
import { expand, loadSettings } from "./settings.mjs";

const SETTINGS = loadSettings();
const DAY = 24 * 60 * 60 * 1000;
// A cache under 50 MB is not worth a full re-check of its worktree.
const CACHE_MIN_BYTES = 50 * 2 ** 20;
const CACHE_BUDGET_MS = Number(process.env.NIGHTLY_CACHE_BUDGET_MINUTES || 20) * 60 * 1000;
// Version of the branch and HEAD evidence a private fleet-wide pass may rely on.
const EVIDENCE_VERSION = 1;

// The private command answers `state` with every resource a worktree on this host
// names, and `delete APP NAME REFERENCE` with {result}. It must check again itself.
function resourceCommand(...args) {
  if (!SETTINGS.resources) return "[]";
  const env = { ...process.env };
  // A worktree's own credentials must never replace the command's login.
  for (const name of SETTINGS.unsetEnv) delete env[name];
  const [command, ...rest] = SETTINGS.resources.command.map(expand);
  return NodeChildProcess.execFileSync(command, [...rest, ...args], {
    encoding: "utf8",
    env,
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
    cwd: NodeOS.tmpdir(),
  });
}
const brief = (row) => ({
  path: row.path,
  branch: row.branch || null,
  head: row.head || null,
  reasons: row.reasons,
  lastActivity: row.lastActivity || null,
  threads: row.threads || [],
  threadCount: row.threadCount || 0,
  boundThreadIds: row.boundThreadIds || [],
  ...(row.archiveEligible ? { archiveEligible: true } : {}),
  ...(row.lastCheckoutHead ? { lastCheckoutHead: row.lastCheckoutHead } : {}),
  ...(row.lastActivityWithoutGitCtime
    ? { lastActivityWithoutGitCtime: row.lastActivityWithoutGitCtime }
    : {}),
  ...(row.journal ? { journal: row.journal } : {}),
  ...(row.error ? { error: row.error } : {}),
  ...(row.retried ? { retried: row.retried } : {}),
});

// Includes the worktrees this pass removes: they count as touched within the last day. One
// whose HEAD could not be read makes the evidence incomplete. An orphan directory has no
// Git metadata and holds no branch, so it is not unknown.
export function protectedRefs(rows) {
  const branches = new Set();
  const heads = new Set();
  const unknown = [];
  for (const row of rows) {
    if (row.branch) branches.add(row.branch);
    if (row.head) heads.add(row.head);
    else if (!(row.reasons || []).includes("orphan-directory-without-git-metadata"))
      unknown.push(row.path);
  }
  return {
    version: EVIDENCE_VERSION,
    branches: [...branches].sort(),
    heads: [...heads].sort(),
    unknown,
  };
}

// Local cleanup has authority over this exact worktree's own resources only. An
// old or replaced state file must never select anything else. The reference must
// carry its app's configured prefix and the hash of this worktree's path.
export function pairedResource(entry, target, state, owned = SETTINGS.resources?.owned ?? {}) {
  const prefix = Object.hasOwn(owned, entry.app) ? owned[entry.app] : null;
  const suffix = NodeCrypto.createHash("sha256").update(target).digest("hex").slice(0, 10);
  return Boolean(
    prefix &&
    entry.workspacePath === target &&
    typeof entry.reference === "string" &&
    entry.reference.startsWith(prefix) &&
    entry.reference.endsWith("-" + suffix) &&
    /^[a-z0-9-]+$/.test(entry.name || "") &&
    state.filter((e) => e.app === entry.app && e.workspacePath === target).length === 1 &&
    state.some(
      (e) =>
        e.workspacePath === target &&
        e.app === entry.app &&
        e.name === entry.name &&
        e.reference === entry.reference &&
        !e.worktreeExists,
    ) &&
    !state.some(
      (e) =>
        e.workspacePath !== target &&
        e.app === entry.app &&
        (e.name === entry.name || e.reference === entry.reference),
    ),
  );
}

export function machinePass(
  { live },
  { check = checker, provider = resourceCommand, jobs = () => null, settings = SETTINGS } = {},
) {
  const started = new Date().toISOString();
  const report = check([]);
  const before = report.scanned;
  const state = JSON.parse(provider("state"));
  const removed = [];
  const candidates = report.results.filter((row) => row.eligible);
  for (const row of candidates) {
    const deployments = state.filter((entry) => entry.workspacePath === row.path && entry.name);
    const item = {
      path: row.path,
      boundThreadIds: row.boundThreadIds || [],
      branch: row.branch || null,
      head: row.head || null,
      basis: row.basis,
      lastActivity: row.lastActivity || null,
      deployments: deployments.map((d) => ({ app: d.app, name: d.name })),
    };
    if (!live) {
      removed.push({ ...item, outcome: "would-remove" });
      continue;
    }
    let outcome;
    try {
      const recheck = check(["--remove", "--path", row.path], row).results[0];
      if (recheck.removed && (row.head !== recheck.head || row.branch !== recheck.branch))
        item.changedSinceScan = true;
      if (recheck.pruneError) item.pruneError = recheck.pruneError;
      if (recheck.journalError || recheck.journal)
        item.journalError = recheck.journalError || "partial-removal";
      if (recheck.boundThreadIds) item.boundThreadIds = recheck.boundThreadIds;
      outcome = recheck.removed ? "removed" : `kept-on-recheck: ${recheck.reasons.join(", ")}`;
    } catch {
      outcome = "kept-on-recheck: remove-failed";
    }
    item.deploymentResults = [];
    if (outcome === "removed") {
      for (const d of deployments) {
        let result;
        try {
          const current = JSON.parse(provider("state"));
          result =
            !item.changedSinceScan &&
            pairedResource(d, row.path, current, settings.resources?.owned) &&
            !NodeFS.lstatSync(row.path, { throwIfNoEntry: false })
              ? JSON.parse(provider("delete", d.app, d.name, d.reference)).result
              : "kept: ownership changed or unverified";
        } catch {
          result = "failed: resource check or removal";
        }
        item.deploymentResults.push({ app: d.app, name: d.name, result });
      }
    }
    removed.push({ ...item, outcome });
  }
  // Only worktrees the report above kept, so each one is counted once and its
  // branch and HEAD are already in the protected refs.
  const held = report.results.filter((row) => !row.eligible);
  const finished = jobs({ live, paths: new Set(held.map((row) => row.path)) });
  removed.push(...(finished?.removals || []));
  const taken = new Set((finished?.removals || []).map((row) => row.path));
  const kept = held.filter((row) => !taken.has(row.path)).map(brief);
  // The worktrees that stay keep their source and every uncommitted file, but a
  // worktree nothing has touched for a day gives back its build caches and
  // installed packages (cache mode's exact allowlist and checks). Its thread
  // installs again when it comes back.
  const caches = [];
  let cacheReport = { results: [] };
  try {
    cacheReport = check(["--cache-only"]);
  } catch (error) {
    caches.push({
      path: null,
      caches: [],
      bytes: 0,
      outcome: `cache-report-failed: ${String(error.message).slice(0, 120)}`,
    });
  }
  // Cache removal re-checks the whole worktree before each path, so a machine with many idle
  // worktrees can take hours. The step gets a fixed budget, largest first; what it does not
  // reach is listed and waits for the next night.
  const cacheDeadline = Date.now() + CACHE_BUDGET_MS;
  const reclaimable = cacheReport.results
    .filter((r) => r.eligible)
    .sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
  for (const row of reclaimable) {
    if (live && Date.now() > cacheDeadline) {
      caches.push({ path: row.path, caches: [], bytes: 0, outcome: "skipped: time budget" });
      continue;
    }
    const paths = row.caches
      .filter((c) => c.classification === "reclaimable" && (c.bytes || 0) >= CACHE_MIN_BYTES)
      .map((c) => c.path);
    if (!paths.length) continue;
    const item = { path: row.path, caches: paths, bytes: row.bytes };
    if (!live) {
      caches.push({ ...item, outcome: "would-reclaim" });
      continue;
    }
    try {
      const done = check([
        "--cache-only",
        "--remove",
        "--path",
        row.path,
        ...paths.flatMap((cache) => ["--cache-path", cache]),
      ]).results[0];
      const gone = done.removedCaches || [];
      caches.push({
        ...item,
        incomplete: (done.cacheRemovals || []).filter((r) => !r.removed),
        caches: gone.map((c) => c.path),
        bytes: gone.reduce((sum, c) => sum + (c.bytes || c.estimatedCandidateBytes || 0), 0),
        outcome:
          gone.length === paths.length
            ? "reclaimed"
            : `reclaimed ${gone.length} of ${paths.length}`,
      });
    } catch {
      caches.push({ ...item, bytes: 0, outcome: "kept: cache-removal-failed" });
    }
  }
  const finalState = live ? JSON.parse(provider("state")) : state;
  return {
    machine: NodeOS.hostname(),
    home: HOME,
    mode: live ? "live" : "dry-run",
    started,
    finished: new Date().toISOString(),
    worktreesBefore: before,
    worktreesAfter: before - removed.filter((r) => r.outcome === "removed").length,
    removals: removed,
    kept,
    ...(finished ? { [settings.jobs?.reportKey ?? "finishedJobs"]: finished.stats } : {}),
    caches,
    missingRemovals: report.missingRemovals || [],
    // Taken from the full report before any removal, so tonight's removals stay protected.
    protectedRefs: protectedRefs(report.results),
    diskFreeBytes: (() => {
      try {
        const f = NodeFS.statfsSync(HOME);
        return f.bavail * f.bsize;
      } catch {
        return null;
      }
    })(),
    diskTotalBytes: (() => {
      try {
        const f = NodeFS.statfsSync(HOME);
        return f.blocks * f.bsize;
      } catch {
        return null;
      }
    })(),
    // Which external resources a worktree on this machine still names, for a fleet-wide pass.
    [settings.resources?.reportKey ?? "resourceState"]: finalState.map((e) => ({
      app: e.app,
      name: e.name,
      reference: e.reference,
      workspacePath: e.workspacePath,
      worktreeExists: Boolean(e.workspacePath) && NodeFS.existsSync(e.workspacePath),
    })),
  };
}

function readMachineReports(dir) {
  return NodeFS.readdirSync(dir)
    .filter((f) => /^machine-.*\.json$/.test(f))
    .sort()
    .map((f) => {
      try {
        return { file: f, ...JSON.parse(NodeFS.readFileSync(NodePath.join(dir, f), "utf8")) };
      } catch {
        return { file: f, error: "unreadable report" };
      }
    });
}

const ago = (iso, now) => (iso ? `${Math.round((now - Date.parse(iso)) / DAY)}d` : "?");
function countBy(items, key) {
  const out = {};
  for (const item of items) for (const k of [].concat(key(item))) out[k] = (out[k] || 0) + 1;
  return out;
}
const table = (obj) =>
  Object.entries(obj)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(", ") || "none";

export function render(dir, { expectedMachines = [], settings = SETTINGS } = {}) {
  const now = Date.now();
  const machines = readMachineReports(dir);
  const needs = [];
  let actionFailures = 0;
  const lines = [`# Nightly cleanup ${NodePath.basename(dir)}`, ""];
  const mode = machines.find((m) => m.mode)?.mode || "unknown";
  lines.push(`Mode: **${mode}**. Generated ${new Date(now).toISOString()}.`, "");
  const gb = (bytes) => (bytes == null ? "?" : `${Math.round(bytes / 2 ** 30)} GB`);
  lines.push(
    "## Worktrees",
    "",
    "| Machine | Before | After | Removed | Kept | Caches reclaimed | Disk used |",
    "|---|---|---|---|---|---|---|",
  );
  for (const m of machines) {
    if (m.error) {
      lines.push(`| ${m.file} | report unreadable | | | |`);
      needs.push(`${m.file}: report unreadable`);
      continue;
    }
    const done = m.removals.filter(
      (r) => r.outcome === "removed" || r.outcome === "would-remove",
    ).length;
    const reclaimed = (m.caches || []).filter(
      (c) =>
        c.outcome === "would-reclaim" || (c.outcome.startsWith("reclaimed") && c.caches?.length),
    );
    const used =
      m.diskTotalBytes == null
        ? "?"
        : `${gb(m.diskTotalBytes - m.diskFreeBytes)} of ${gb(m.diskTotalBytes)}`;
    lines.push(
      `| ${m.machineLabel || m.machine} | ${m.worktreesBefore} | ${m.mode === "live" ? m.worktreesAfter : `${m.worktreesBefore - done} (if live)`} | ${done} | ${m.kept.length} | ${reclaimed.length} worktrees, ${gb(reclaimed.reduce((sum, c) => sum + (c.bytes || 0), 0))} | ${used} |`,
    );
    if (m.pressure?.alert)
      needs.push(
        `${m.machineLabel || m.machine}: disk ${m.pressure.diskPercent}%, inodes ${m.pressure.inodePercent}%, check disk and inode usage`,
      );
  }
  for (const m of expectedMachines.filter(
    (x) => !machines.some((r) => (r.machineLabel || r.machine) === x),
  )) {
    lines.push(`| ${m} | no report | | | | | |`);
    needs.push(`${m}: no report this night`);
  }
  for (const m of machines.filter((r) => !r.error)) {
    const label = m.machineLabel || m.machine;
    lines.push("", `### ${label}`, "");
    lines.push(`Removed by rule: ${table(countBy(m.removals, (r) => r.basis))}.`);
    lines.push(
      `Kept by reason (a worktree can have several): ${table(countBy(m.kept, (r) => r.reasons))}.`,
      "",
    );
    if (m.removals.length) {
      lines.push(m.mode === "live" ? "**Removed**" : "**Would remove**", "");
      for (const r of m.removals) {
        const deps = r.deployments.length
          ? `; resources ${r.deployments.map((d) => `${d.app} ${d.name}`).join(", ")}`
          : "";
        lines.push(
          `- \`${r.path}\` (${r.branch || "detached"}) ${r.basis}, last activity ${ago(r.lastActivity, now)} ago${deps}: ${r.outcome}`,
        );
      }
      lines.push("");
    }
    const jobs = m[settings.jobs?.reportKey ?? "finishedJobs"];
    if (jobs?.error) needs.push(`${label}: finished jobs could not be checked`);
    else if (jobs)
      lines.push(
        `Finished jobs: ${jobs.candidates} found, ${jobs.eligible} eligible, ${jobs.removed} removed; kept: ${table(jobs.kept)}.`,
        "",
      );
    const dirty = m.kept
      .filter((r) => r.reasons.includes("dirty-including-untracked"))
      .sort((a, b) => (a.lastActivity || "").localeCompare(b.lastActivity || ""));
    if (dirty.length) {
      lines.push(
        `**Uncommitted changes, never removed by the job** (oldest first; a person decides):`,
        "",
      );
      for (const r of dirty)
        lines.push(
          `- \`${r.path}\` (${r.branch || "detached"}), last activity ${ago(r.lastActivity, now)} ago, threads ${r.threads.join(", ") || "none"}${r.threadCount > 3 ? ` (+${r.threadCount - 3})` : ""}`,
        );
      lines.push("");
    }
    const orphans = m.kept.filter((r) =>
      r.reasons.includes("orphan-directory-without-git-metadata"),
    );
    for (const r of orphans)
      needs.push(`${label}: orphan directory without Git metadata \`${r.path}\``);
    const failed = m.kept.filter((r) => r.reasons.includes("check-failed-or-timed-out"));
    for (const r of failed)
      needs.push(`${label}: check failed twice for \`${r.path}\`${r.error ? ` (${r.error})` : ""}`);
    const incomplete = (m.caches || []).filter((c) => c.incomplete?.length);
    for (const c of incomplete)
      lines.push(
        `Cache recheck at \`${c.path}\`: ${c.outcome}, ${table(countBy(c.incomplete, (x) => x.reasons))}.`,
      );
    const archive = m.kept.filter((r) => r.archiveEligible);
    if (archive.length) {
      lines.push("**Unpublished heads eligible for manual archive review**", "");
      for (const r of archive)
        lines.push(`- \`${r.path}\` at ${r.head}, threads ${r.boundThreadIds.join(", ")}`);
    }
    const partial = [
      ...m.kept.filter((r) => r.reasons.includes("partial-removal")),
      ...(m.missingRemovals || []),
    ];
    for (const r of partial)
      needs.push(`${label}: reconcile interrupted removal at \`${r.path || r.journal}\``);
    const cacheErrors = (m.caches || []).filter(
      (c) => /failed/.test(c.outcome) || c.incomplete?.some((x) => x.partial),
    );
    for (const c of cacheErrors) needs.push(`${label}: ${c.outcome}`);
    const paired = m.removals.flatMap((r) => r.deploymentResults || []);
    if (paired.length)
      lines.push("Paired resource outcomes: " + table(countBy(paired, (d) => d.result)), "");
    const stuck = m.removals.filter(
      (r) =>
        r.pruneError ||
        r.journalError ||
        /remove-failed|preflight-failed|partial-removal/.test(r.outcome) ||
        (r.deploymentResults || []).some((d) => d.result !== "deleted" && d.result !== "absent"),
    );
    actionFailures += failed.length + partial.length + cacheErrors.length + stuck.length;
    for (const r of stuck)
      needs.push(
        `${label}: \`${r.path}\` ${r.outcome}${r.pruneError ? ", prune failed" : ""}${r.journalError ? ", inspect journal" : ""}${r.deploymentResults?.length ? ", paired resources: " + r.deploymentResults.map((d) => d.result).join(", ") : ""}`,
      );
    lines.push("<details><summary>Every kept worktree</summary>", "");
    for (const r of m.kept)
      lines.push(
        `- \`${r.path}\` (${r.branch || "detached"}): ${r.reasons.join(", ")}; last activity ${ago(r.lastActivity, now)} ago`,
      );
    lines.push("", "</details>");
  }
  if (settings.globalFile) {
    lines.push("", "## Fleet-wide inventory", "");
    const file = NodePath.join(dir, settings.globalFile);
    if (!NodeFS.existsSync(file)) {
      lines.push("The fleet-wide pass did not run.");
      needs.push("fleet-wide pass did not run");
    } else {
      // The private pass writes its own section. Only its text is used here.
      const result = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      const text = (value) =>
        (Array.isArray(value) ? value : []).filter((line) => typeof line === "string");
      lines.push(...text(result.lines));
      needs.push(...text(result.needs));
    }
  }
  lines.splice(
    4,
    0,
    "## Needs a person",
    "",
    ...(needs.length ? needs.map((n) => `- ${n}`) : ["Nothing."]),
    "",
  );
  NodeFS.writeFileSync(NodePath.join(dir, "report.md"), lines.join("\n") + "\n");
  return {
    notify: needs.length > 0,
    actionFailures,
    report: NodePath.join(dir, "report.md"),
    needs,
  };
}

function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const [action, ...args] = process.argv.slice(2);
  try {
    if (action === "machine") {
      // Load the private extension before anything is removed. A broken one stops the pass.
      const jobs = SETTINGS.jobs
        ? (await import(NodeURL.pathToFileURL(expand(SETTINGS.jobs.module)).href)).finishedJobs
        : undefined;
      if (SETTINGS.jobs && typeof jobs !== "function")
        throw new Error("jobs module has no finishedJobs");
      const result = machinePass({ live: args.includes("--live") }, { jobs });
      if (option(args, "--label")) result.machineLabel = option(args, "--label");
      console.log(JSON.stringify(result));
    } else if (action === "render") {
      const expectedMachines = (option(args, "--expect") || "").split(",").filter(Boolean);
      console.log(JSON.stringify(render(option(args, "--reports"), { expectedMachines })));
    } else {
      console.error(
        "Use: machine.mjs machine [--live] [--label NAME] | render --reports DIR [--expect a,b]",
      );
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`cleanup ${action} failed: ${String(error.message).slice(0, 300)}`);
    process.exitCode = 1;
  }
}
