import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
// The checker reads its stores from the home directory at import, so tests run
// against a fixture home with two empty T3 state databases.
const fixtureHome = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-home-")),
);
for (const dir of [".t3", ".t3-stock"]) {
  NodeFS.mkdirSync(NodePath.join(fixtureHome, dir, "userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fixtureHome, dir, "userdata", "statev2.sqlite"), "");
}
process.on("exit", () => NodeFS.rmSync(fixtureHome, { recursive: true, force: true }));
process.env.CLEANUP_HOME = fixtureHome;
process.env.CLEANUP_SETTINGS = NodePath.join(fixtureHome, "fleet.json");
NodeFS.writeFileSync(
  process.env.CLEANUP_SETTINGS,
  JSON.stringify({ cleanup: { longIdleProjects: ["chats"], outputMarkers: ["saved-output"] } }),
);
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_ALLOW_PROTOCOL = "file";
NodeFS.writeFileSync(NodePath.join(fixtureHome, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
process.env.PATH = fixtureHome + NodePath.delimiter + process.env.PATH;
const {
  STORES,
  assess,
  assessCaches,
  ignoresEverything,
  removeCachesChecked,
  bindingReasons,
  boundActivity,
  gitAdminActivity,
  classifyUnreadableProcess,
  hasClosedPrForWorktree,
  hasOpenPrForWorktree,
  headOnRemoteTips,
  inside,
  localFileReasons,
  failedStep,
  main,
  missingRemovals,
  operate,
  openFiles,
  processReasons,
  removalBasis,
  removeChecked,
} = await import("./cleanup.mjs");

const target = fixtureHome + "/.t3/worktrees/project/test";
const now = Date.now();
const empty = () => ({ threads: [], runs: [], leases: [], launches: [] });

NodeTest.test(
  "verified infrastructure with unreadable cwd does not block unrelated worktrees",
  () => {
    const inventory = {
      paths: [],
      incomplete: true,
      unreadable: [{ classification: "known-host-infrastructure", possibleWorktreeRoots: [] }],
    };
    NodeAssert.deepEqual(processReasons(target, inventory), []);
  },
);

NodeTest.test("unidentified processes also protect linked worktrees outside T3 roots", () => {
  NodeAssert.deepEqual(processReasons(target, { paths: [] }), ["process-visibility-incomplete"]);
  NodeAssert.deepEqual(
    processReasons(target, { paths: [], unreadable: [{ classification: "unknown" }] }),
    ["process-visibility-incomplete"],
  );
  const scoped = {
    paths: [],
    unreadable: [{ classification: "unknown", possibleWorktreeRoots: [target] }],
  };
  NodeAssert.deepEqual(processReasons(target + "/nested", scoped), [
    "process-visibility-incomplete",
  ]);
  NodeAssert.deepEqual(processReasons(target + "-other", scoped), [
    "process-visibility-incomplete",
  ]);
  NodeAssert.deepEqual(processReasons(target, { paths: [target + "/nested"], unreadable: [] }), [
    "process-working-directory",
  ]);
});

NodeTest.test(
  "infrastructure exemptions require verified unit and parent identity, not a daemon name",
  () => {
    const uid = 1003;
    const base = `/user.slice/user-${uid}.slice/user@${uid}.service`;
    const unit = (id, mainPid, executable, workingDirectory = "/") => ({
      id,
      mainPid,
      executable,
      workingDirectory,
      rootDirectory: "",
      trusted: true,
    });
    const manager = unit(`user@${uid}.service`, 10, "/usr/lib/systemd/systemd");
    const gcr = unit("gcr-ssh-agent.service", 20, "/usr/libexec/gcr-ssh-agent", "/home/worker");
    const ssh = unit("ssh.service", 30, "/usr/sbin/sshd");
    const evidence = { uid, user: "worker", manager, gcr, ssh };
    const managerProc = { pid: 10, name: "systemd", uid, parent: 1, cgroup: `${base}/init.scope` };
    const pam = { pid: 11, name: "(sd-pam)", uid, parent: 10, cgroup: managerProc.cgroup };
    const agent = {
      pid: 21,
      name: "ssh-agent",
      uid,
      parent: 20,
      cgroup: `${base}/app.slice/gcr-ssh-agent.service`,
    };
    const agentParent = {
      pid: 20,
      uid,
      executable: gcr.executable,
      cwd: gcr.workingDirectory,
      cgroup: agent.cgroup,
    };
    const classify = (proc, extra = {}) =>
      classifyUnreadableProcess(proc, { ...evidence, ...extra });
    for (const result of [
      classify(managerProc),
      classify(pam, { parent: managerProc }),
      classify(agent, { parent: agentParent }),
    ]) {
      NodeAssert.equal(result.classification, "known-host-infrastructure");
      NodeAssert.deepEqual(result.possibleWorktreeRoots, []);
    }
    // Both SSH sessions get their own scope and root-owned session leader check.
    for (const sessionId of [42, 43]) {
      const cgroup = `/user.slice/user-${uid}.slice/session-${sessionId}.scope`;
      const parent = { pid: sessionId, uid: 0, name: "sshd-session", cgroup, parent: 30 };
      const grandparent = { pid: 30, uid: 0, name: "sshd", cgroup: "/system.slice/ssh.service" };
      const session = { Service: "sshd", User: String(uid), Leader: String(sessionId) };
      const proc = { pid: sessionId + 100, uid, name: "sshd-session", parent: sessionId, cgroup };
      NodeAssert.equal(
        classify(proc, { parent, grandparent, session }).classification,
        "known-host-infrastructure",
      );
      NodeAssert.equal(
        classify(proc, { parent, grandparent, session: { ...session, Service: "other" } })
          .classification,
        "unknown",
      );
    }
    // ssh.service restarts with KillMode=process leave open sessions running; their
    // root leader is reparented to PID 1, no longer a child of the new sshd.
    {
      const cgroup = `/user.slice/user-${uid}.slice/session-44.scope`;
      const parent = { pid: 44, uid: 0, name: "sshd-session", cgroup, parent: 1 };
      const init = { pid: 1, uid: 0, name: "systemd", cgroup: "/init.scope", parent: 0 };
      const session = { Service: "sshd", User: String(uid), Leader: "44" };
      const proc = { pid: 144, uid, name: "sshd-session", parent: 44, cgroup };
      const orphan = classify(proc, { parent, grandparent: init, session });
      NodeAssert.equal(orphan.classification, "known-host-infrastructure");
      NodeAssert.equal(orphan.reason, "verified-ssh-session-transport");
      for (const result of [
        classify(proc, {
          parent: { ...parent, parent: 77 },
          grandparent: { ...init, pid: 77 },
          session,
        }),
        classify(proc, { parent: { ...parent, uid }, grandparent: init, session }),
        classify(proc, { parent, grandparent: { ...init, cgroup: "/user.slice" }, session }),
        classify(proc, { parent, grandparent: init, session: { ...session, Service: "other" } }),
        classify(proc, { parent, grandparent: init, session: { ...session, Leader: "45" } }),
        classify(
          { ...proc, executable: "/tmp/sshd-session" },
          { parent, grandparent: init, session },
        ),
        classify(proc, {
          parent: { ...parent, executable: "/tmp/sshd-session" },
          grandparent: init,
          session,
        }),
      ])
        NodeAssert.equal(result.classification, "unknown");
    }
    for (const result of [
      classify({ ...managerProc, pid: 999 }),
      classify(managerProc, { manager: { ...manager, executable: "/tmp/pretend-systemd" } }),
      classify(agent, { parent: { ...agentParent, cwd: target } }),
      classify(agent, { parent: agentParent, gcr: { ...gcr, trusted: false } }),
      classify(agent, { parent: agentParent, gcr: { ...gcr, id: "arbitrary.service" } }),
    ]) {
      NodeAssert.equal(result.classification, "unknown");
      NodeAssert.deepEqual(processReasons(target, { paths: [], unreadable: [result] }), [
        "process-visibility-incomplete",
      ]);
    }
  },
);

NodeTest.test("queued and held descendants protect a terminal parent worktree", () => {
  const state = empty();
  state.threads = [
    { id: "parent", cwd: target },
    { id: "child", parent: "parent" },
  ];
  state.runs = [
    { id: "parent", status: "completed" },
    { id: "child", status: "queued" },
  ];
  NodeAssert.ok(
    bindingReasons(target, state, now).includes("active-or-queued-thread-or-descendant"),
  );
  state.runs[1] = { id: "child", status: "completed", held: true };
  NodeAssert.ok(
    bindingReasons(target, state, now).includes("active-or-queued-thread-or-descendant"),
  );
  state.runs[1] = { id: "child", status: "completed" };
  NodeAssert.ok(
    !bindingReasons(target, state, now).includes("active-or-queued-thread-or-descendant"),
  );
});

NodeTest.test("the seven-day idle rule applies only to the configured projects", () => {
  const chatPath = fixtureHome + "/.t3/worktrees/chats/test";
  const recent = new Date(now - 60 * 60 * 1000).toISOString();
  const old = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
  const state = empty();
  state.threads = [
    { id: "chat", cwd: chatPath, updated: recent },
    { id: "task", cwd: target, updated: recent },
  ];
  NodeAssert.ok(bindingReasons(chatPath, state, now).includes("thread-touched-within-7-days"));
  NodeAssert.ok(!bindingReasons(target, state, now).includes("thread-touched-within-7-days"));
  state.threads[0].updated = old;
  NodeAssert.deepEqual(bindingReasons(chatPath, state, now), []);
});

NodeTest.test("stock T3 worktrees get the same gates as fork worktrees", () => {
  const stock = STORES.find((store) => store.name === "t3-stock").root;
  NodeAssert.equal(stock, fixtureHome + "/.t3-stock/worktrees");
  const stockTask = stock + "/project/test";
  const stockChat = stock + "/chats/test";
  const recent = new Date(now - 60 * 60 * 1000).toISOString();
  const state = empty();
  state.threads = [
    { id: "chat", cwd: stockChat, updated: recent },
    { id: "task", cwd: stockTask, updated: recent },
  ];
  NodeAssert.ok(bindingReasons(stockChat, state, now).includes("thread-touched-within-7-days"));
  NodeAssert.ok(!bindingReasons(stockTask, state, now).includes("thread-touched-within-7-days"));
  state.runs = [{ id: "task", status: "running" }];
  NodeAssert.ok(
    bindingReasons(stockTask, state, now).includes("active-or-queued-thread-or-descendant"),
  );
  state.launches = [{ id: "next", status: "completed", cwd: stockTask }];
  NodeAssert.ok(!bindingReasons(stockTask, state, now).includes("thread-launch-in-progress"));
  state.launches[0].status = "setting-up";
  NodeAssert.ok(bindingReasons(stockTask, state, now).includes("thread-launch-in-progress"));
  // Unscoped unknown processes block both roots.
  NodeAssert.deepEqual(
    processReasons(stockTask, { paths: [], unreadable: [{ classification: "unknown" }] }),
    ["process-visibility-incomplete"],
  );
});

NodeTest.test("pool ownership and unknown run states fail closed", () => {
  const state = empty();
  state.leases = [{ cwd: target }];
  NodeAssert.ok(bindingReasons(target, state, now).includes("pool-lease-owned"));
  state.threads.push({ id: "worker", cwd: target });
  state.runs.push({ id: "worker", status: "unrecognized" });
  NodeAssert.ok(
    bindingReasons(target, state, now).includes("active-or-queued-thread-or-descendant"),
  );
});

NodeTest.test("every commit must be on origin before any removal rule applies", () => {
  const day = 24 * 60 * 60 * 1000;
  NodeAssert.deepEqual(
    removalBasis({ proven: false, closedPr: true, ownCommits: true, idleMs: 30 * day }),
    { reasons: ["head-not-proven-on-live-remote-branch"], basis: null },
  );
  NodeAssert.deepEqual(
    removalBasis({ proven: true, closedPr: true, ownCommits: true, idleMs: 0 }),
    {
      reasons: [],
      basis: "pr-merged-or-closed",
    },
  );
  NodeAssert.deepEqual(removalBasis({ proven: true, ownCommits: false, idleMs: 0 }), {
    reasons: [],
    basis: "no-commits-of-its-own",
  });
});

NodeTest.test("a worktree with no PR goes only once pushed and idle for seven days", () => {
  const day = 24 * 60 * 60 * 1000;
  NodeAssert.deepEqual(removalBasis({ proven: true, ownCommits: true, idleMs: 6 * day }), {
    reasons: ["no-pr-active-within-7-days"],
    basis: null,
  });
  NodeAssert.deepEqual(removalBasis({ proven: true, ownCommits: true, idleMs: 8 * day }), {
    reasons: [],
    basis: "no-pr-pushed-idle-7-days",
  });
  NodeAssert.deepEqual(
    removalBasis({ proven: true, openPr: true, closedPr: true, ownCommits: true, idleMs: 6 * day }),
    { reasons: ["open-pr-for-branch-or-head"], basis: null },
  );
  NodeAssert.deepEqual(
    removalBasis({ proven: true, openPr: true, ownCommits: true, idleMs: 8 * day }),
    { reasons: [], basis: "open-pr-pushed-idle-7-days" },
  );
  NodeAssert.deepEqual(
    removalBasis({ proven: false, openPr: true, ownCommits: true, idleMs: 30 * day }),
    {
      reasons: ["head-not-proven-on-live-remote-branch", "open-pr-for-branch-or-head"],
      basis: null,
    },
  );
});

NodeTest.test(
  "an open PR protects only its own branch or head, not a PR based on the same commit",
  () => {
    const head = "a".repeat(40);
    NodeAssert.equal(
      hasOpenPrForWorktree([{ head: { sha: head, ref: "other" } }], head, "mine"),
      true,
    );
    NodeAssert.equal(
      hasOpenPrForWorktree([{ head: { sha: "b".repeat(40), ref: "mine" } }], head, "mine"),
      true,
    );
    // A worktree at the dev tip is not held by every PR whose base or head shares that commit's branch.
    NodeAssert.equal(
      hasOpenPrForWorktree(
        [{ head: { sha: "b".repeat(40), ref: "child" }, base: { ref: "mine" } }],
        head,
        "mine",
      ),
      false,
    );
    NodeAssert.equal(
      hasOpenPrForWorktree([{ head: { sha: "b".repeat(40), ref: "other" } }], head, null),
      false,
    );
  },
);

NodeTest.test("a closed PR counts for its branch or exact head only", () => {
  const head = "a".repeat(40);
  NodeAssert.equal(
    hasClosedPrForWorktree([{ state: "closed", head: { sha: head, ref: "x" } }], head, null),
    true,
  );
  NodeAssert.equal(
    hasClosedPrForWorktree(
      [{ state: "closed", head: { sha: "b".repeat(40), ref: "mine" } }],
      head,
      "mine",
    ),
    false,
  );
  NodeAssert.equal(
    hasClosedPrForWorktree([{ state: "open", head: { sha: head, ref: "mine" } }], head, "mine"),
    false,
  );
  NodeAssert.equal(
    hasClosedPrForWorktree(
      [{ state: "closed", head: { sha: "b".repeat(40), ref: "other" } }],
      head,
      null,
    ),
    false,
  );
});

NodeTest.test(
  "an unsettled thread active within a day keeps its worktree; settled or archived threads do not",
  () => {
    const hour = 60 * 60 * 1000;
    const state = empty();
    state.threads = [{ id: "w", cwd: target, updated: new Date(now - 2 * hour).toISOString() }];
    NodeAssert.ok(
      bindingReasons(target, state, now).includes("unsettled-thread-active-within-24-hours"),
    );
    state.threads[0].settledOverride = "settled";
    NodeAssert.ok(
      !bindingReasons(target, state, now).includes("unsettled-thread-active-within-24-hours"),
    );
    state.threads[0] = {
      id: "w",
      cwd: target,
      archived: "2026-01-01",
      updated: new Date(now - hour).toISOString(),
    };
    NodeAssert.ok(
      !bindingReasons(target, state, now).includes("unsettled-thread-active-within-24-hours"),
    );
    // A run counts as activity even when the thread row is old.
    state.threads[0] = {
      id: "w",
      cwd: target,
      updated: new Date(now - 5 * 24 * hour).toISOString(),
    };
    state.runs = [{ id: "w", status: "completed", last: new Date(now - hour).toISOString() }];
    NodeAssert.ok(
      bindingReasons(target, state, now).includes("unsettled-thread-active-within-24-hours"),
    );
    NodeAssert.equal(boundActivity(target, [state]), now - hour);
  },
);

NodeTest.test("a pinned thread keeps its worktree whatever its age", () => {
  const state = empty();
  state.threads = [
    {
      id: "p",
      cwd: target,
      pinned: "2025-01-01",
      settledOverride: "settled",
      updated: new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString(),
    },
  ];
  NodeAssert.ok(bindingReasons(target, state, now).includes("pinned-thread"));
});

NodeTest.test("open files inside a worktree are listed for the process gate", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-fd-test-"));
  const file = NodePath.join(dir, "held.txt");
  NodeFS.writeFileSync(file, "x");
  const fd = NodeFS.openSync(file, "r");
  try {
    NodeAssert.ok(openFiles(process.pid).includes(file));
    NodeAssert.deepEqual(processReasons(dir, { paths: openFiles(process.pid), unreadable: [] }), [
      "process-working-directory",
    ]);
  } finally {
    NodeFS.closeSync(fd);
    NodeFS.rmSync(dir, { recursive: true });
  }
});

NodeTest.test("removal rechecks every target and never forces a failing candidate", () => {
  let writes = [];
  const entry = { path: target };
  const denied = removeChecked(
    entry,
    () => ({ eligible: false, reasons: ["dirty"] }),
    (...args) => writes.push(args),
  );
  NodeAssert.equal(denied.removed, false);
  NodeAssert.deepEqual(writes, []);
  const accepted = removeChecked(
    entry,
    () => ({ eligible: true, reasons: [] }),
    (...args) => writes.push(args),
  );
  NodeAssert.equal(accepted.removed, true);
  NodeAssert.deepEqual(writes, [[target, ["worktree", "remove", "--", target]]]);
});

NodeTest.test(
  "scope check rejects prefix siblings and broad paths without filesystem mutation",
  () => {
    NodeAssert.equal(inside(target + "-other", target), false);
    NodeAssert.equal(inside(target + "/nested", target), true);
    NodeAssert.equal(assess({ path: fixtureHome }, {}).eligible, false);
    NodeAssert.equal(assess({ path: fixtureHome + "/.t3/worktrees" }, {}).eligible, false);
    NodeAssert.equal(assess({ path: fixtureHome + "/.t3-stock/worktrees" }, {}).eligible, false);
    NodeAssert.equal(assess({ path: fixtureHome + "/.t3-stock" }, {}).eligible, false);
    NodeAssert.equal(assess({ path: "/tmp/elsewhere", listed: true }, {}).eligible, false);
    NodeAssert.deepEqual(
      assess(
        { path: fixtureHome + "/.t3/worktrees/project/orphan", unknown: true, orphan: true },
        {},
      ).reasons,
      ["orphan-directory-without-git-metadata"],
    );
  },
);

NodeTest.test(
  "real Git detects untracked work but permits ignored files and reproducible caches",
  (t) => {
    const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-worktrees-test-"));
    // This removes only this test's freshly generated fixture, never a host worktree.
    t.after(() => NodeFS.rmSync(fixture, { recursive: true }));
    const git = (...args) =>
      NodeChildProcess.execFileSync("git", args, { cwd: fixture, stdio: "pipe" });
    git("init", "--initial-branch=test");
    NodeFS.writeFileSync(NodePath.join(fixture, ".gitignore"), "node_modules/\n.scratch/\n");
    git("add", ".gitignore");
    git(
      "-c",
      "user.name=Cleanup test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );
    const initialHead = git("rev-parse", "HEAD").toString().trim();
    NodeAssert.deepEqual(localFileReasons(fixture), []);
    NodeFS.writeFileSync(NodePath.join(fixture, "untracked.txt"), "unsaved work\n");
    NodeAssert.ok(localFileReasons(fixture).includes("dirty-including-untracked"));
    NodeFS.unlinkSync(NodePath.join(fixture, "untracked.txt"));
    NodeFS.mkdirSync(NodePath.join(fixture, "node_modules"));
    NodeFS.writeFileSync(NodePath.join(fixture, "node_modules", "cache"), "cache\n");
    NodeAssert.deepEqual(localFileReasons(fixture), []);
    NodeFS.mkdirSync(NodePath.join(fixture, ".scratch"));
    NodeFS.writeFileSync(NodePath.join(fixture, ".scratch", "evidence"), "proof\n");
    NodeAssert.deepEqual(localFileReasons(fixture), []);
    NodeFS.writeFileSync(NodePath.join(fixture, "tracked.txt"), "new work\n");
    git("add", "tracked.txt");
    git(
      "-c",
      "user.name=Cleanup test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Unpushed work",
    );
    const newHead = git("rev-parse", "HEAD").toString().trim();
    NodeAssert.equal(headOnRemoteTips(fixture, newHead, [initialHead]), false);
    NodeAssert.equal(headOnRemoteTips(fixture, initialHead, [newHead]), true);
    NodeAssert.equal(headOnRemoteTips(fixture, newHead, [newHead]), true);
    NodeAssert.equal(headOnRemoteTips(fixture, newHead, []), false);
  },
);

NodeTest.test(
  "a completed worktree with only ignored dotenv and scratch files is eligible",
  (t) => {
    const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-done-task-test-"));
    t.after(() => NodeFS.rmSync(fixture, { recursive: true }));
    const main = NodePath.join(fixture, "main");
    const root = NodePath.join(fixture, "worktrees");
    const worktree = NodePath.join(root, "done");
    NodeFS.mkdirSync(main);
    NodeFS.mkdirSync(root);
    const git = (cwd, ...args) =>
      NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" });
    git(main, "init", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(main, ".gitignore"), ".env*\n.scratch/\n");
    git(main, "add", ".gitignore");
    git(
      main,
      "-c",
      "user.name=Cleanup test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );
    const upstream = NodePath.join(fixture, "upstream.git");
    git(main, "init", "--bare", "--initial-branch=main", upstream);
    git(main, "remote", "add", "origin", upstream);
    git(main, "push", "origin", "main");
    git(main, "worktree", "add", "-b", "done", worktree);
    // The done branch is absent upstream, but its HEAD is preserved on main.
    NodeFS.writeFileSync(NodePath.join(worktree, ".env.local"), "test fixture, not a credential\n");
    NodeFS.mkdirSync(NodePath.join(worktree, ".scratch"));
    NodeFS.writeFileSync(NodePath.join(worktree, ".scratch", "proof"), "test evidence\n");
    const state = empty();
    state.threads = [{ id: "done-task", cwd: worktree, updated: now - 2 * 86400000 }];
    state.runs = [{ id: "done-task", status: "completed", last: now - 2 * 86400000 }];
    const context = {
      now,
      t3: [state, empty()],
      processes: { paths: [], unreadable: [] },
      remoteCache: new Map(),
    };
    const report = assess({ path: worktree }, context, root);
    NodeAssert.equal(report.eligible, true, report.reasons.join(", "));
    NodeAssert.deepEqual(report.reasons, []);
    NodeAssert.ok(report.bytes > 0);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(worktree, ".env.local")),
      true,
      "assessment is read-only",
    );
    const snapshot = [...context.remoteCache.values()][0];
    NodeAssert.ok(
      snapshot.available.includes(report.head),
      "cat-file must receive live remote heads on stdin to prove local commit availability",
    );

    for (const relative of ["untracked.txt", ".gitignore"]) {
      const file = NodePath.join(worktree, relative);
      const original = relative === ".gitignore" ? NodeFS.readFileSync(file) : null;
      NodeFS.writeFileSync(file, "unsaved work\n");
      const blocked = assess({ path: worktree }, context, root);
      NodeAssert.equal(blocked.eligible, false);
      NodeAssert.ok(blocked.reasons.includes("dirty-including-untracked"));
      const result = removeChecked(
        { path: worktree },
        () => blocked,
        () => NodeAssert.fail("dirty work must never reach git worktree remove --force"),
      );
      NodeAssert.equal(result.removed, false);
      if (original) NodeFS.writeFileSync(file, original);
      else NodeFS.unlinkSync(file);
    }

    NodeFS.writeFileSync(NodePath.join(worktree, "local-only.txt"), "unpushed work\n");
    git(worktree, "add", "local-only.txt");
    git(
      worktree,
      "-c",
      "user.name=Cleanup test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Local only",
    );
    const unpushed = assess({ path: worktree }, { ...context, remoteCache: new Map() }, root);
    NodeAssert.equal(unpushed.eligible, false);
    NodeAssert.ok(
      unpushed.reasons.includes("head-not-proven-on-live-remote-branch"),
      "working stdin must not waive preservation of genuinely unpushed commits",
    );
  },
);

NodeTest.test(
  "reflog rewrites by gc count by entry time, while real Git activity still counts",
  (t) => {
    const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-reflog-test-"));
    t.after(() => NodeFS.rmSync(fixture, { recursive: true }));
    const main = NodePath.join(fixture, "main");
    const worktree = NodePath.join(fixture, "wt");
    NodeFS.mkdirSync(main);
    const git = (cwd, ...args) =>
      NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
    // Stay inside even the 30-day unreachable reflog expiry, outside the 7-day guard.
    const entryDate = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const commitEnv = { ...process.env, GIT_COMMITTER_DATE: entryDate.toISOString() };
    git(main, "init", "--initial-branch=main");
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture",
      ],
      { cwd: main, stdio: "pipe", env: commitEnv },
    );
    NodeChildProcess.execFileSync("git", ["worktree", "add", "-b", "wt", worktree], {
      cwd: main,
      stdio: "pipe",
      env: commitEnv,
    });
    const gitDir = git(worktree, "rev-parse", "--absolute-git-dir");
    const old = new Date(entryDate.getTime() + 1000);
    const age = (dir) => {
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        const name = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) age(name);
        NodeFS.utimesSync(name, old, old);
      }
      NodeFS.utimesSync(dir, old, old);
    };
    const deadline = () => Date.now() + 20000;
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    // Rewrite the reflog the way gc does. ctime cannot be set back, so the
    // entry-time check below uses a directory holding only the rewritten reflog.
    git(main, "reflog", "expire", "--all");
    NodeAssert.ok(
      NodeFS.statSync(NodePath.join(gitDir, "logs", "HEAD")).mtimeMs >= cutoff,
      "gc rewrote the reflog",
    );
    age(gitDir);
    const logsOnly = gitAdminActivity(NodePath.join(gitDir), deadline(), Infinity);
    NodeAssert.ok(logsOnly >= Math.floor(entryDate.getTime() / 1000) * 1000);
    // Entry time, not file time, is what the reflog contributes.
    const reflogDir = NodePath.join(fixture, "reflog-only");
    NodeFS.mkdirSync(NodePath.join(reflogDir, "logs"), { recursive: true });
    NodeFS.copyFileSync(
      NodePath.join(gitDir, "logs", "HEAD"),
      NodePath.join(reflogDir, "logs", "HEAD"),
    );
    const entryTime = gitAdminActivity(reflogDir, deadline(), cutoff);
    NodeAssert.ok(
      entryTime < cutoff,
      "a freshly rewritten reflog with old entries is not activity",
    );
    NodeAssert.equal(entryTime, Math.floor(entryDate.getTime() / 1000) * 1000);
    // A new reflog entry is activity.
    NodeFS.appendFileSync(
      NodePath.join(reflogDir, "logs", "HEAD"),
      `${"0".repeat(40)} ${"1".repeat(40)} A <a@example.invalid> ${Math.floor(Date.now() / 1000)} +0000\tcommit: x\n`,
    );
    NodeAssert.ok(gitAdminActivity(reflogDir, deadline(), cutoff) >= cutoff);
    // An unparseable entry fails closed.
    NodeFS.writeFileSync(NodePath.join(reflogDir, "logs", "HEAD"), "garbage\n");
    const now = Date.now();
    NodeAssert.equal(gitAdminActivity(reflogDir, deadline(), cutoff, now), now);
    // Any other admin file still counts by its own timestamps.
    NodeFS.writeFileSync(NodePath.join(reflogDir, "logs", "HEAD"), "");
    NodeFS.writeFileSync(NodePath.join(reflogDir, "index"), "x");
    NodeAssert.ok(gitAdminActivity(reflogDir, deadline(), cutoff) >= cutoff);
  },
);

