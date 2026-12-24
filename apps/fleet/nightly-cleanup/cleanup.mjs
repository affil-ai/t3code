import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  CACHE_IDLE_MS,
  allowedCachePath,
  cachePaths,
  inspectCache,
  removeCache,
} from "./cache-cleanup.mjs";
import { loadSettings } from "./settings.mjs";

// Every T3 store found must be readable before any worktree passes, because a
// thread on one server may use a worktree under another's root. A worktree pool's
// lease table is read when the database has one.
const SETTINGS = loadSettings();
export const HOME = canonicalHome(process.env.CLEANUP_HOME || NodeOS.homedir());
function canonicalHome(home) {
  try {
    return NodeFS.realpathSync(home);
  } catch {
    return home;
  }
}
export function hostStores(home = HOME) {
  return SETTINGS.stores
    .map((dir) => ({
      name: dir.slice(1),
      root: NodePath.join(home, dir, "worktrees"),
      database: NodePath.join(home, dir, "userdata", "statev2.sqlite"),
      leaseTable: "if-present",
    }))
    .filter((store) => NodeFS.existsSync(store.database));
}
export const STORES = hostStores();
const ROOTS = STORES.map((store) => store.root);
// Primary checkouts whose linked worktrees live outside a T3 root: every Git
// repository directly under a configured parent (by default ~ and ~/work).
export function primaryCheckouts(home = HOME) {
  const parents = SETTINGS.checkoutParents.map((parent) => NodePath.join(home, parent));
  const found = [];
  for (const parent of parents) {
    let entries = [];
    try {
      entries = NodeFS.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = NodePath.join(parent, entry.name);
      if (
        entry.isDirectory() &&
        NodeFS.existsSync(NodePath.join(dir, ".git")) &&
        NodeFS.statSync(NodePath.join(dir, ".git")).isDirectory()
      )
        found.push(dir);
    }
  }
  return found.sort();
}
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_IDLE = 14 * DAY;
const UNPROVEN = "head-not-proven-on-live-remote-branch";
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const LAUNCH_TERMINAL = new Set(["completed", "failed", "cancelled"]);
// How long one check command may take. A cold or slow disk
// can need well over 20 s for one `git status`.
export const CHECK_MS = Number(process.env.CLEANUP_CHECK_SECONDS || 60) * 1000;
const options = {
  encoding: "utf8",
  timeout: CHECK_MS,
  maxBuffer: 32 * 1024 * 1024,
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    // Never start background gc or maintenance from a check: it rewrites every
    // linked worktree's reflog and runs inside the checked worktree.
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gc.auto",
    GIT_CONFIG_VALUE_0: "0",
    GIT_CONFIG_KEY_1: "maintenance.auto",
    GIT_CONFIG_VALUE_1: "false",
  },
};

function run(command, args, cwd) {
  return NodeChildProcess.execFileSync(command, args, { ...options, cwd }).trimEnd();
}
function git(cwd, ...args) {
  return run("git", args, cwd);
}
export function localFileReasons(target) {
  if (git(target, "status", "--porcelain", "--untracked-files=all")) {
    return ["dirty-including-untracked"];
  }
  if (/^[a-zS] /m.test(git(target, "ls-files", "-v"))) return ["hidden-index-entries"];
  // A done task's ignored files, including dotenv and .scratch, are disposable.
  return [];
}
export function inside(child, parent) {
  return child === parent || child.startsWith(parent + NodePath.sep);
}
function related(a, b) {
  return inside(a, b) || inside(b, a);
}
function canonical(value) {
  try {
    return NodeFS.realpathSync(value);
  } catch {
    return NodePath.resolve(value);
  }
}
function timestamp(value) {
  if (typeof value === "number") return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Projects whose worktrees hold conversations people return to after days.
function longIdleWorktree(target) {
  return ROOTS.some((root) =>
    SETTINGS.longIdleProjects.some((name) => inside(target, NodePath.join(root, name))),
  );
}

// Read only fields needed for safety. Never load transcript bodies or credentials.
function readT3({ database, leaseTable }, classify) {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  try {
    db.exec("BEGIN");
    const threads = db
      .prepare(`SELECT thread_id AS id, updated_at AS updated,
      json_extract(payload_json, '$.worktreePath') AS cwd,
      json_extract(payload_json, '$.branch') AS branch,
      json_extract(payload_json, '$.lineage.parentThreadId') AS parent,
      json_extract(payload_json, '$.forkedFrom.threadId') AS forkParent,
      json_extract(payload_json, '$.pinnedAt') AS pinned,
      json_extract(payload_json, '$.archivedAt') AS archived,
      json_extract(payload_json, '$.deletedAt') AS deleted,
      json_extract(payload_json, '$.settledAt') AS settledAt,
      json_extract(payload_json, '$.settledOverride') AS settledOverride
      FROM orchestration_v2_projection_threads`)
      .all();
    const runs = db
      .prepare(`SELECT thread_id AS id, status,
      json_extract(payload_json, '$.queueHeld') AS held,
      max(coalesce(json_extract(payload_json, '$.requestedAt'), ''),
        coalesce(json_extract(payload_json, '$.startedAt'), ''),
        coalesce(json_extract(payload_json, '$.completedAt'), '')) AS last
      FROM orchestration_v2_projection_runs`)
      .all();
    const hasLeases =
      leaseTable === "required" ||
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'treehouse_thread_lease'",
        )
        .get();
    const leases = hasLeases
      ? db.prepare("SELECT thread_id AS id, cwd, path FROM treehouse_thread_lease").all()
      : [];
    // A launch that has not finished may have created its worktree before its thread.
    const launches = db
      .prepare(`SELECT thread_id AS id, status, worktree_path AS cwd
      FROM orchestration_v2_thread_launch_workflows WHERE worktree_path IS NOT NULL`)
      .all();
    const automation = classify?.(db, threads);
    db.exec("COMMIT");
    return { threads, runs, leases, launches, automation };
  } finally {
    db.close();
  }
}

function readProcess(pid) {
  const status = NodeFS.readFileSync(`/proc/${pid}/status`, "utf8");
  const field = (name) => status.match(new RegExp(`^${name}:\\s+(.*)$`, "m"))?.[1];
  const optionalLink = (name) => {
    try {
      return NodeFS.readlinkSync(`/proc/${pid}/${name}`);
    } catch {
      return null;
    }
  };
  return {
    pid: Number(pid),
    name: field("Name"),
    uid: Number(field("Uid")?.split(/\s+/)[0]),
    parent: Number(field("PPid")),
    executable: optionalLink("exe"),
    cwd: optionalLink("cwd"),
    cgroup: NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8")
      .trim()
      .split("\n")
      .find((line) => line.startsWith("0::"))
      ?.slice(3),
  };
}

function unitInfo(id, user = false) {
  try {
    // ExecStart stays in memory. Retain only its executable path, never arguments.
    const output = run("systemctl", [
      ...(user ? ["--user"] : []),
      "show",
      id,
      "-p",
      "Id",
      "-p",
      "MainPID",
      "-p",
      "WorkingDirectory",
      "-p",
      "RootDirectory",
      "-p",
      "FragmentPath",
      "-p",
      "ExecStart",
    ]);
    const field = (name) => output.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];
    const executable = field("ExecStart")?.match(/path=([^ ;]+)/)?.[1];
    const rootOwned = (file) => {
      const stat = NodeFS.statSync(file);
      return stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022);
    };
    return {
      id: field("Id"),
      mainPid: Number(field("MainPID")),
      workingDirectory: field("WorkingDirectory")?.replace(/^[!-]/, "") || "/",
      rootDirectory: field("RootDirectory"),
      executable,
      trusted: Boolean(executable && rootOwned(executable) && rootOwned(field("FragmentPath"))),
    };
  } catch {
    return null;
  }
}