NodeTest.test("a hardlinked file counts by mtime, since other worktrees change its ctime", (t) => {
  const fixture = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-hardlink-test-"));
  t.after(() => NodeFS.rmSync(fixture, { recursive: true }));
  const admin = NodePath.join(fixture, "admin");
  NodeFS.mkdirSync(admin);
  // The admin directory's own timestamps are ignored, so its entries are tested directly.
  const file = NodePath.join(admin, "shared");
  NodeFS.writeFileSync(file, "x");
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  NodeFS.utimesSync(file, old, old);
  // A single-link file whose ctime is fresh still counts as activity.
  NodeAssert.ok(gitAdminActivity(admin, Date.now() + 20000, cutoff) >= cutoff);
  // Another worktree linking the same inode changes only its ctime.
  NodeFS.linkSync(file, NodePath.join(fixture, "other-link"));
  NodeAssert.ok(gitAdminActivity(admin, Date.now() + 20000, cutoff) < cutoff);
  // A real edit moves mtime and counts.
  NodeFS.utimesSync(file, new Date(), new Date());
  NodeAssert.ok(gitAdminActivity(admin, Date.now() + 20000, cutoff) >= cutoff);
});

NodeTest.test("a failed check names the step that failed, never its output", () => {
  let timedOut;
  try {
    NodeChildProcess.execFileSync("sleep", ["5"], { timeout: 50 });
  } catch (error) {
    timedOut = error;
  }
  NodeAssert.match(failedStep(timedOut), /^sleep 5: timed out after \d+s$/);
  let failed;
  try {
    NodeChildProcess.execFileSync("git", ["-C", "/nonexistent-dir", "status"], { stdio: "pipe" });
  } catch (error) {
    failed = error;
  }
  NodeAssert.equal(failedStep(failed), "git -C /nonexistent-dir status: exit 128");
  NodeAssert.equal(failedStep(new Error("metadata-scan-timeout\nmore")), "metadata-scan-timeout");
});

const day = 86400000;
function linkedFixture(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(fixtureHome, "retention-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const main = NodePath.join(root, "main");
  const worktree = NodePath.join(root, "task");
  const git = (cwd, ...args) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, stdio: "pipe", encoding: "utf8" },
    ).trim();
  git(root, "init", "-b", "main", main);
  NodeFS.writeFileSync(NodePath.join(main, "file"), "base");
  git(main, "add", "file");
  git(main, "commit", "-m", "base");
  git(main, "remote", "add", "origin", NodePath.join(root, "offline"));
  git(main, "worktree", "add", "-b", "task", worktree);
  const base = git(main, "rev-parse", "HEAD");
  const common = git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const admin = git(worktree, "rev-parse", "--absolute-git-dir");
  const state = empty();
  state.threads = [{ id: "owner", cwd: worktree, updated: now, settledAt: now }];
  // Inject the already-read GitHub responses. No remote or credential is used.
  const remote = {
    defaultBranch: "main",
    heads: [{ branch: "main", sha: base }],
    available: [base],
    repo: { full: "offline/fixture" },
    openPrs: [],
    prsByHead: new Map([[base, []]]),
  };
  const ctx = {
    roots: [root],
    now: now + 21 * day,
    t3: [state, empty()],
    processes: { paths: [], unreadable: [] },
    remoteCache: new Map([[common, remote]]),
  };
  const entry = { path: worktree };
  function commit(cwd = worktree) {
    NodeFS.writeFileSync(NodePath.join(cwd, "file"), "changed");
    git(cwd, "commit", "-am", "local");
    const head = git(cwd, "rev-parse", "HEAD");
    remote.prsByHead.set(head, []);
    return head;
  }
  return { ctx, state, entry, main, git, admin, remote, commit, worktree, base };
}