export function classifyUnreadableProcess(proc, evidence) {
  const { uid, user, manager, gcr, ssh, parent, grandparent, session, roots = ROOTS } = evidence;
  const record = {
    pid: proc.pid,
    name: proc.name,
    user,
    uid: proc.uid,
    unit: proc.cgroup?.split("/").at(-1) || null,
    classification: "unknown",
    reason: "identity-not-verified",
    possibleWorktreeRoots: roots,
  };
  const validUnit = (unit, id, executable) =>
    unit?.id === id &&
    unit.trusted &&
    unit.executable === executable &&
    !unit.rootDirectory &&
    NodePath.isAbsolute(unit.workingDirectory) &&
    !roots.some((root) => inside(canonical(unit.workingDirectory), root));
  const userBase = `/user.slice/user-${uid}.slice/user@${uid}.service`;
  if (proc.uid !== uid) return record;
  const managerVerified = validUnit(manager, `user@${uid}.service`, "/usr/lib/systemd/systemd");
  let reason;
  let service;
  if (managerVerified && proc.cgroup === `${userBase}/init.scope`) {
    if (proc.name === "systemd" && proc.pid === manager.mainPid && proc.parent === 1) {
      reason = "verified-systemd-user-manager";
    } else if (
      proc.name === "(sd-pam)" &&
      proc.parent === manager.mainPid &&
      parent?.pid === manager.mainPid &&
      parent.name === "systemd" &&
      parent.uid === uid &&
      parent.cgroup === proc.cgroup
    ) {
      reason = "verified-systemd-pam-helper";
    }
    service = manager.id;
  }
  if (
    !reason &&
    validUnit(gcr, "gcr-ssh-agent.service", "/usr/libexec/gcr-ssh-agent") &&
    proc.name === "ssh-agent" &&
    proc.cgroup === `${userBase}/app.slice/gcr-ssh-agent.service` &&
    proc.parent === gcr.mainPid &&
    parent?.pid === gcr.mainPid &&
    parent.uid === uid &&
    parent.executable === gcr.executable &&
    parent.cgroup === proc.cgroup &&
    parent.cwd &&
    canonical(parent.cwd) === canonical(gcr.workingDirectory) &&
    (!proc.executable || proc.executable === "/usr/bin/ssh-agent")
  ) {
    reason = "verified-gcr-ssh-agent-child";
    service = gcr.id;
  }
  const sshSession = "/usr/lib/openssh/sshd-session";
  // The root session leader is a child of the running sshd, or of PID 1 once an
  // ssh.service restart (KillMode=process) has left the session running.
  const sshdLeaderParent =
    Boolean(parent && grandparent) &&
    grandparent.pid === parent.parent &&
    grandparent.uid === 0 &&
    ((parent.parent === ssh?.mainPid &&
      grandparent.name === "sshd" &&
      grandparent.cgroup === "/system.slice/ssh.service") ||
      (parent.parent === 1 &&
        grandparent.name === "systemd" &&
        grandparent.cgroup === "/init.scope"));
  if (
    !reason &&
    validUnit(ssh, "ssh.service", "/usr/sbin/sshd") &&
    proc.name === "sshd-session" &&
    (!proc.executable || proc.executable === sshSession) &&
    new RegExp(`^/user.slice/user-${uid}\\.slice/session-\\d+\\.scope$`).test(proc.cgroup || "") &&
    session?.Service === "sshd" &&
    Number(session.User) === uid &&
    Number(session.Leader) === proc.parent &&
    parent?.pid === proc.parent &&
    parent.uid === 0 &&
    parent.name === "sshd-session" &&
    (!parent.executable || parent.executable === sshSession) &&
    parent.cgroup === proc.cgroup &&
    sshdLeaderParent
  ) {
    reason = "verified-ssh-session-transport";
    service = ssh.id;
  }
  if (reason)
    return {
      ...record,
      service,
      classification: "known-host-infrastructure",
      reason,
      possibleWorktreeRoots: [],
    };
  return record;
}

export function openFiles(pid) {
  const found = [];
  let fds = [];
  const mapped = new Set();
  try {
    mapped.add(NodeFS.readlinkSync(`/proc/${pid}/exe`));
    for (const line of NodeFS.readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
      const i = line.indexOf("/");
      if (i >= 0) mapped.add(line.slice(i).replaceAll("\\012", "\n"));
    }
    fds = NodeFS.readdirSync(`/proc/${pid}/fd`);
  } catch (error) {
    if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    return found;
  }
  for (const file of mapped)
    if (file.startsWith("/")) found.push(file.replace(/ \(deleted\)$/, ""));
  for (const fd of fds) {
    try {
      const target = NodeFS.readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.startsWith("/")) found.push(target.replace(/ \(deleted\)$/, ""));
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  return found;
}

// Only this user's processes are checked: worktrees belong to this user, and
// another user's processes (root, kernel threads) are not readable and cannot
// be working in them. Each process's working directory and open files count.
function processCwds(roots = ROOTS) {
  const paths = [];
  const unreadable = [];
  const uid = process.getuid();
  let evidence;
  const metadata = () => {
    if (!evidence)
      evidence = {
        uid,
        roots,
        user: run("getent", ["passwd", String(uid)]).split(":")[0],
        manager: unitInfo(`user@${uid}.service`),
        gcr: unitInfo("gcr-ssh-agent.service", true),
        ssh: unitInfo("ssh.service"),
      };
    return evidence;
  };
  for (const entry of NodeFS.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (NodeFS.statSync(`/proc/${entry}`).uid !== uid) continue;
      try {
        paths.push(canonical(NodeFS.readlinkSync(`/proc/${entry}/cwd`)));
        paths.push(...openFiles(entry));
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes(error.code)) continue;
        const proc = readProcess(entry);
        let parent, grandparent, session;
        try {
          parent = readProcess(proc.parent);
          grandparent = readProcess(parent.parent);
        } catch {}
        const sessionId = proc.cgroup?.match(/\/session-(\d+)\.scope$/)?.[1];
        if (sessionId) {
          try {
            session = Object.fromEntries(
              run("loginctl", [
                "show-session",
                sessionId,
                "-p",
                "Service",
                "-p",
                "User",
                "-p",
                "Leader",
              ])
                .split("\n")
                .map((line) => {
                  const index = line.indexOf("=");
                  return [line.slice(0, index), line.slice(index + 1)];
                }),
            );
          } catch {}
        }
        unreadable.push(
          classifyUnreadableProcess(proc, { ...metadata(), parent, grandparent, session }),
        );
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code))
        unreadable.push({
          pid: Number(entry),
          name: "unknown",
          user: String(uid),
          uid,
          classification: "unknown",
          reason: "metadata-unreadable",
          possibleWorktreeRoots: roots,
        });
    }
  }
  return { paths, unreadable };
}

export function processReasons(target, inventory) {
  const reasons = [];
  const blocked =
    !Array.isArray(inventory.unreadable) ||
    inventory.unreadable.some((proc) => {
      const roots = Array.isArray(proc.possibleWorktreeRoots) ? proc.possibleWorktreeRoots : ROOTS;
      if (proc.classification === "known-host-infrastructure" && roots.length === 0) return false;
      // Linked worktrees can live anywhere in HOME, outside both T3 roots.
      return true;
    });
  if (blocked) reasons.push("process-visibility-incomplete");
  if (inventory.paths.some((p) => inside(p, target))) reasons.push("process-working-directory");
  return reasons;
}

// Threads bound to a worktree, plus every thread forked or delegated from them.
function boundThreads(target, t3) {
  const bound = new Set(
    t3.threads.filter((t) => t.cwd && related(canonical(t.cwd), target)).map((t) => t.id),
  );
  const descendants = new Set(bound);
  let previous = -1;
  while (previous !== descendants.size) {
    previous = descendants.size;
    for (const t of t3.threads) {
      if (descendants.has(t.parent) || descendants.has(t.forkParent)) descendants.add(t.id);
    }
  }
  return descendants;
}

// Newest activity of a thread: its own update time or any of its runs.
function threadActivity(thread, t3) {
  return Math.max(
    timestamp(thread.updated),
    ...t3.runs.filter((r) => r.id === thread.id).map((r) => timestamp(r.last)),
  );
}

export function settled(thread) {
  return Boolean(thread.settledAt) || thread.settledOverride === "settled";
}

// Newest activity across every store's threads bound to the worktree (0 when none).
export function boundActivity(target, stores) {
  let newest = 0;
  for (const t3 of stores) {
    const ids = boundThreads(target, t3);
    for (const t of t3.threads) if (ids.has(t.id)) newest = Math.max(newest, threadActivity(t, t3));
  }
  return newest;
}

export function bindingReasons(target, t3, now, { cacheOnly = false } = {}) {
  // The seven-day idle rule applies only to the configured long-idle projects.
  const longIdle = longIdleWorktree(target);
  const ageGuard = cacheOnly || longIdle;
  const idle = cacheOnly ? CACHE_IDLE_MS : WEEK;
  const ageLabel = cacheOnly ? "24-hours" : "7-days";
  const descendants = boundThreads(target, t3);
  const reasons = [];
  // A thread someone may come back to: not archived, deleted or settled, and
  // active in the last day.
  if (
    t3.threads.some(
      (t) =>
        descendants.has(t.id) &&
        !t.archived &&
        !t.deleted &&
        !settled(t) &&
        now - threadActivity(t, t3) < DAY,
    )
  ) {
    reasons.push("unsettled-thread-active-within-24-hours");
  }
  if (t3.runs.some((r) => descendants.has(r.id) && (r.held || !TERMINAL.has(r.status)))) {
    reasons.push("active-or-queued-thread-or-descendant");
  }
  if (t3.threads.some((t) => descendants.has(t.id) && t.pinned)) reasons.push("pinned-thread");
  if (
    ageGuard &&
    t3.threads.some((t) => descendants.has(t.id) && now - timestamp(t.updated) < idle)
  ) {
    reasons.push(`thread-touched-within-${ageLabel}`);
  }
  if (ageGuard && t3.threads.some((t) => descendants.has(t.id) && !timestamp(t.updated))) {
    reasons.push("thread-activity-time-unknown");
  }
  if (t3.leases.some((l) => [l.cwd, l.path].some((p) => p && related(canonical(p), target)))) {
    reasons.push("pool-lease-owned");
  }
  if (
    (t3.launches || []).some(
      (l) => l.cwd && related(canonical(l.cwd), target) && !LAUNCH_TERMINAL.has(l.status),
    )
  ) {
    reasons.push("thread-launch-in-progress");
  }
  return reasons;
}