NodeTest.test("shared paths need all stores settled for a week and known branch history", (t) => {
  const { ctx, state, entry, worktree, admin, remote, git } = linkedFixture(t);
  remote.repo = null; // local default-branch proof
  const read = () => assess(entry, ctx);
  NodeAssert.equal(read().eligible, true);
  ctx.t3[1].threads = [1, 2, 3].map((id) => ({
    id: String(id),
    cwd: worktree,
    updated: now,
    archived: now,
  }));
  delete state.threads[0].settledAt;
  NodeAssert.ok(read().reasons.includes("reused-path-thread-not-settled-7-days"));
  state.threads[0].settledAt = ctx.now - day;
  NodeAssert.equal(read().eligible, false);
  state.threads[0].settledAt = now;
  NodeAssert.equal(read().eligible, true);
  NodeAssert.deepEqual(read().boundThreadIds, ["1", "2", "3", "owner"]);
  NodeAssert.equal(read().threads.length, 3);
  git(worktree, "switch", "-c", "changed");
  ctx.now = Date.now() + day;
  NodeAssert.ok(read().reasons.includes("branch-switched-within-7-days"));
  ctx.now += 10 * day;
  NodeFS.unlinkSync(NodePath.join(admin, "logs", "HEAD"));
  NodeAssert.ok(read().reasons.includes("branch-history-unknown"));
});

NodeTest.test("ctime-only activity is visible and still holds an idle gate", (t) => {
  const { ctx, entry, admin, remote, base } = linkedFixture(t);
  ctx.now = Date.now() + day;
  ctx.t3[0].threads[0].updated = ctx.now - 20 * day;
  ctx.t3[0].threads[0].settledAt = ctx.now - 20 * day;
  remote.openPrs = [{ head: { sha: base } }];
  const old = new Date(now - 30 * day);
  for (const name of NodeFS.readdirSync(admin)) {
    if (name !== "logs") NodeFS.utimesSync(NodePath.join(admin, name), old, old);
  }
  const log = NodePath.join(admin, "logs", "HEAD");
  NodeFS.writeFileSync(
    log,
    NodeFS.readFileSync(log, "utf8").replace(/> \d+ /g, "> " + Math.floor(+old / 1000) + " "),
  );
  const row = assess(entry, ctx);
  NodeAssert.equal(row.eligible, false);
  NodeAssert.ok(row.reasons.includes("open-pr-for-branch-or-head"));
  NodeAssert.ok(Date.parse(row.lastActivity) > Date.parse(row.lastActivityWithoutGitCtime));
});

NodeTest.test(
  "a sibling ref move is classified only while index and files match the previous HEAD",
  (t) => {
    const { ctx, entry, main, git, commit, worktree, base } = linkedFixture(t);
    const sibling = NodePath.join(ctx.roots[0], "other");
    git(main, "worktree", "add", "--force", sibling, "task");
    commit(sibling);
    const row = assess(entry, ctx);
    NodeAssert.equal(row.eligible, false);
    NodeAssert.ok(row.reasons.includes("dirty-including-untracked"));
    NodeAssert.ok(row.reasons.includes("stale-shared-branch"));
    NodeAssert.equal(row.lastCheckoutHead, base);
    NodeFS.writeFileSync(NodePath.join(worktree, "extra"), "untracked");
    NodeAssert.ok(!assess(entry, ctx).reasons.includes("stale-shared-branch"));
    NodeFS.unlinkSync(NodePath.join(worktree, "extra"));
    NodeFS.writeFileSync(NodePath.join(worktree, "file"), "real work");
    NodeAssert.ok(!assess(entry, ctx).reasons.includes("stale-shared-branch"));
    git(worktree, "add", "file");
    NodeAssert.ok(!assess(entry, ctx).reasons.includes("stale-shared-branch"));
  },
);