// Union the gates across every T3 store. Any unreadable store keeps the worktree.
export function storeReasons(target, stores, now, options) {
  if (!Array.isArray(stores) || !stores.length || stores.some((state) => !state)) {
    return ["t3-metadata-unavailable"];
  }
  return [...new Set(stores.flatMap((state) => bindingReasons(target, state, now, options)))];
}

function enumerate(root) {
  const result = [];
  function visit(directory, depth) {
    if (NodeFS.existsSync(NodePath.join(directory, ".git"))) {
      result.push({ path: directory });
      return;
    }
    // T3 lays worktrees out as ROOT/PROJECT/NAME. A directory at that depth
    // with no Git metadata is an orphan for a person to look at, not a tree to walk.
    if (depth === 2) {
      result.push({ path: directory, unknown: true, orphan: true });
      return;
    }
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(NodePath.join(directory, entry.name), depth + 1);
      else if (entry.isSymbolicLink())
        result.push({ path: NodePath.join(directory, entry.name), unknown: true });
    }
  }
  if (NodeFS.existsSync(root)) visit(root, 0);
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

// A hardlinked file (pnpm's content-addressed store links the same inode into
// every worktree's node_modules) gets a new ctime whenever any other worktree
// adds or drops a link, so only its mtime is activity in this worktree.
const sharedInode = (stat) => stat.isFile() && stat.nlink > 1;

function newestMetadata(directory, deadline, cutoff, ownActivity = new Map(), audit) {
  const activity = (name, stat) => {
    if (audit) audit.mtime = Math.max(audit.mtime, stat.mtimeMs);
    const own = ownActivity.get(name);
    return own &&
      own.dev === stat.dev &&
      own.ino === stat.ino &&
      own.mtimeMs === stat.mtimeMs &&
      own.ctimeMs === stat.ctimeMs
      ? 0
      : sharedInode(stat)
        ? stat.mtimeMs
        : Math.max(stat.mtimeMs, stat.ctimeMs);
  };
  let newest = 0;
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    if (Date.now() > deadline) throw new Error("metadata-scan-timeout");
    const name = NodePath.join(directory, entry.name);
    const stat = NodeFS.lstatSync(name);
    newest = Math.max(newest, activity(name, stat));
    if (newest >= cutoff) return newest;
    // Do not follow symlinks or read file contents, including dotenv files.
    if (entry.isDirectory())
      newest = Math.max(newest, newestMetadata(name, deadline, cutoff, ownActivity, audit));
    if (newest >= cutoff) return newest;
  }
  const stat = NodeFS.statSync(directory);
  return Math.max(newest, activity(directory, stat));
}

// `git gc --auto`, which any fetch can start, rewrites every linked worktree's
// reflog without adding an entry. So reflogs count by their newest entry's time and
// the admin directory's own timestamps are ignored. Everything else counts by mtime
// and ctime, and an unparseable reflog line counts as activity now.
export function gitAdminActivity(gitDir, deadline, cutoff, now = Date.now(), audit) {
  let newest = 0;
  const logs = NodePath.join(gitDir, "logs");
  for (const entry of NodeFS.readdirSync(gitDir, { withFileTypes: true })) {
    const name = NodePath.join(gitDir, entry.name);
    if (name === logs) continue;
    const stat = NodeFS.lstatSync(name);
    if (audit) audit.mtime = Math.max(audit.mtime, stat.mtimeMs);
    newest = Math.max(newest, stat.mtimeMs, sharedInode(stat) ? 0 : stat.ctimeMs);
    if (newest >= cutoff) return newest;
    if (entry.isDirectory())
      newest = Math.max(newest, newestMetadata(name, deadline, cutoff, undefined, audit));
    if (newest >= cutoff) return newest;
  }
  const logged = NodeFS.existsSync(logs) ? reflogActivity(logs, deadline, now, audit) : 0;
  if (audit) audit.mtime = Math.max(audit.mtime, logged);
  return Math.max(newest, logged);
}

function reflogActivity(directory, deadline, now, audit) {
  let newest = 0;
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    if (Date.now() > deadline) throw new Error("metadata-scan-timeout");
    const name = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, reflogActivity(name, deadline, now));
      continue;
    }
    if (!entry.isFile()) {
      if (audit) audit.unknown = true;
      return now;
    }
    for (const line of NodeFS.readFileSync(name, "utf8").split("\n")) {
      if (!line) continue;
      // "<old> <new> <name> <email> <epoch> <tz>\t<message>"
      const seconds = Number(line.split("\t")[0].match(/> (\d+) [+-]\d{4}$/)?.[1]);
      const valid = Number.isFinite(seconds) && seconds > 0;
      newest = Math.max(newest, valid ? seconds * 1000 : now);
      if (audit && entry.name === "HEAD") {
        const oid = line.split(" ")[1];
        if (!valid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) audit.unknown = true;
        audit.lastHead = oid;
        for (const id of line.split(" ", 2)) {
          if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) audit.unknown = true;
          else if (!/^0+$/.test(id)) (audit.commits ??= new Set()).add(id);
        }
        const move = line.match(/\tcheckout: moving from (\S+) to (\S+)$/);
        if (move && move[1] !== move[2]) audit.switchAt = Math.max(audit.switchAt, seconds * 1000);
      }
    }
  }
  return newest;
}