NodeTest.test("even an identical tree cannot hide a different last checkout commit", (t) => {
  const { ctx, entry, main, git, base } = linkedFixture(t);
  const sibling = NodePath.join(ctx.roots[0], "other");
  git(main, "worktree", "add", "--force", sibling, "task");
  git(sibling, "commit", "--allow-empty", "-m", "different history");
  const row = assess(entry, ctx);
  NodeAssert.ok(row.reasons.includes("checkout-head-mismatch"));
  NodeAssert.equal(row.lastCheckoutHead, base);
  NodeAssert.equal(row.eligible, false);
});

NodeTest.test(
  "operator modes reject implicit, mixed, incomplete and multi-path scopes before inventory",
  () => {
    const head = "a".repeat(40);
    for (const args of [
      ["--archive"],
      ["--archive", "--path", target, "--head", "abc"],
      ["--archive", "--path", target, "--head", head, "--path", target],
      ["--archive", "--path", target, "--head", head, "--remove"],
      ["--retire", "--path", target, "--head", head, "--manifest", "/file"],
      ["--retire", "--path", target, "--head", head, "--owners-notified"],
      ["--remove", "--path", target, "--owners-notified"],
    ])
      NodeAssert.throws(() => main(args), /archive|retirement/i);
  },
);

NodeTest.test(
  "only clean, known, settled, idle and exclusively selected work reaches archival",
  (t) => {
    const { entry, ctx, state, commit, worktree, remote, admin } = linkedFixture(t);
    const head = commit();
    const read = () => assess(entry, ctx);
    NodeAssert.equal(read().archiveEligible, true);
    NodeAssert.equal(read().eligible, false);
    const remove = () =>
      operate(
        entry,
        { mode: "remove" },
        () => ctx,
        () => NodeAssert.fail("never remove unpublished work"),
      );
    NodeAssert.equal(remove().removed, false);
    NodeAssert.equal(
      operate(entry, { mode: "archive", head: "a".repeat(40) }, () => ctx).archive,
      undefined,
    );
    for (const mutate of [
      () => {
        ctx.now = now + 13 * day;
      },
      () => {
        state.threads[0].settledAt = ctx.now - day;
      },
      () => {
        delete state.threads[0].settledAt;
      },
      () => {
        state.threads = [];
      },
      () => {
        state.threads[0].pinned = now;
      },
      () => {
        state.threads.push({ id: "child", parent: "owner", updated: now });
      },
      () => {
        state.runs = [{ id: "owner", status: "running", last: now }];
      },
      () => {
        state.runs = [{ id: "owner", status: "completed", last: ctx.now - day }];
      },
      () => {
        state.leases = [{ path: worktree }];
      },
      () => {
        ctx.processes.paths.push(worktree);
      },
      () => {
        ctx.processes.unreadable.push({ possibleWorktreeRoots: ctx.roots });
      },
      () => {
        ctx.t3[1] = null;
      },
      () => {
        remote.openPrs = [{ head: { sha: head } }];
      },
      () => {
        remote.repo = null;
      },
      () => {
        NodeFS.writeFileSync(NodePath.join(worktree, "untracked"), "mine");
      },
      () => {
        NodeFS.writeFileSync(NodePath.join(admin, "locked"), "owner");
      },
    ]) {
      const saved = structuredClone(state);
      const repo = remote.repo;
      mutate();
      NodeAssert.ok(!read().archiveEligible, String(mutate));
      Object.assign(state, saved);
      ctx.now = now + 21 * day;
      ctx.processes = { paths: [], unreadable: [] };
      ctx.t3[1] = empty();
      remote.repo = repo;
      remote.openPrs = [];
      NodeFS.rmSync(NodePath.join(worktree, "untracked"), { force: true });
      NodeFS.rmSync(NodePath.join(admin, "locked"), { force: true });
    }
  },
);

NodeTest.test(
  "archive is independently recoverable, owner-scoped, verified again, and never an automatic removal",
  (t) => {
    const { entry, ctx, state, git, main, worktree, commit } = linkedFixture(t);
    const head = commit();
    const run = (action) => operate(entry, { head, ...action }, () => ctx);
    const created = run({ mode: "archive" });
    NodeAssert.equal(created.removed, false);
    NodeAssert.ok(created.archive, JSON.stringify(created));
    const { manifest, bundle } = created.archive;
    const record = JSON.parse(NodeFS.readFileSync(manifest));
    NodeAssert.deepEqual(record.boundThreadIds, ["owner"]);
    NodeAssert.equal(record.path, worktree);
    NodeAssert.equal(record.branch, "task");
    NodeAssert.equal(record.head, head);
    NodeAssert.equal(NodeFS.statSync(bundle).mode & 0o777, 0o600);
    const recovered = NodePath.join(ctx.roots[0], "independent");
    git(main, "init", "--bare", recovered);
    git(recovered, ...record.recover.slice(1));
    NodeAssert.equal(git(recovered, "show", head + ":file"), "changed");
    NodeAssert.equal(run({ mode: "remove" }).removed, false);
    NodeAssert.equal(run({ mode: "retire", manifest }).removed, false);
    const retire = () => run({ mode: "retire", manifest, ownersNotified: true });
    state.threads[0].id = "replacement";
    NodeAssert.equal(retire().removed, false);
    state.threads[0].id = "owner";
    const original = NodeFS.readFileSync(bundle);
    NodeFS.truncateSync(bundle, original.length - 1);
    NodeAssert.equal(retire().removed, false);
    NodeFS.writeFileSync(bundle, original);
    NodeFS.writeFileSync(NodePath.join(worktree, "extra"), "new work");
    NodeAssert.equal(retire().removed, false);
    NodeFS.unlinkSync(NodePath.join(worktree, "extra"));
    const result = retire();
    NodeAssert.equal(result.removed, true, JSON.stringify(result));
    NodeAssert.equal(result.basis, "verified-archive-owner-notified");
    NodeAssert.equal(NodeFS.existsSync(worktree), false);
    NodeAssert.equal(git(main, "rev-parse", "refs/heads/task"), head);
    NodeAssert.ok(NodeFS.existsSync(manifest) && NodeFS.existsSync(bundle));
  },
);

NodeTest.test(
  "a fresh check after remote evidence catches activity and branch changes, even at the same head",
  (t) => {
    for (const change of ["dirty", "pinned", "process", "branch", "late-lease"]) {
      const { entry, ctx, state, remote, git, worktree } = linkedFixture(t);
      remote.repo = null;
      let reads = 0,
        called = false;
      const result = operate(
        entry,
        { mode: "remove" },
        () => {
          if (++reads === 2) {
            if (change === "dirty") NodeFS.writeFileSync(NodePath.join(worktree, "mine"), "new");
            if (change === "branch") git(worktree, "switch", "-c", "other");
            if (change === "pinned") state.threads[0].pinned = now;
            if (change === "process") ctx.processes.paths.push(worktree);
          }
          if (reads === 3 && change === "late-lease") state.leases.push({ path: worktree });
          return ctx;
        },
        () => {
          called = true;
        },
      );
      NodeAssert.equal(called, false, change);
      NodeAssert.equal(result.removed, false, change);
      NodeAssert.equal(result.bytes, 0);
    }
  },
);

NodeTest.test(
  "failed and interrupted attempts survive missing Git metadata and cannot be retried as dirty paths",
  (t) => {
    const { entry, ctx, remote, worktree } = linkedFixture(t);
    remote.repo = null;
    const failed = operate(
      entry,
      { mode: "remove" },
      () => ctx,
      () => {
        NodeFS.unlinkSync(NodePath.join(worktree, ".git"));
        throw Object.assign(new Error("private details"), {
          code: "ETIMEDOUT",
          stderr: "secret detail",
        });
      },
    );
    NodeAssert.equal(failed.removed, false);
    NodeAssert.ok(failed.reasons.includes("remove-failed"));
    NodeAssert.equal(failed.error, "remove: timeout");
    NodeAssert.doesNotMatch(JSON.stringify(failed), /secret detail/);
    NodeAssert.equal(failed.pathPresent, true);
    const orphan = { ...entry, orphan: true, unknown: true };
    NodeAssert.ok(assess(orphan, ctx).reasons.includes("partial-removal"));
    NodeFS.writeFileSync(failed.journal, JSON.stringify(failed.attempt) + "\n");
    const interrupted = assess(orphan, ctx);
    NodeAssert.ok(interrupted.reasons.includes("removal-interrupted-or-in-progress"));
    NodeAssert.deepEqual(interrupted.boundThreadIds, ["owner"]);
    NodeAssert.equal(operate(entry, { mode: "remove" }, () => ctx).removed, false);
    NodeFS.renameSync(worktree, worktree + "-retained");
    NodeAssert.equal(missingRemovals([]).find((r) => r.path === worktree).pathPresent, false);
    NodeAssert.ok(!missingRemovals([entry]).some((r) => r.path === worktree));
  },
);

NodeTest.test("removal stays scoped without pruning other registrations", (t) => {
  const { entry, ctx, remote, worktree, git, main, base } = linkedFixture(t);
  remote.repo = null;
  const result = operate(
    entry,
    { mode: "remove" },
    () => ctx,
    (cwd, args) => {
      NodeAssert.ok(!args.includes("prune"));
      NodeAssert.ok(!args.includes("--force"));
      git(cwd, ...args);
    },
  );
  NodeAssert.equal(result.removed, true, JSON.stringify(result));
  NodeAssert.equal(result.pruneError, undefined);
  NodeAssert.deepEqual(result.boundThreadIds, ["owner"]);
  NodeAssert.equal(NodeFS.existsSync(worktree), false);
  NodeAssert.equal(git(main, "rev-parse", "refs/heads/task"), base);
});

NodeTest.test(
  "skip-worktree and assume-unchanged edits and paused operations stay protected",
  (t) => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const { worktree, git } = linkedFixture(t);
      git(worktree, "update-index", flag, "file");
      NodeFS.writeFileSync(NodePath.join(worktree, "file"), "hidden change");
      NodeAssert.ok(localFileReasons(worktree).includes("hidden-index-entries"));
    }
    const { entry, ctx, admin } = linkedFixture(t);
    NodeFS.writeFileSync(NodePath.join(admin, "MERGE_HEAD"), "paused");
    NodeAssert.ok(assess(entry, ctx).reasons.includes("git-operation-in-progress"));
  },
);

NodeTest.test("a detached commit in the worktree HEAD history survives a switch back", (t) => {
  const { entry, ctx, worktree, git, commit } = linkedFixture(t);
  git(worktree, "switch", "--detach");
  commit();
  git(worktree, "switch", "task");
  const row = assess(entry, ctx);
  NodeAssert.ok(row.reasons.includes("reflog-only-commits"), JSON.stringify(row));
  NodeAssert.equal(row.eligible, false);
});

NodeTest.test("process inventory includes the running executable", () => {
  NodeAssert.ok(openFiles(process.pid).includes(NodeFS.realpathSync(process.execPath)));
});