export function parseRemoteHeads(output) {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ref] = line.split(/\s+/);
      if (!/^[a-f0-9]{40,64}$/.test(sha) || !ref?.startsWith("refs/heads/")) {
        throw new Error("invalid-remote-head");
      }
      return { sha, branch: ref.slice("refs/heads/".length) };
    });
}
// Every commit must already be on origin before any rule lets a worktree go. An
// open PR keeps its worktree only for a week without activity: the branch and PR
// stay on GitHub, and T3 puts the worktree back when its thread gets a message.
export function removalBasis({ proven, openPr, closedPr, ownCommits, idleMs }) {
  if (!proven)
    return { reasons: [UNPROVEN, ...(openPr ? ["open-pr-for-branch-or-head"] : [])], basis: null };
  if (openPr) {
    if (idleMs >= WEEK) return { reasons: [], basis: "open-pr-pushed-idle-7-days" };
    return { reasons: ["open-pr-for-branch-or-head"], basis: null };
  }
  if (closedPr) return { reasons: [], basis: "pr-merged-or-closed" };
  if (!ownCommits) return { reasons: [], basis: "no-commits-of-its-own" };
  if (idleMs >= WEEK) return { reasons: [], basis: "no-pr-pushed-idle-7-days" };
  return { reasons: ["no-pr-active-within-7-days"], basis: null };
}
// An open PR protects a worktree only when its head is this worktree's branch
// or this worktree's HEAD commit. A PR merely based on the same commit does not.
export function hasOpenPrForWorktree(prs, head, branch) {
  return prs.some((pr) => pr.head?.sha === head || Boolean(branch && pr.head?.ref === branch));
}
// A reused name does not imply the current commit belonged to the closed PR.
export function hasClosedPrForWorktree(prs, head) {
  return prs.some((pr) => pr.state === "closed" && pr.head?.sha === head);
}
export function headOnRemoteTips(target, head, available) {
  return (
    available.length > 0 && !git(target, "rev-list", "--max-count=1", head, "--not", ...available)
  );
}
function isAncestor(target, ancestor, descendant) {
  try {
    git(target, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

function githubRepo(target) {
  const url = git(target, "remote", "get-url", "origin");
  const match = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
  return match ? { owner: match[1], name: match[2], full: `${match[1]}/${match[2]}` } : null;
}

// Git reports nothing for a new file in a checkout whose own .gitignore ignores
// everything, so saved output there looks like an empty worktree. Judge the
// stored bytes: replacement refs or an uncommitted edit must not change the answer.
export function ignoresEverything(target, commit) {
  const raw = (...args) =>
    NodeChildProcess.execFileSync(
      "git",
      ["--no-optional-locks", "--no-replace-objects", "-C", target, ...args],
      options,
    );
  const entry = raw("ls-tree", "--full-tree", "-z", commit, "--", ".gitignore").split("\0")[0];
  if (!entry) return false;
  const [, type, blob] = entry.match(/^\d+ (\w+) ([0-9a-f]+)\t/) || [];
  if (type !== "blob") return true;
  return raw("cat-file", "blob", blob)
    .split("\n")
    .some((line) => /^\/?(\*{1,2}\/)*\*{1,2}\s*$/.test(line));
}
// A folder made for saved output stays one after a commit, a push or a branch
// switch. A mark in its Git admin directory says so, else its first HEAD entry.
// Reflog expiry can drop that entry or make a later one look like it, so it counts
// only when it is as old as the worktree. Otherwise nobody can tell: keep it.
export function originReason(target, head) {
  const admin = git(target, "rev-parse", "--absolute-git-dir");
  if (
    SETTINGS.outputMarkers.some((name) => NodeFS.existsSync(NodePath.join(admin, name))) ||
    ignoresEverything(target, head)
  )
    return "job-folder-kept";
  const log = NodePath.join(admin, "logs/HEAD");
  const [, before, made, at] =
    (NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "").match(
      /^([0-9a-f]+) ([0-9a-f]+) [^\n]*> (\d+) [-+]\d{4}(?:\t|\n)/,
    ) || [];
  if (
    !/^0+$/.test(before || "") ||
    Math.abs(at * 1000 - NodeFS.statSync(NodePath.join(admin, "commondir")).mtimeMs) > 10_000
  )
    return "origin-unknown";
  return ignoresEverything(target, made) ? "job-folder-kept" : null;
}

function remoteEvidence(target, head, branch, cache, activity, automation) {
  // Only the private finished-job extension, which looks for any file and any
  // follow-up, may remove such a folder. This general pass always keeps it.
  const origin = automation ? null : originReason(target, head);
  if (origin) return { reasons: [origin], basis: null };
  const common = git(target, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const remotes = git(target, "remote").split("\n").filter(Boolean);
  if (!remotes.includes("origin")) throw new Error("origin-missing");
  let snapshot = cache.get(common);
  if (!snapshot) {
    const symref = git(target, "ls-remote", "--symref", "origin", "HEAD");
    const defaultBranch = symref.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1] || null;
    const heads = parseRemoteHeads(git(target, "ls-remote", "--heads", "origin"));
    const objects = NodeChildProcess.execFileSync(
      "git",
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      {
        ...options,
        stdio: ["pipe", "pipe", "pipe"],
        cwd: target,
        input: heads.map((r) => r.sha).join("\n") + "\n",
      },
    );
    const available = [
      ...new Set(
        objects
          .split("\n")
          .filter((line) => line.endsWith(" commit"))
          .map((line) => line.split(" ")[0]),
      ),
    ];
    snapshot = { heads, available, defaultBranch, repo: githubRepo(target) };
    cache.set(common, snapshot);
  }
  const { heads, available, repo } = snapshot;
  // The live default tip may not be fetched here yet; the last fetched
  // origin/<default> is an origin commit too.
  const defaultTips = [heads.find((r) => r.branch === snapshot.defaultBranch)?.sha];
  if (snapshot.defaultBranch) {
    try {
      defaultTips.push(
        git(
          target,
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/origin/${snapshot.defaultBranch}`,
        ),
      );
    } catch {}
  }
  const ownCommits = !defaultTips.some((tip) => tip && isAncestor(target, head, tip));
  // The extension alone knows which generated commits hold nothing of their own.
  const jobBase =
    Boolean(automation && repo) && ownCommits && Boolean(automation.disposableHead?.(target, head));
  if (
    automation &&
    !jobBase &&
    (!repo || ownCommits || !defaultTips[0] || !isAncestor(target, head, defaultTips[0]))
  ) {
    return { reasons: ["automation-head-not-on-live-default"], basis: null };
  }
  if (!repo) {
    // Without GitHub there is no PR evidence: only a HEAD already on the
    // default branch, with nothing of its own to lose, may go.
    const proven = headOnRemoteTips(target, head, available);
    if (!proven)
      return { reasons: [UNPROVEN, "pr-state-unknown-origin-not-on-github"], basis: null };
    if (ownCommits) return { reasons: ["pr-state-unknown-origin-not-on-github"], basis: null };
    return removalBasis({ proven, openPr: false, closedPr: false, ownCommits, idleMs: 0 });
  }
  // Containment against live remote tips in one Git traversal, not one
  // subprocess per branch. Missing local objects cannot establish reachability.
  const associated = () => {
    if (!snapshot.prsByHead) snapshot.prsByHead = new Map();
    if (!snapshot.prsByHead.has(head)) {
      let prs;
      try {
        prs = JSON.parse(
          run(
            "gh",
            [
              "api",
              "--paginate",
              "--slurp",
              `repos/${repo.full}/commits/${head}/pulls?per_page=100`,
            ],
            target,
          ),
        ).flat();
      } catch (error) {
        // GitHub answers 422 for a commit it has never seen: no PR can have it.
        if (!/No commit found/.test(String(error.stderr || ""))) throw error;
        prs = [];
      }
      snapshot.prsByHead.set(head, prs);
    }
    return snapshot.prsByHead.get(head);
  };
  // A squash-merged or closed PR keeps its exact head on GitHub (refs/pull/N/head)
  // even after the branch is deleted, so that head is preserved upstream.
  const proven =
    jobBase ||
    headOnRemoteTips(target, head, available) ||
    associated().some((pr) => pr.head?.sha === head && pr.state === "closed");
  snapshot.openPrs ??= run(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repo.full}/pulls?state=open&per_page=100`,
      "--jq",
      ".[] | {head: {sha: .head.sha, ref: .head.ref}}",
    ],
    target,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const openPr = hasOpenPrForWorktree(snapshot.openPrs, head, branch);
  if (automation)
    return {
      reasons: openPr ? ["open-pr-for-branch-or-head"] : [],
      basis: openPr ? null : "no-commits-of-its-own",
    };
  let closedPr = false;
  if (proven && !openPr) {
    closedPr = hasClosedPrForWorktree(associated(), head);
  }
  const idleMs = proven && (openPr || (!closedPr && ownCommits)) ? activity() : 0;
  return removalBasis({ proven, openPr, closedPr, ownCommits, idleMs });
}

// Which step of a check failed, for the report: the command (never its output,
// which can carry a remote URL) and whether it ran out of time.
export function failedStep(error) {
  const args = Array.isArray(error?.spawnargs) ? error.spawnargs : [];
  const first = String(error?.message || error).split("\n")[0];
  const command = (
    args.length
      ? (args[0] === error?.path ? args : [error?.path, ...args]).filter(Boolean)
      : first.startsWith("Command failed: ")
        ? first.slice(16).split(" ")
        : []
  )
    .slice(0, 4)
    .join(" ");
  if (!command) return first.slice(0, 120);
  const how =
    error.code === "ETIMEDOUT" || error.signal
      ? `timed out after ${options.timeout / 1000}s`
      : `exit ${error.status ?? error.code ?? "unknown"}`;
  return `${command}: ${how}`;
}

function underRoot(target, root) {
  return [].concat(root).some((r) => inside(target, r) && target !== r);
}

// A worktree listed by its repository's `git worktree list` may sit outside a
// T3 root; it is still checked when it is inside this user's home.
function inScope(entry, root) {
  return underRoot(entry.path, root) || (entry.listed && underRoot(entry.path, HOME));
}

// Group direct owners across stores before deciding whether this path was reused.
// Descendants count for activity and settlement, even when they work elsewhere.
function ownership(target, stores) {
  const owners = [],
    bound = [],
    branches = new Set();
  let unknownTime = false;
  for (const store of stores) {
    const ids = boundThreads(target, store);
    if (store.runs.some((r) => ids.has(r.id) && !timestamp(r.last))) unknownTime = true;
    for (const thread of store.threads) {
      if (!ids.has(thread.id)) continue;
      if (thread.cwd && related(canonical(thread.cwd), target)) {
        owners.push(thread.id);
        if (thread.branch) branches.add(thread.branch);
      }
      if (!timestamp(thread.updated)) unknownTime = true;
      bound.push(thread);
    }
  }
  return { owners, bound, branches, unknownTime };
}

function inactiveSince(thread, cutoff) {
  let ended = thread.archived || thread.deleted;
  if (
    !ended &&
    settled(thread) &&
    (!thread.settledOverride || thread.settledOverride === "settled")
  ) {
    ended = thread.settledAt || thread.updated;
  }
  return timestamp(ended) > 0 && timestamp(ended) <= cutoff;
}

function staleSharedBranch(target, branch, head, previous) {
  if (!branch || !previous || head === previous) return false;
  const ref = "branch refs/heads/" + branch;
  const copies = git(target, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((s) => s === ref);
  if (copies.length < 2 || git(target, "ls-files", "--others", "--exclude-standard", "-z"))
    return false;
  // Test the index and working tree independently. A staged edit and its inverse
  // can otherwise look like a clean checkout of the previous commit.
  return (
    !git(target, "diff", "--cached", "--no-ext-diff", "--raw", previous, "--") &&
    !git(target, "diff", "--no-ext-diff", "--raw", "--")
  );
}

function gitOperation(gitDir) {
  return [
    "rebase-apply",
    "rebase-merge",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "sequencer",
    "index.lock",
    "HEAD.lock",
  ].some((name) => NodeFS.existsSync(NodePath.join(gitDir, name)));
}

function checkout(target) {
  if (
    NodeFS.realpathSync(target) !== target ||
    git(target, "rev-parse", "--show-toplevel") !== target
  ) {
    throw new Error("not-worktree-root");
  }
  const gitDir = git(target, "rev-parse", "--absolute-git-dir");
  const common = git(target, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const head = git(target, "rev-parse", "--verify", "HEAD^{commit}");
  let branch;
  try {
    branch = git(target, "symbolic-ref", "--quiet", "--short", "HEAD");
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const id = (file) => {
    const stat = NodeFS.lstatSync(file, { bigint: true });
    return String(stat.dev) + ":" + stat.ino;
  };
  return {
    gitDir,
    common,
    branch,
    head,
    identity: [id(target), id(gitDir), id(NodePath.join(target, ".git"))],
  };
}

function scope(row) {
  return {
    path: row.path,
    head: row.head,
    branch: row.branch ?? null,
    identity: row.identity,
    boundThreadIds: row.boundThreadIds,
  };
}

// Only a single positively identified automation may skip the recent-chat hold.
// Recheck the exact owner, branch and ignored files even on the last pass.
function removalReasons(target, snapshot) {
  const reasons = storeReasons(target, snapshot.t3, snapshot.now);
  if (!snapshot.automation || reasons.includes("t3-metadata-unavailable")) return reasons;
  const { owners, bound } = ownership(target, snapshot.t3);
  const [thread] = bound;
  const job = snapshot.t3
    .find((store) => store.automation?.has(thread?.id))
    ?.automation.get(thread?.id);
  if (
    !job ||
    owners.length !== 1 ||
    bound.length !== 1 ||
    thread.cwd !== target ||
    job.path !== target ||
    job.branch !== thread.branch ||
    git(target, "branch", "--show-current") !== job.branch ||
    git(target, "ls-files", "--others", "--ignored", "--exclude-standard", "-z")
  ) {
    return [...reasons, "automation-not-disposable"];
  }
  return reasons.filter((reason) => reason !== "unsettled-thread-active-within-24-hours");
}

export function assess(
  entry,
  context,
  root = context.roots || ROOTS,
  { skipSize = false, previous } = {},
) {
  const target = entry.path;
  const reasons = [];
  const extra = {};
  let lastActivity = 0;
  let owners = [],
    boundThreadIds = [];
  try {
    const pending = pendingRemoval(target);
    if (pending) return pending;
    if (!inScope(entry, root) || entry.unknown) {
      return {
        path: target,
        eligible: false,
        reasons: [
          entry.orphan ? "orphan-directory-without-git-metadata" : "not-a-validated-worktree",
        ],
        bytes: 0,
      };
    }
    reasons.push(...removalReasons(target, context), ...processReasons(target, context.processes));
    const stores = context.t3.filter(Boolean);
    const binding = ownership(target, stores);
    owners = binding.owners;
    boundThreadIds = binding.bound.map((t) => t.id).sort();
    lastActivity = boundActivity(target, stores);
    const longIdle = longIdleWorktree(target);
    const stat = NodeFS.statSync(target);
    if (longIdle && context.now - Math.max(stat.mtimeMs, stat.ctimeMs) < WEEK)
      reasons.push("directory-touched-within-7-days");
    const { gitDir, common, head, branch, identity } = checkout(target);
    Object.assign(extra, { head, branch, identity });
    if (gitDir === common) reasons.push("primary-checkout");
    if (NodeFS.existsSync(NodePath.join(gitDir, "locked"))) reasons.push("locked");
    if (gitOperation(gitDir)) reasons.push("git-operation-in-progress");
    if (gitDir === common) return result();

    const audit = { mtime: 0, switchAt: 0 };
    const admin = gitAdminActivity(gitDir, Date.now() + CHECK_MS, Infinity, context.now, audit);
    const withoutCtime = Math.max(lastActivity, audit.mtime);
    lastActivity = Math.max(lastActivity, admin);
    if (lastActivity > withoutCtime + 1) {
      extra.lastActivityWithoutGitCtime = new Date(withoutCtime).toISOString();
    }
    if (branch) binding.branches.add(branch);
    const reused = owners.length > 1 || binding.branches.size > 1 || audit.switchAt > 0;
    const historyUnknown = audit.unknown || !audit.lastHead;
    if (binding.unknownTime) reasons.push("thread-activity-time-unknown");
    if (historyUnknown) reasons.push("branch-history-unknown");
    const protectedPath = reasons.length > 0;
    if (reused) {
      if (context.automation) reasons.push("automation-reused-path");
      extra.reusedPath = true;
      if (context.now - audit.switchAt < WEEK) reasons.push("branch-switched-within-7-days");
      if (binding.bound.some((t) => !inactiveSince(t, context.now - WEEK))) {
        reasons.push("reused-path-thread-not-settled-7-days");
      }
      if (context.now - lastActivity < WEEK) reasons.push("reused-path-active-within-7-days");
    }
    if (protectedPath) return result();
    const dirty = localFileReasons(target);
    reasons.push(...dirty);
    // A sibling can also advance a shared branch to an identical tree. A
    // clean status would then prove nothing about our previous commit.
    if (!dirty.length && audit.lastHead !== head) {
      reasons.push("checkout-head-mismatch");
      extra.lastCheckoutHead = audit.lastHead;
    }
    if (reasons.length) {
      if (dirty.length && staleSharedBranch(target, branch, head, audit.lastHead)) {
        reasons.push("stale-shared-branch");
        extra.lastCheckoutHead = audit.lastHead;
      }
      return result();
    }
    // Keep work reachable only through this worktree's HEAD log. The current
    // tip itself has separate publication and recovery checks below.
    const otherTips = [...(audit.commits || [])].filter((id) => id !== head);
    if (
      otherTips.length &&
      git(
        target,
        "rev-list",
        "--max-count=1",
        ...otherTips,
        "--not",
        head,
        "--branches",
        "--tags",
        "--remotes",
      )
    ) {
      reasons.push("reflog-only-commits");
      return result();
    }
    // The final local pass reuses only the remote answer for this exact checkout.
    // Never repeat network calls or a size estimate inside the removal window.
    if (
      previous &&
      ((!previous.eligible && !previous.archiveEligible) ||
        JSON.stringify(scope(previous)) !== JSON.stringify(scope(result())))
    ) {
      reasons.push("checkout-or-owners-changed");
      return result();
    }
    const idle = context.now - lastActivity;
    const evidence = previous
      ? { reasons: previous.archiveEligible ? [UNPROVEN] : [], basis: previous.basis }
      : remoteEvidence(target, head, branch, context.remoteCache, () => idle, context.automation);
    reasons.push(...evidence.reasons);
    if (
      previous &&
      (lastActivity > timestamp(previous.lastActivity) + 1 ||
        (evidence.basis?.endsWith("-idle-7-days") && idle < WEEK))
    )
      reasons.push("activity-on-recheck");
    if (reasons.includes(UNPROVEN)) {
      // A candidate is always kept in ordinary reports and --remove. Only an
      // affirmative remote lookup with no other blockers can enter recovery.
      extra.archiveEligible = false;
      const cutoff = context.now - ARCHIVE_IDLE;
      if (!owners.length) reasons.push("archive-owner-unknown");
      if (idle < ARCHIVE_IDLE || binding.bound.some((t) => !inactiveSince(t, cutoff))) {
        reasons.push("archive-requires-14-days-settled-and-idle");
      }
      if (reasons.length === 1) {
        if (newestMetadata(target, Date.now() + CHECK_MS, cutoff) >= cutoff)
          reasons.push("archive-files-recent");
        else extra.archiveEligible = true;
      }
    }
    if (longIdle && !reasons.length) {
      const cutoff = context.now - WEEK;
      if (admin >= cutoff || newestMetadata(target, Date.now() + CHECK_MS, cutoff) >= cutoff) {
        reasons.push("files-or-git-metadata-touched-within-7-days");
      }
    }
    if (!reasons.length && !skipSize) {
      try {
        extra.bytes = Number(run("du", ["-sx", "-B1", "--", target]).split(/\s+/)[0]);
      } catch {
        extra.sizeUnknown = true;
      }
    }
    return { ...result(), basis: reasons.length ? null : evidence.basis };
  } catch (error) {
    reasons.push("check-failed-or-timed-out");
    return { ...result(), error: failedStep(error) };
  }
  function result() {
    return {
      path: target,
      eligible: !reasons.length,
      reasons: [...new Set(reasons)],
      threads: owners.slice(0, 3),
      threadCount: owners.length,
      boundThreadIds,
      lastActivity: lastActivity ? new Date(lastActivity).toISOString() : null,
      bytes: 0,
      ...extra,
    };
  }
}

// `classify` and `disposableHead` come from a finished-job extension. Without one
// every worktree gets the general policy.
export function context(classify, { disposableHead } = {}) {
  const roots = STORES.map((store) => store.root);
  const t3 = STORES.map((store) => {
    try {
      return readT3(store, classify);
    } catch {
      return null;
    }
  });
  if (!t3.length) t3.push(null);
  return {
    now: Date.now(),
    t3,
    roots,
    processes: processCwds(roots),
    remoteCache: new Map(),
    automation: classify ? { disposableHead } : null,
  };
}

// Every worktree on this machine: directories under the T3 roots, plus each
// primary checkout's linked worktrees wherever they are in the home directory.
export function inventory(roots = ROOTS, repos = primaryCheckouts()) {
  const seen = new Map(roots.flatMap(enumerate).map((entry) => [entry.path, entry]));
  for (const repo of repos) {
    let listed = "";
    try {
      listed = git(repo, "worktree", "list", "--porcelain");
    } catch {
      continue;
    }
    for (const line of listed.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const worktree = canonical(line.slice("worktree ".length));
      if (worktree === canonical(repo) || !NodeFS.existsSync(worktree)) continue;
      if (!seen.has(worktree)) seen.set(worktree, { path: worktree, listed: true });
    }
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function cacheRuntimeReasons(target, context) {
  const reasons = storeReasons(target, context.t3, context.now, { cacheOnly: true });
  reasons.push(...processReasons(target, context.processes));
  return reasons;
}

export function assessCaches(entry, context, root = ROOTS, ownActivity = new Map()) {
  const target = entry.path;
  const reasons = [];
  const protectedResult = () => ({
    path: target,
    classification: "active-or-protected",
    eligible: false,
    reasons: [...new Set(reasons)],
    bytes: 0,
    sizeUnknown: true,
    caches: [],
  });
  if (!NodePath.isAbsolute(target) || !underRoot(target, root) || entry.unknown) {
    reasons.push("not-a-validated-worktree");
    return protectedResult();
  }
  try {
    if (NodeFS.realpathSync(target) !== target) throw new Error("noncanonical-path");
    reasons.push(...cacheRuntimeReasons(target, context));
    if (reasons.length) return protectedResult();
    if (git(target, "rev-parse", "--show-toplevel") !== target)
      throw new Error("not-worktree-root");
    const gitDir = git(target, "rev-parse", "--absolute-git-dir");
    const common = git(target, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (gitDir === common) reasons.push("primary-checkout");
    if (NodeFS.existsSync(NodePath.join(gitDir, "locked"))) reasons.push("locked");
    if (gitOperation(gitDir)) reasons.push("git-operation-in-progress");
    // A job may have saved work under any name, a cache's included.
    if (!reasons.length)
      reasons.push(...[originReason(target, git(target, "rev-parse", "HEAD"))].filter(Boolean));
    if (reasons.length) return protectedResult();
    const deadline = Date.now() + CHECK_MS;
    const cutoff = context.now - CACHE_IDLE_MS;
    if (
      Math.max(
        newestMetadata(target, deadline, cutoff, ownActivity),
        gitAdminActivity(gitDir, deadline, cutoff, context.now),
      ) >= cutoff
    ) {
      reasons.push("files-or-git-metadata-touched-within-24-hours");
      return protectedResult();
    }
    const caches = cachePaths(target).map((cache) => inspectCache(target, cache, git));
    const reclaimable = caches.filter((cache) => cache.classification === "reclaimable");
    return {
      path: target,
      classification: reclaimable.length ? "reclaimable" : "retained-data",
      eligible: reclaimable.length > 0,
      reasons: caches.length
        ? [...new Set(caches.flatMap((cache) => cache.reasons))]
        : ["no-allowlisted-caches"],
      bytes: reclaimable.reduce((total, cache) => total + cache.bytes, 0),
      apparentBytes: reclaimable.reduce((total, cache) => total + cache.apparentBytes, 0),
      sharedHardlinkBytes: reclaimable.reduce(
        (total, cache) => total + cache.sharedHardlinkBytes,
        0,
      ),
      caches,
      worktreeRetained: true,
    };
  } catch {
    reasons.push("check-failed-or-timed-out");
    return protectedResult();
  }
}

export function removeCachesChecked(entry, selectedCaches, getContext, root = ROOTS) {
  if (
    !selectedCaches.length ||
    selectedCaches.some((cache) => !allowedCachePath(entry.path, cache))
  ) {
    throw new Error("Cache removal requires exact allowlisted cache paths");
  }
  const outcomes = [];
  const ownActivity = new Map();
  let fresh, initial;
  for (const target of new Set(selectedCaches)) {
    // Re-read runtime state, activity, Git state and the cache manifest for every
    // target, not just once for the owning worktree.
    fresh = assessCaches(entry, getContext(), root, ownActivity);
    initial ||= fresh;
    const cache = fresh.caches.find((row) => row.path === target);
    if (!fresh.eligible || cache?.classification !== "reclaimable") {
      outcomes.push({ path: target, removed: false, reasons: cache?.reasons || fresh.reasons });
      continue;
    }
    try {
      const result = removeCache(entry.path, target, git, () => {
        const reasons = cacheRuntimeReasons(entry.path, getContext());
        const gitDir = git(entry.path, "rev-parse", "--absolute-git-dir");
        if (NodeFS.existsSync(NodePath.join(gitDir, "locked"))) reasons.push("locked");
        if (gitOperation(gitDir)) reasons.push("git-operation-in-progress");
        return [...reasons, originReason(entry.path, git(entry.path, "rev-parse", "HEAD"))].filter(
          Boolean,
        );
      });
      outcomes.push(result);
      if (result.removed) {
        // Only this deletion's surviving parent directory gets an exception.
        // Any later timestamp/identity change loses the exception. Descendants
        // still receive the complete activity scan.
        const parent = NodePath.dirname(target);
        ownActivity.set(parent, NodeFS.lstatSync(parent));
      }
    } catch {
      outcomes.push({ path: target, removed: false, reasons: ["cache-check-failed-or-timed-out"] });
    }
  }
  return {
    ...initial,
    latestClassification: fresh.classification,
    latestReasons: fresh.reasons,
    removedCaches: outcomes.filter((row) => row.removed),
    cacheRemovals: outcomes,
    worktreeRetained: true,
  };
}

// Keep recovery material and attempt records outside all managed worktrees.
const STATE = NodePath.join(HOME, ".local/state/cleanup-worktrees");
const LONG_MS = 15 * 60 * 1000;
function stateDirectory(target) {
  if (related(target, STATE)) throw new Error("cleanup-state-overlaps-worktree");
  NodeFS.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(STATE);
  if (
    NodeFS.realpathSync(STATE) !== STATE ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077
  )
    throw new Error("unsafe-cleanup-state");
  return STATE;
}

const writeNew = (file, data) =>
  NodeFS.writeFileSync(file, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600, flush: true });
const journalPath = (target) =>
  NodePath.join(
    STATE,
    "pending-" + NodeCrypto.createHash("sha256").update(target).digest("hex") + ".json",
  );

function pendingRemoval(target) {
  const journal = journalPath(target);
  const stat = NodeFS.lstatSync(journal, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || NodeFS.realpathSync(journal) !== journal)
    throw new Error("invalid-removal-journal");
  // An interrupted command may have removed .git, or the entire directory.
  // Never infer success, retry, or mislabel the leftovers as ordinary edits.
  const lines = NodeFS.readFileSync(journal, "utf8").trim().split("\n");
  const attempt = JSON.parse(lines[0]);
  if (attempt.path !== target) throw new Error("invalid-removal-journal");
  const failure = lines[1] && JSON.parse(lines[1]);
  return {
    path: target,
    eligible: false,
    removed: false,
    bytes: 0,
    journal,
    reasons: [failure ? "remove-failed" : "removal-interrupted-or-in-progress", "partial-removal"],
    attempt,
    ...(failure ? { error: failure.error } : {}),
    boundThreadIds: attempt.boundThreadIds,
    pathPresent: Boolean(NodeFS.lstatSync(target, { throwIfNoEntry: false })),
  };
}

// Missing directories do not appear in Git or T3 inventory. Report outstanding
// attempts separately so they neither inflate worktree counts nor go unnoticed.
export function missingRemovals(entries) {
  const paths = new Set(entries.map((entry) => entry.path));
  const missing = [];
  if (!NodeFS.lstatSync(STATE, { throwIfNoEntry: false })) return missing;
  for (const name of NodeFS.readdirSync(STATE)) {
    if (!/^pending-[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = NodePath.join(STATE, name);
    try {
      if (NodeFS.realpathSync(file) !== file || !NodeFS.lstatSync(file).isFile())
        throw new Error("invalid-removal-journal");
      const attempt = JSON.parse(NodeFS.readFileSync(file, "utf8").split("\n")[0]);
      if (journalPath(attempt.path) !== file) throw new Error("journal-path-mismatch");
      if (!paths.has(attempt.path)) {
        const pending = pendingRemoval(attempt.path);
        if (pending) missing.push(pending);
      }
    } catch (error) {
      if (error.code !== "ENOENT")
        missing.push({ journal: file, reasons: ["invalid-removal-journal"] });
    }
  }
  return missing;
}

function bundleDigest(file) {
  const hash = NodeCrypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = NodeFS.openSync(file, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    let n;
    while ((n = NodeFS.readSync(fd, buffer, 0, buffer.length, null)))
      hash.update(buffer.subarray(0, n));
    return hash.digest("hex");
  } finally {
    NodeFS.closeSync(fd);
  }
}

function longGit(cwd, args) {
  return NodeChildProcess.execFileSync("git", args, {
    ...options,
    cwd,
    timeout: LONG_MS,
  }).trimEnd();
}

// Verify in an empty repository. Verifying only in the source checkout could
// accept a thin bundle whose prerequisites disappear along with the checkout.
function verifyBundle(dir, head) {
  const bundle = NodePath.join(dir, "HEAD.bundle");
  const verify = NodeFS.mkdtempSync(NodePath.join(dir, "verify-"));
  try {
    git(verify, "init", "--bare", "--object-format=" + (head.length === 64 ? "sha256" : "sha1"));
    git(verify, "bundle", "verify", bundle);
    if (git(verify, "bundle", "list-heads", bundle) !== head + " HEAD")
      throw new Error("bundle-head-mismatch");
    longGit(verify, [
      "-c",
      "fetch.fsckObjects=true",
      "fetch",
      "--no-tags",
      bundle,
      "HEAD:refs/heads/recovered",
    ]);
    if (git(verify, "rev-parse", "refs/heads/recovered^{commit}") !== head)
      throw new Error("recovery-mismatch");
    return bundleDigest(bundle);
  } finally {
    NodeFS.rmSync(verify, { recursive: true, force: true });
  }
}

function archive(row) {
  const dir = NodeFS.mkdtempSync(NodePath.join(stateDirectory(row.path), "archive-"));
  const bundle = NodePath.join(dir, "HEAD.bundle");
  const manifest = NodePath.join(dir, "manifest.json");
  try {
    longGit(row.path, ["bundle", "create", bundle, "HEAD"]);
    NodeFS.chmodSync(bundle, 0o600);
    const sha256 = verifyBundle(dir, row.head);
    writeNew(manifest, {
      version: 1,
      ...scope(row),
      createdAt: new Date().toISOString(),
      bundle,
      sha256,
      recover: ["git", "fetch", bundle, "HEAD:refs/heads/recovered-" + row.head],
    });
    return { manifest, bundle, sha256 };
  } catch (error) {
    // Only the private, incomplete archive from this attempt.
    NodeFS.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function checkManifest(row, manifest) {
  const dir = NodePath.dirname(manifest);
  const bundle = NodePath.join(dir, "HEAD.bundle");
  if (
    NodePath.dirname(dir) !== stateDirectory(row.path) ||
    !NodePath.basename(dir).startsWith("archive-") ||
    NodePath.basename(manifest) !== "manifest.json" ||
    [manifest, bundle].some(
      (file) => NodeFS.realpathSync(file) !== file || !NodeFS.lstatSync(file).isFile(),
    )
  )
    throw new Error("invalid-manifest-path");
  const saved = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
  if (
    saved.version !== 1 ||
    saved.bundle !== bundle ||
    JSON.stringify(scope(saved)) !== JSON.stringify(scope(row)) ||
    saved.sha256 !== bundleDigest(bundle) ||
    saved.sha256 !== verifyBundle(dir, row.head)
  ) {
    throw new Error("archive-mismatch");
  }
  return { manifest, bundle, sha256: saved.sha256 };
}

export function removeChecked(entry, check, execute) {
  const fresh = check(entry);
  if (!fresh.eligible) return { ...fresh, removed: false };
  // Keep Git's own last-moment dirty and lock checks, too.
  execute(entry.path, ["worktree", "remove", "--", entry.path]);
  return { ...fresh, removed: true };
}

function commandFailure(step, error) {
  // Classify stderr without putting paths, remote URLs or arbitrary output in reports.
  const diagnostic = String(error.stderr || "").match(
    /permission denied|directory not empty|device or resource busy|contains modified or untracked files|locked|not a working tree/i,
  );
  const code =
    error.code === "ETIMEDOUT"
      ? "timeout"
      : error.signal || error.status || error.code || "unknown";
  return step + ": " + code + (diagnostic ? " (" + diagnostic[0].toLowerCase() + ")" : "");
}

export function operate(entry, action, getContext = context, execute = longGit) {
  const target = entry.path;
  const check = (previous) => {
    const fresh = getContext();
    return assess(entry, fresh, fresh.roots, { skipSize: true, previous });
  };
  let row = check();
  const held = (reason) => ({
    ...row,
    eligible: false,
    removed: false,
    basis: null,
    reasons: [...new Set([...row.reasons, reason])],
  });
  if (action.expected && JSON.stringify(scope(row)) !== JSON.stringify(scope(action.expected))) {
    return held("checkout-or-owners-changed");
  }
  const recovery = action.mode === "archive" || action.mode === "retire";
  if (recovery && (!row.archiveEligible || !action.head || action.head !== row.head))
    return held("archive-scope-blocked");
  if (!recovery && !row.eligible) return { ...row, removed: false };
  let saved, verified;
  const archiveStamp = () =>
    [saved.bundle, saved.manifest]
      .map((file) => {
        const stat = NodeFS.lstatSync(file, { bigint: true });
        return [stat.dev, stat.ino, stat.ctimeNs].join(":");
      })
      .join("/");
  try {
    if (action.mode === "retire") {
      if (!action.ownersNotified || !action.manifest)
        return held("owner-notice-or-manifest-missing");
      saved = checkManifest(row, action.manifest);
      verified = archiveStamp();
      // Recovery can take minutes. Refresh remote/PR state before the final local pass.
      const refreshed = check();
      if (
        !refreshed.archiveEligible ||
        JSON.stringify(scope(row)) !== JSON.stringify(scope(refreshed))
      ) {
        row = refreshed;
        return held("archive-scope-changed");
      }
      row = refreshed;
    }
    row = check(row);
    if (recovery ? !row.archiveEligible : !row.eligible) return { ...row, removed: false };
    if (action.mode === "archive") return { ...row, removed: false, archive: archive(row) };
    if (action.mode !== "remove" && !saved) return held("invalid-operation");
  } catch (error) {
    return { ...held("archive-failed"), error: failedStep(error) };
  }

  const journal = journalPath(target);
  let common;
  try {
    stateDirectory(target);
    // Do the potentially slow status scan before the last runtime snapshot.
    if (localFileReasons(target).length) return held("dirty-including-untracked");
    const live = getContext();
    const blockers = [...removalReasons(target, live), ...processReasons(target, live.processes)];
    if (blockers.length)
      return { ...held("activity-on-recheck"), reasons: [...row.reasons, ...blockers] };
    const current = checkout(target);
    common = current.common;
    const binding = ownership(target, live.t3);
    const ids = binding.bound.map((t) => t.id).sort();
    const cutoff = live.now - (saved ? ARCHIVE_IDLE : WEEK);
    if (
      binding.unknownTime ||
      ((saved || row.reusedPath) && binding.bound.some((t) => !inactiveSince(t, cutoff))) ||
      JSON.stringify(scope({ path: target, ...current, boundThreadIds: ids })) !==
        JSON.stringify(scope(row)) ||
      boundActivity(target, live.t3) > timestamp(row.lastActivity) ||
      gitOperation(current.gitDir) ||
      NodeFS.existsSync(NodePath.join(current.gitDir, "locked")) ||
      (saved && verified !== archiveStamp())
    ) {
      return held("checkout-or-activity-changed");
    }
    writeNew(journal, {
      ...scope(row),
      startedAt: new Date().toISOString(),
      manifest: saved?.manifest,
    });
  } catch (error) {
    return { ...held("remove-preflight-failed"), error: failedStep(error) };
  }
  const run = (args) => execute(NodePath.dirname(common), ["--git-dir", common, ...args]);
  let result;
  try {
    result = removeChecked(
      entry,
      () =>
        saved
          ? {
              ...row,
              archive: saved,
              eligible: true,
              reasons: [],
              basis: "verified-archive-owner-notified",
            }
          : row,
      (_path, args) => run(args),
    );
    if (NodeFS.lstatSync(target, { throwIfNoEntry: false })) {
      throw Object.assign(new Error("path-retained"), { code: "path-retained" });
    }
  } catch (error) {
    const failure = { error: commandFailure("remove", error) };
    try {
      NodeFS.appendFileSync(journal, JSON.stringify(failure) + "\n", { flush: true });
      return { ...row, ...pendingRemoval(target), basis: null };
    } catch {
      return { ...held("remove-failed"), ...failure, journal };
    }
  }
  try {
    NodeFS.unlinkSync(journal);
  } catch {
    result.journalError = "removal-record-not-cleared";
  }
  // Git removed this checkout's registration. Never prune unrelated missing worktrees.
  return result;
}

export function main(args, expected) {
  const remove = args.includes("--remove");
  const recovery = args.includes("--archive") || args.includes("--retire");
  const mode = args.includes("--archive")
    ? "archive"
    : args.includes("--retire")
      ? "retire"
      : remove
        ? "remove"
        : "report";
  const ownersNotified = args.includes("--owners-notified");
  let head, manifest;
  const cacheOnly = args.includes("--cache-only");
  const selected = [];
  const selectedCaches = [];
  let output;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--path" && args[i + 1]) selected.push(NodePath.resolve(args[++i]));
    else if (args[i] === "--cache-path" && args[i + 1]) selectedCaches.push(args[++i]);
    else if (args[i] === "--output" && args[i + 1]) output = NodePath.resolve(args[++i]);
    else if (args[i] === "--head" && args[i + 1] && !head) head = args[++i];
    else if (args[i] === "--manifest" && args[i + 1] && !manifest) manifest = args[++i];
    else if (
      ![
        "--remove",
        "--cache-only",
        "--summary",
        "--archive",
        "--retire",
        "--owners-notified",
      ].includes(args[i])
    ) {
      throw new Error(
        "Use --remove, --cache-only, --path EXACT_PATH, --cache-path EXACT_CACHE, --summary, or --output REPORT",
      );
    }
  }
  if (
    recovery &&
    (remove ||
      cacheOnly ||
      args.includes("--summary") ||
      selected.length !== 1 ||
      args.filter((arg) => ["--archive", "--retire"].includes(arg)).length !== 1 ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head || "") ||
      (mode === "retire"
        ? !ownersNotified || !manifest || !NodePath.isAbsolute(manifest)
        : ownersNotified || manifest))
  ) {
    throw new Error(
      "Archive or retirement needs one exact path and full head. Retirement also requires a manifest and owner notice.",
    );
  }
  if (!recovery && (head || manifest || ownersNotified))
    throw new Error("Unexpected archive options");
  if (
    output &&
    (!inside(output, HOME) ||
      !output.split("/").some((part) => part === ".scratch" || part === "artifacts") ||
      NodeFS.existsSync(output))
  ) {
    throw new Error(
      "Output must be a new file in a .scratch or artifacts directory under the home directory",
    );
  }
  if (remove && !selected.length) throw new Error("Remove mode requires exact --path selections");
  if (selectedCaches.length && !(cacheOnly && remove))
    throw new Error("--cache-path requires --cache-only --remove");
  if (
    cacheOnly &&
    remove &&
    (!selectedCaches.length ||
      selectedCaches.some((cache) => {
        const owners = selected.filter((worktree) => allowedCachePath(worktree, cache));
        return owners.length !== 1;
      }) ||
      selected.some(
        (worktree) => !selectedCaches.some((cache) => allowedCachePath(worktree, cache)),
      ))
  ) {
    throw new Error("Cache removal requires exact worktree and cache selections");
  }
  const roots = ROOTS;
  const all = inventory(roots);
  const entries = selected.length
    ? selected.map((p) => all.find((entry) => entry.path === p) || { path: p })
    : all;
  const initial = context();
  const results = entries.map((entry) => {
    if (cacheOnly) {
      if (!remove) return assessCaches(entry, initial);
      return removeCachesChecked(
        entry,
        selectedCaches.filter((cache) => allowedCachePath(entry.path, cache)),
        context,
      );
    }
    if (mode === "report") return assess(entry, initial);
    return operate(entry, { mode, head, manifest, ownersNotified, expected });
  });
  // A failed check gets one more try after the rest: the first network call and
  // the first walk of a large tree on a machine that has just woken can run past
  // the time limit, and pass once its caches are warm.
  if (mode === "report" && !cacheOnly) {
    results.forEach((row, index) => {
      if (row.reasons.includes("check-failed-or-timed-out")) {
        const again = assess(entries[index], initial);
        results[index] = again.error ? again : { ...again, retried: row.error || "check failed" };
      }
    });
  }

  const keptReasons = {};
  for (const row of results.filter((r) => !r.eligible)) {
    for (const reason of row.reasons) keptReasons[reason] = (keptReasons[reason] || 0) + 1;
  }
  const report = {
    generatedAt: new Date().toISOString(),
    mode: cacheOnly ? (remove ? "cache-remove" : "cache-report") : mode,
    roots,
    scanned: results.length,
    candidates: results.filter((r) => r.eligible).length,
    kept: results.filter((r) => !r.eligible).length,
    removed: results.filter((r) => r.removed).length,
    keptReasons,
    estimatedCandidateBytes: results.filter((r) => r.eligible).reduce((n, r) => n + r.bytes, 0),
    reclaimableGB: results.filter((r) => r.eligible).reduce((n, r) => n + r.bytes, 0) / 1e9,
    sizeNote: cacheOnly
      ? "Estimated allocated candidate bytes, not promised freed space. Files with multiple hardlinks are excluded and reported separately. Filesystem sharing and concurrent activity can change savings. Protected targets are not estimated. Worktrees and Git objects are retained."
      : "Estimated allocated candidate bytes, not promised freed space. Hardlinks, filesystem sharing and concurrent activity can reduce savings. Unknown gates are kept, not estimated. Shared Git objects excluded.",
    processVisibility: { unreadable: initial.processes.unreadable },
    results,
    ...(mode === "report" && !cacheOnly && !selected.length
      ? { missingRemovals: missingRemovals(entries) }
      : {}),
  };
  if (cacheOnly) {
    report.classifications = Object.fromEntries(
      ["active-or-protected", "retained-data", "reclaimable"].map((name) => [
        name,
        results.filter((row) => row.classification === name).length,
      ]),
    );
    report.sharedHardlinkBytes = results.reduce(
      (total, row) => total + (row.sharedHardlinkBytes || 0),
      0,
    );
    report.cacheCandidates = results.reduce(
      (total, row) =>
        total + row.caches.filter((cache) => cache.classification === "reclaimable").length,
      0,
    );
    report.removedCaches = results.reduce(
      (total, row) => total + (row.removedCaches?.length || 0),
      0,
    );
    report.failedCacheRemovals = results.reduce(
      (total, row) => total + (row.cacheRemovals || []).filter((cache) => !cache.removed).length,
      0,
    );
    report.worktreesRetained = results.length;
    report.cacheKeptReasons = {};
    for (const row of results) {
      for (const cache of row.caches.filter((cache) => cache.classification !== "reclaimable")) {
        for (const reason of cache.reasons) {
          report.cacheKeptReasons[reason] = (report.cacheKeptReasons[reason] || 0) + 1;
        }
      }
    }
  }
  if (output)
    NodeFS.writeFileSync(output, JSON.stringify(report, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  return report;
}

export function summarize(report) {
  const { results, processVisibility, ...summary } = report;
  const limit = 20;
  const candidates = results.flatMap((row) =>
    report.mode.startsWith("cache-")
      ? row.caches
          .filter((cache) => cache.classification === "reclaimable")
          .map((cache) => ({
            path: row.path,
            cachePath: cache.path,
            estimatedCandidateBytes: cache.bytes,
          }))
      : row.eligible
        ? [{ path: row.path, estimatedCandidateBytes: row.bytes }]
        : [],
  );
  const removals = results.flatMap((row) => row.cacheRemovals || []);
  return {
    ...summary,
    processVisibility: {
      unreadableCount: processVisibility.unreadable.length,
      unknownCount: processVisibility.unreadable.filter(
        (row) => row.classification !== "known-host-infrastructure",
      ).length,
    },
    candidateSample: candidates.slice(0, limit),
    candidatesOmitted: Math.max(0, candidates.length - limit),
    ...(removals.length
      ? {
          cacheRemovalSample: removals.slice(0, limit),
          cacheRemovalsOmitted: Math.max(0, removals.length - limit),
        }
      : {}),
    resultDetailsOmitted: results.length,
  };
}

export const HELP = `Usage:
  cleanup.mjs [--path EXACT_WORKTREE] [--summary] [--output NEW_REPORT.json]
  cleanup.mjs --remove --path EXACT_WORKTREE [--path EXACT_WORKTREE...]
  cleanup.mjs --archive --path EXACT_WORKTREE --head FULL_SHA
  cleanup.mjs --retire --path EXACT_WORKTREE --head FULL_SHA --manifest ABSOLUTE_PATH --owners-notified
  cleanup.mjs --cache-only [--path EXACT_WORKTREE] [--summary] [--output NEW_REPORT.json]
  cleanup.mjs --cache-only --remove --path EXACT_WORKTREE --cache-path EXACT_CACHE [--cache-path EXACT_CACHE...] [--summary]

Report mode is read-only by default, even when exact paths are supplied.
Unproven heads are never eligible for --remove. After 14 idle, settled days,
--archive creates a private verified HEAD bundle and recovery manifest under
~/.local/state/cleanup-worktrees. It leaves the checkout intact. Show the
manifest to every bound owner before separately authorizing --retire.
--owners-notified attests that this happened. Ignored files are not archived.
Failed or interrupted removals leave a pending record there for manual
inspection. Verify the checkout and registration before clearing that record.
Stores and roots come from the home directory: ~/.t3 and ~/.t3-stock unless
fleet.json names others, plus the linked worktrees of each Git checkout
directly under ~ or ~/work (or the configured parents).
Unknown process or T3 state remains a blocker.
Cache removal requires both exact worktree and exact cache selections.
Cache roots: node_modules, .turbo, .next at the worktree root or under
apps/NAME and packages/NAME only. No dist, test-results, .vercel, or artifacts.
Cache mode requires 24 hours idle for threads, worktree files and Git metadata,
plus active/process/pin/lock/lease/unknown-state safety checks.
Source, arbitrary artifacts/evidence, env/secret-like files, Git metadata and
branch refs are retained. A protected package fixture inside pnpm's store may
go only with another hard link outside this cache and a fresh link check.
Tracked/unignored files, symlink roots/ancestors,
nested repositories/worktrees and mounts block the affected cache target.
Interior package symlinks are unlinked without following their destinations.
Classifications: active-or-protected, retained-data, reclaimable.
Bytes are estimates, not promised free space. Shared hardlinks are separate.
--summary prints totals and at most 20 exact candidate paths and removal outcomes.
--output saves full detail to a new .scratch or artifacts file without overwriting.
Whole-worktree removal includes ignored dotenv and .scratch files after all
live-work and Git safety gates pass. Cleanup is not atomic with launches;
confirm selected worktrees will remain unused before authorizing removal.
`;

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.includes("--help")) console.log(HELP);
    else {
      const report = main(process.argv.slice(2));
      const { results: _results, ...summary } = report;
      console.log(
        JSON.stringify(
          process.argv.includes("--summary")
            ? summarize(report)
            : process.argv.includes("--output")
              ? summary
              : report,
          null,
          2,
        ),
      );
    }
  } catch {
    console.error(
      "Cleanup aborted: invalid arguments, unavailable inventory, or report output failure.",
    );
    process.exitCode = 1;
  }
}