NodeTest.test(
  "a replacement at an eligible path stays untouched between inventory and removal",
  (t) => {
    const { entry, ctx, remote } = linkedFixture(t);
    remote.repo = null;
    const expected = assess(entry, ctx);
    NodeAssert.ok(expected.eligible);
    for (const change of [
      { identity: ["new"] },
      { branch: "changed" },
      { boundThreadIds: ["another"] },
    ]) {
      const result = operate(
        entry,
        { mode: "remove", expected: { ...expected, ...change } },
        () => ctx,
        () => NodeAssert.fail("must keep a different checkout"),
      );
      NodeAssert.ok(result.reasons.includes("checkout-or-owners-changed"));
    }
  },
);

// A checkout whose own .gitignore ignores everything: Git reports no saved file in it.
function outputFolder(t) {
  const fixture = linkedFixture(t);
  const { worktree, git, remote } = fixture;
  NodeFS.writeFileSync(NodePath.join(worktree, ".gitignore"), "*\n");
  git(worktree, "add", "--force", ".gitignore");
  git(worktree, "commit", "-m", "saved output");
  const head = git(worktree, "rev-parse", "HEAD");
  remote.prsByHead.set(head, []);
  const note = NodePath.join(worktree, "node_modules/pkg/notes.md");
  const save = () => {
    NodeFS.mkdirSync(NodePath.dirname(note), { recursive: true });
    NodeFS.writeFileSync(note, "findings");
    NodeAssert.equal(git(worktree, "status", "--porcelain"), "", "Git does not report it");
  };
  return { ...fixture, head, note, save };
}

NodeTest.test(
  "a folder of output Git ignores keeps its notes in both modes, even after a branch switch",
  (t) => {
    for (const change of ["none", "pushed", "switched", "marked", "expired"]) {
      const { ctx, entry, git, admin, head, base, remote, note, save, worktree } = outputFolder(t);
      let reason = "job-folder-kept";
      if (change === "pushed") {
        remote.heads.push({ branch: "task", sha: head });
        remote.available.push(head);
      }
      if (change !== "none" && change !== "pushed") {
        // Its first HEAD entry is the only trace left once another branch is checked out.
        const log = NodePath.join(admin, "logs/HEAD");
        const made = `${"0".repeat(40)} ${head} T <t@example.invalid> ${Math.floor(now / 1000)} +0000\t\n`;
        git(worktree, "switch", "-c", "other", base);
        if (change === "switched")
          NodeFS.writeFileSync(
            log,
            made + NodeFS.readFileSync(log, "utf8").split("\n").at(-2) + "\n",
          );
        else {
          // What is left after reflog expiry no longer starts at the worktree's creation.
          NodeFS.writeFileSync(log, NodeFS.readFileSync(log, "utf8").split("\n").at(-2) + "\n");
          if (change === "marked") NodeFS.writeFileSync(NodePath.join(admin, "saved-output"), "");
          else reason = "origin-unknown";
        }
        NodeFS.writeFileSync(
          NodePath.join(worktree, "..", "main", ".git", "info", "exclude"),
          "node_modules\n",
        );
      }
      save();
      ctx.now = Date.now() + 30 * day;
      ctx.t3[0].threads[0].settledAt = now;
      const row = assess(entry, ctx);
      NodeAssert.ok(row.reasons.includes(reason), `${change}: ${JSON.stringify(row)}`);
      NodeAssert.equal(operate(entry, { mode: "remove" }, () => ctx).removed, false, change);
      NodeAssert.deepEqual(assessCaches(entry, ctx, ctx.roots).reasons, [reason], change);
      const cache = NodePath.join(worktree, "node_modules");
      NodeAssert.deepEqual(
        removeCachesChecked(entry, [cache], () => ctx, ctx.roots).removedCaches,
        [],
        change,
      );
      NodeAssert.equal(NodeFS.readFileSync(note, "utf8"), "findings", change);
    }
  },
);

NodeTest.test("only patterns which ignore everything make an output folder", (t) => {
  const { worktree, git } = linkedFixture(t);
  for (const [text, expected] of [
    ["*\n", true],
    ["/*\n!keep\n", true],
    ["**/*\n", true],
    ["a\n** \n", true],
    ["*.log\nnode_modules/\n", false],
    ["# *\n", false],
  ]) {
    NodeFS.writeFileSync(NodePath.join(worktree, ".gitignore"), text);
    git(worktree, "add", "--force", ".gitignore");
    git(worktree, "commit", "-m", "ignore");
    // An edit in the working tree must not change what the commit says.
    NodeFS.writeFileSync(NodePath.join(worktree, ".gitignore"), expected ? "none\n" : "*\n");
    NodeAssert.equal(ignoresEverything(worktree, "HEAD"), expected, JSON.stringify(text));
  }
});

NodeTest.test("a finished-job extension skips the recent-thread hold and nothing else", (t) => {
  const { ctx, state, entry, worktree, head, note, save } = outputFolder(t);
  Object.assign(state.threads[0], {
    branch: "task",
    updated: ctx.now - 1000,
    settledAt: undefined,
  });
  NodeAssert.ok(assess(entry, ctx).reasons.includes("unsettled-thread-active-within-24-hours"));
  state.automation = new Map([["owner", { path: worktree, branch: "task" }]]);
  ctx.automation = {};
  NodeAssert.deepEqual(
    assess(entry, ctx).reasons,
    ["automation-head-not-on-live-default"],
    "the extension must vouch for a generated commit",
  );
  ctx.automation = { disposableHead: (path, commit) => path === worktree && commit === head };
  NodeAssert.deepEqual(
    [assess(entry, ctx).eligible, assess(entry, ctx).basis],
    [true, "no-commits-of-its-own"],
  );
  save();
  NodeAssert.ok(assess(entry, ctx).reasons.includes("automation-not-disposable"));
  NodeFS.rmSync(NodePath.join(worktree, "node_modules"), { recursive: true });
  NodeAssert.equal(NodeFS.existsSync(note), false);
  for (const [mutate, undo] of [
    [
      () => {
        state.threads[0].pinned = now;
      },
      () => {
        delete state.threads[0].pinned;
      },
    ],
    [
      () => {
        state.leases = [{ path: worktree }];
      },
      () => {
        state.leases = [];
      },
    ],
    [
      () => {
        state.threads.push({ id: "second", cwd: worktree, updated: now });
      },
      () => {
        state.threads.pop();
      },
    ],
    [
      () => {
        state.runs = [{ id: "owner", status: "running", last: now }];
      },
      () => {
        state.runs = [];
      },
    ],
    [
      () => {
        state.automation = new Map();
      },
      () => {},
    ],
  ]) {
    mutate();
    NodeAssert.equal(assess(entry, ctx).eligible, false, String(mutate));
    undo();
  }
});
