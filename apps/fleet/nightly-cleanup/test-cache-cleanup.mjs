import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as cleanup from "./cleanup.mjs";
import { allowedCachePath, inspectCache, removeCache } from "./cache-cleanup.mjs";

const DAY = 24 * 60 * 60 * 1000;
function fixture(t) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cleanup-cache-test-"));
  t.after(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const root = NodePath.join(directory, "worktrees");
  const main = NodePath.join(directory, "main");
  const target = NodePath.join(root, "task");
  NodeFS.mkdirSync(main);
  NodeFS.mkdirSync(root);
  const git = (cwd, ...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git(main, "init", "--initial-branch=main");
  NodeFS.writeFileSync(
    NodePath.join(main, ".gitignore"),
    "node_modules/\n.turbo/\n.next/\n.scratch/\n.env*\n",
  );
  NodeFS.writeFileSync(NodePath.join(main, "source.txt"), "source to preserve\n");
  git(main, "add", ".");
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
  git(main, "worktree", "add", "-b", "task", target);
  const write = (relative, value = "rebuildable\n") => {
    const file = NodePath.join(target, relative);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, value);
    return file;
  };
  const context = () => ({
    now: Date.now() + 2 * DAY,
    t3: [
      { threads: [], runs: [], leases: [], launches: [] },
      { threads: [], runs: [], leases: [], launches: [] },
    ],
    processes: { paths: [], unreadable: [] },
  });
  return { root, main, target, git, write, context };
}

NodeTest.test(
  "cache report and exact cleanup preserve ignored evidence, env, dirty source, refs, and Git metadata",
  (t) => {
    const f = fixture(t);
    const cache = f.write("node_modules/example/index.js");
    f.write(".turbo/cache/result");
    f.write("apps/web/.next/cache/data");
    const evidence = f.write(".scratch/proof.txt", "keep proof\n");
    const env = f.write(".env.local", "test fixture, not a credential\n");
    const source = f.write("source.txt", "dirty source to keep\n");
    const head = f.git(f.target, "rev-parse", "HEAD");
    const refs = f.git(f.target, "show-ref");
    const before = NodeFS.readFileSync(NodePath.join(f.target, ".git"));
    NodeAssert.equal(typeof cleanup.assessCaches, "function");
    const report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
    NodeAssert.equal(report.classification, "reclaimable");
    NodeAssert.equal(report.caches.length, 3);
    NodeAssert.ok(report.bytes > 0);
    NodeAssert.equal(NodeFS.existsSync(cache), true, "report must remain read-only");
    const result = cleanup.removeCachesChecked(
      { path: f.target },
      [NodePath.join(f.target, "node_modules")],
      f.context,
      f.root,
    );
    NodeAssert.equal(result.removedCaches.length, 1);
    NodeAssert.equal(NodeFS.existsSync(cache), false);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(f.target, ".turbo/cache/result")),
      true,
      "only exact selection removed",
    );
    for (const file of [evidence, env, source]) NodeAssert.equal(NodeFS.existsSync(file), true);
    NodeAssert.deepEqual(NodeFS.readFileSync(NodePath.join(f.target, ".git")), before);
    NodeAssert.equal(f.git(f.target, "rev-parse", "HEAD"), head);
    NodeAssert.equal(f.git(f.target, "show-ref"), refs);
    NodeAssert.ok(f.git(f.target, "status", "--porcelain").includes("source.txt"));
  },
);

NodeTest.test(
  "standard interior package symlinks are unlinked without following destinations",
  (t) => {
    const f = fixture(t);
    const external = NodePath.join(f.main, "external");
    NodeFS.mkdirSync(external);
    NodeFS.writeFileSync(NodePath.join(external, "precious"), "keep outside cache\n");
    f.write("node_modules/.pnpm/pkg/index.js");
    NodeFS.symlinkSync(".pnpm/pkg", NodePath.join(f.target, "node_modules/pkg"));
    NodeFS.symlinkSync(external, NodePath.join(f.target, "node_modules/outside"));
    NodeFS.symlinkSync("missing-package", NodePath.join(f.target, "node_modules/broken"));
    const report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
    NodeAssert.equal(report.caches[0].symlinks, 3);
    const result = cleanup.removeCachesChecked(
      { path: f.target },
      [NodePath.join(f.target, "node_modules")],
      f.context,
      f.root,
    );
    NodeAssert.equal(result.removedCaches.length, 1);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.target, "node_modules")), false);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(external, "precious"), "utf8"),
      "keep outside cache\n",
    );
  },
);

NodeTest.test("target and ancestor symlinks never permit cache deletion", (t) => {
  const f = fixture(t);
  const external = NodePath.join(f.main, "external");
  NodeFS.mkdirSync(external);
  NodeFS.writeFileSync(NodePath.join(external, "precious"), "keep\n");
  NodeFS.symlinkSync(external, NodePath.join(f.target, "node_modules"));
  NodeFS.mkdirSync(NodePath.join(f.target, "apps/web"), { recursive: true });
  NodeFS.symlinkSync(external, NodePath.join(f.target, "apps/web/.next"));
  const rootLink = NodePath.join(f.root, "alias");
  NodeFS.symlinkSync(f.target, rootLink);
  const report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
  NodeAssert.equal(report.classification, "retained-data");
  NodeAssert.ok(
    report.caches.every((row) => row.reasons.includes("cache-path-or-ancestor-symlink")),
  );
  NodeAssert.equal(
    cleanup.assessCaches({ path: rootLink }, f.context(), f.root).classification,
    "active-or-protected",
  );
  const result = cleanup.removeCachesChecked(
    { path: f.target },
    [NodePath.join(f.target, "node_modules")],
    f.context,
    f.root,
  );
  NodeAssert.equal(result.removedCaches.length, 0);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(external, "precious"), "utf8"), "keep\n");
});

NodeTest.test(
  "env, credential and Git metadata files retain only their affected cache targets",
  (t) => {
    for (const name of [".env.local", ".env-production", ".ENV", "service.key", ".npmrc", ".git"]) {
      const f = fixture(t);
      const file = f.write(`node_modules/pkg/${name}`, "preserve\n");
      f.write(".turbo/rebuildable");
      const report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
      NodeAssert.equal(report.classification, "reclaimable");
      const cache = report.caches.find((row) => row.path.endsWith("/node_modules"));
      NodeAssert.ok(cache.reasons.includes("cache-contains-env-secret-or-git-metadata"), name);
      const result = cleanup.removeCachesChecked(
        { path: f.target },
        [NodePath.join(f.target, "node_modules")],
        f.context,
        f.root,
      );
      NodeAssert.equal(result.removedCaches.length, 0);
      NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "preserve\n");
    }
  },
);

NodeTest.test(
  "unignored cache directories, tracked files and staged deletions are preserved",
  (t) => {
    const f = fixture(t);
    const file = f.write("node_modules/pkg/file");
    f.git(f.target, "add", "--force", "node_modules/pkg/file");
    f.git(
      f.target,
      "-c",
      "user.name=Cleanup test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Tracked file in cache",
    );
    const cache = NodePath.join(f.target, "node_modules");
    NodeAssert.ok(
      inspectCache(f.target, cache, f.git).reasons.includes("cache-contains-tracked-files"),
    );
    f.git(f.target, "rm", "--cached", "node_modules/pkg/file");
    NodeAssert.ok(
      inspectCache(f.target, cache, f.git).reasons.includes("cache-contains-tracked-files"),
    );
    NodeAssert.equal(NodeFS.existsSync(file), true);
    f.write("packages/not-ignored/.turbo/data");
    NodeFS.writeFileSync(NodePath.join(f.target, ".gitignore"), "node_modules/\n");
    const unignored = NodePath.join(f.target, "packages/not-ignored/.turbo");
    NodeAssert.ok(
      inspectCache(f.target, unignored, f.git).reasons.includes("cache-directory-not-ignored"),
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(unignored, "data")), true);
  },
);

NodeTest.test(
  "nested registered worktrees and repositories retain their cache and registration",
  (t) => {
    const f = fixture(t);
    f.write("node_modules/cache");
    const nested = NodePath.join(f.target, "node_modules/nested");
    f.git(f.main, "worktree", "add", "-b", "nested", nested);
    let report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
    NodeAssert.ok(report.caches[0].reasons.includes("cache-nested-git-or-worktree"));
    const result = cleanup.removeCachesChecked(
      { path: f.target },
      [NodePath.join(f.target, "node_modules")],
      f.context,
      f.root,
    );
    NodeAssert.equal(result.removedCaches.length, 0);
    NodeAssert.ok(f.git(f.main, "worktree", "list", "--porcelain").includes(nested));
    const packageRoot = NodePath.join(f.target, "packages/nested");
    NodeFS.mkdirSync(packageRoot, { recursive: true });
    f.git(packageRoot, "init");
    f.write("packages/nested/.turbo/build");
    report = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
    NodeAssert.ok(
      report.caches
        .find((row) => row.path.endsWith("packages/nested/.turbo"))
        .reasons.includes("cache-nested-git-or-worktree"),
    );
  },
);

NodeTest.test(
  "hardlinked file allocation is reported separately, never promised as reclaimed",
  (t) => {
    const f = fixture(t);
    const shared = NodePath.join(f.main, "shared");
    NodeFS.writeFileSync(shared, Buffer.alloc(8192, 1));
    f.write("node_modules/own", Buffer.alloc(4096, 2));
    NodeFS.linkSync(shared, NodePath.join(f.target, "node_modules/shared"));
    const cache = NodePath.join(f.target, "node_modules");
    const report = inspectCache(f.target, cache, f.git);
    NodeAssert.equal(report.sharedHardlinkBytes, NodeFS.statSync(shared).blocks * 512);
    NodeAssert.equal(report.apparentBytes, 12288);
    const result = cleanup.removeCachesChecked({ path: f.target }, [cache], f.context, f.root);
    NodeAssert.equal(result.removedCaches.length, 1);
    NodeAssert.equal(NodeFS.statSync(shared).nlink, 1);
    NodeAssert.equal(NodeFS.readFileSync(shared).length, 8192);
  },
);

NodeTest.test(
  "active, queued, held, pinned, leased, process, unknown and locked states block cache cleanup",
  (t) => {
    const f = fixture(t);
    const file = f.write("node_modules/pkg/file");
    const old = new Date(f.context().now - 2 * DAY).toISOString();
    const cases = [
      [
        "active-or-queued-thread-or-descendant",
        (c) => {
          c.t3[0].threads = [
            { id: "parent", cwd: f.target, updated: old },
            { id: "child", parent: "parent", updated: old },
          ];
          c.t3[0].runs = [{ id: "child", status: "queued" }];
        },
      ],
      [
        "active-or-queued-thread-or-descendant",
        (c) => {
          c.t3[0].threads = [{ id: "thread", cwd: f.target, updated: old }];
          c.t3[0].runs = [{ id: "thread", status: "completed", held: true }];
        },
      ],
      [
        "active-or-queued-thread-or-descendant",
        (c) => {
          c.t3[0].threads = [{ id: "thread", cwd: f.target, updated: old }];
          c.t3[0].runs = [{ id: "thread", status: "unknown-new-status" }];
        },
      ],
      [
        "pinned-thread",
        (c) => {
          c.t3[0].threads = [{ id: "thread", cwd: f.target, updated: old, pinned: "yes" }];
        },
      ],
      [
        "pool-lease-owned",
        (c) => {
          c.t3[0].leases = [{ path: f.target }];
        },
      ],
      [
        "process-working-directory",
        (c) => {
          c.processes.paths = [NodePath.join(f.target, "node_modules")];
        },
      ],
      [
        "process-visibility-incomplete",
        (c) => {
          c.processes.unreadable = [{ classification: "unknown", possibleWorktreeRoots: [f.root] }];
        },
      ],
      [
        "process-visibility-incomplete",
        (c) => {
          delete c.processes.unreadable;
        },
      ],
      [
        "t3-metadata-unavailable",
        (c) => {
          c.t3 = null;
        },
      ],
      [
        "t3-metadata-unavailable",
        (c) => {
          c.t3[1] = null;
        },
      ],
      [
        "active-or-queued-thread-or-descendant",
        (c) => {
          // A thread on the second server can work in a worktree under the first's root.
          c.t3[1].threads = [{ id: "stock", cwd: f.target, updated: old }];
          c.t3[1].runs = [{ id: "stock", status: "running" }];
        },
      ],
      [
        "thread-launch-in-progress",
        (c) => {
          c.t3[1].launches = [{ id: "new", status: "pending", cwd: f.target }];
        },
      ],
      [
        "thread-activity-time-unknown",
        (c) => {
          c.t3[0].threads = [{ id: "thread", cwd: f.target }];
        },
      ],
      [
        "thread-touched-within-24-hours",
        (c) => {
          c.t3[0].threads = [
            { id: "thread", cwd: f.target, updated: new Date(c.now - 1000).toISOString() },
          ];
        },
      ],
    ];
    for (const [reason, change] of cases) {
      const getContext = () => {
        const c = f.context();
        change(c);
        return c;
      };
      const result = cleanup.removeCachesChecked(
        { path: f.target },
        [NodePath.join(f.target, "node_modules")],
        getContext,
        f.root,
      );
      NodeAssert.equal(result.classification, "active-or-protected", reason);
      NodeAssert.ok(result.reasons.includes(reason), `${reason}: ${result.reasons}`);
      NodeAssert.equal(result.removedCaches.length, 0);
      NodeAssert.equal(NodeFS.existsSync(file), true);
    }
    f.git(f.main, "worktree", "lock", f.target);
    const locked = cleanup.assessCaches({ path: f.target }, f.context(), f.root);
    NodeAssert.ok(locked.reasons.includes("locked"));
    NodeAssert.equal(NodeFS.existsSync(file), true);
  },
);

NodeTest.test(
  "24-hour safeguard covers files, worktree directories and Git metadata across all worktrees",
  (t) => {
    const f = fixture(t);
    f.write("node_modules/pkg/file");
    const getContext = () => ({ ...f.context(), now: Date.now() });
    NodeAssert.ok(
      cleanup
        .assessCaches({ path: f.target }, getContext(), f.root)
        .reasons.includes("files-or-git-metadata-touched-within-24-hours"),
    );
    const recent = new Date(f.context().now - 1000);
    for (const file of ["source.txt", "node_modules/pkg/file"]) {
      NodeFS.utimesSync(NodePath.join(f.target, file), recent, recent);
      NodeAssert.equal(
        cleanup.assessCaches({ path: f.target }, f.context(), f.root).classification,
        "active-or-protected",
      );
      NodeFS.utimesSync(NodePath.join(f.target, file), new Date(), new Date());
    }
    const gitDir = f.git(f.target, "rev-parse", "--absolute-git-dir");
    NodeFS.utimesSync(NodePath.join(gitDir, "HEAD"), recent, recent);
    NodeAssert.ok(
      cleanup
        .assessCaches({ path: f.target }, f.context(), f.root)
        .reasons.includes("files-or-git-metadata-touched-within-24-hours"),
    );
  },
);

NodeTest.test(
  "runtime is reread immediately before mutation and before every selected cache",
  (t) => {
    const f = fixture(t);
    f.write("node_modules/pkg/file");
    f.write(".turbo/cache");
    const paths = ["node_modules", ".turbo"].map((name) => NodePath.join(f.target, name));
    let checks = 0;
    const result = cleanup.removeCachesChecked(
      { path: f.target },
      paths,
      () => {
        const c = f.context();
        if (++checks >= 3) c.t3[0].leases = [{ path: f.target }];
        return c;
      },
      f.root,
    );
    NodeAssert.equal(checks, 3);
    NodeAssert.equal(result.removedCaches.length, 1);
    NodeAssert.equal(NodeFS.existsSync(paths[0]), false);
    NodeAssert.equal(NodeFS.existsSync(paths[1]), true);

    const blocked = cleanup.removeCachesChecked(
      { path: f.target },
      [paths[1]],
      () => {
        const c = f.context();
        if (++checks >= 5) c.processes.paths = [f.target];
        return c;
      },
      f.root,
    );
    NodeAssert.equal(blocked.removedCaches.length, 0);
    NodeAssert.ok(blocked.cacheRemovals[0].reasons.includes("process-working-directory"));
    NodeAssert.equal(NodeFS.existsSync(paths[1]), true);
  },
);

NodeTest.test(
  "multiple exact cache selections remove independently and never remove the worktree",
  (t) => {
    const f = fixture(t);
    f.write("node_modules/pkg/file");
    f.write(".turbo/cache");
    const paths = ["node_modules", ".turbo"].map((name) => NodePath.join(f.target, name));
    const result = cleanup.removeCachesChecked({ path: f.target }, paths, f.context, f.root);
    NodeAssert.equal(result.removedCaches.length, 2);
    NodeAssert.equal(NodeFS.existsSync(f.target), true);
    NodeAssert.ok(f.git(f.main, "worktree", "list", "--porcelain").includes(f.target));
  },
);

NodeTest.test(
  "deletion refuses manifest changes and preserves external symlink destinations",
  (t) => {
    const f = fixture(t);
    const file = f.write("node_modules/pkg/file");
    const cache = NodePath.join(f.target, "node_modules");
    const external = NodePath.join(f.main, "precious");
    NodeFS.writeFileSync(external, "keep\n");
    const result = removeCache(f.target, cache, f.git, () => {
      NodeFS.unlinkSync(file);
      NodeFS.symlinkSync(external, file);
      return [];
    });
    NodeAssert.equal(result.removed, false);
    NodeAssert.equal(NodeFS.existsSync(file), true);
    NodeAssert.equal(NodeFS.readFileSync(external, "utf8"), "keep\n");
  },
);

NodeTest.test("newly tracked cache files are retained after the final runtime check", (t) => {
  const f = fixture(t);
  const file = f.write("node_modules/pkg/file");
  const cache = NodePath.join(f.target, "node_modules");
  const result = removeCache(f.target, cache, f.git, () => {
    f.git(f.target, "add", "--force", "node_modules/pkg/file");
    return [];
  });
  NodeAssert.equal(result.removed, false);
  NodeAssert.equal(NodeFS.existsSync(file), true);
});

NodeTest.test("invalid selections and non-worktree roots fail closed before mutation", (t) => {
  const f = fixture(t);
  const file = f.write("node_modules/pkg/file");
  for (const relative of [
    ".",
    ".scratch",
    ".env.local",
    "dist",
    ".next/cache",
    "test-results",
    "arbitrary/node_modules",
    "apps/web/../../node_modules",
  ]) {
    const exact = f.target + "/" + relative;
    NodeAssert.equal(allowedCachePath(f.target, exact), false, relative);
    NodeAssert.throws(() =>
      cleanup.removeCachesChecked({ path: f.target }, [exact], f.context, f.root),
    );
  }
  NodeAssert.equal(cleanup.assessCaches({ path: f.root }, f.context(), f.root).eligible, false);
  NodeAssert.equal(
    cleanup.assessCaches({ path: f.main }, f.context(), NodePath.dirname(f.main)).eligible,
    false,
  );
  NodeAssert.equal(
    cleanup.assessCaches({ path: f.target, unknown: true }, f.context(), f.root).eligible,
    false,
  );
  NodeAssert.equal(NodeFS.existsSync(file), true);
});

NodeTest.test("CLI rejects ambiguous mutations before reading live host inventory", () => {
  for (const args of [
    ["--cache-only", "--remove"],
    ["--cache-only", "--remove", "--path", "/tmp/task"],
    ["--cache-path", "/tmp/task/node_modules"],
    ["--cache-only", "--remove", "--path", "/tmp/task", "--cache-path", "/tmp/task/.scratch"],
    ["--cache-only", "--remove", "--path", "/tmp/task", "--cache-path", "/tmp/other/node_modules"],
  ])
    NodeAssert.throws(() => cleanup.main(args));
});

NodeTest.test("CLI help describes the frozen interface without accessing live inventory", () => {
  const script = NodeURL.fileURLToPath(new URL("./cleanup.mjs", import.meta.url));
  const help = NodeChildProcess.execFileSync(process.execPath, [script, "--help"], {
    encoding: "utf8",
  });
  NodeAssert.ok(
    help.includes("--cache-only --remove --path EXACT_WORKTREE --cache-path EXACT_CACHE"),
  );
  NodeAssert.ok(help.includes("24 hours idle"));
  NodeAssert.ok(help.includes("active-or-protected, retained-data, reclaimable"));
  NodeAssert.ok(help.includes("No dist, test-results, .vercel, or artifacts."));
});

NodeTest.test(
  "summary bounds stdout while retaining exact candidate path samples and aggregate bytes",
  () => {
    const results = Array.from({ length: 300 }, (_, index) => ({
      path: `/tasks/task-${index}`,
      eligible: true,
      bytes: 100,
      caches: [
        { path: `/tasks/task-${index}/node_modules`, classification: "reclaimable", bytes: 100 },
      ],
    }));
    const report = {
      mode: "cache-report",
      scanned: 300,
      estimatedCandidateBytes: 30000,
      processVisibility: {
        unreadable: Array.from({ length: 100 }, () => ({ classification: "unknown" })),
      },
      results,
    };
    const summary = cleanup.summarize(report);
    NodeAssert.equal(summary.results, undefined);
    NodeAssert.equal(summary.candidateSample.length, 20);
    NodeAssert.equal(summary.candidateSample[0].cachePath, "/tasks/task-0/node_modules");
    NodeAssert.equal(summary.candidatesOmitted, 280);
    NodeAssert.equal(summary.estimatedCandidateBytes, 30000);
    NodeAssert.equal(summary.processVisibility.unknownCount, 100);
    NodeAssert.ok(JSON.stringify(summary).length < 5000);
    const whole = cleanup.summarize({ ...report, mode: "report" });
    NodeAssert.equal(whole.candidateSample[0].path, "/tasks/task-0");
  },
);

function storeLink(f, relative, value = "third-party fixture, not a credential\n") {
  // Model pnpm's content-addressable store: the cache entry is one more hard link to it.
  const store = NodePath.join(f.main, "store", relative.replaceAll("/", "_"));
  NodeFS.mkdirSync(NodePath.dirname(store), { recursive: true });
  NodeFS.writeFileSync(store, value);
  const file = NodePath.join(f.target, relative);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.linkSync(store, file);
  return { file, store, value };
}

NodeTest.test(
  "store-linked package fixtures inside the pnpm virtual store do not block node_modules",
  (t) => {
    const f = fixture(t);
    const links = [
      "node_modules/.pnpm/ssh2@1.17.0/node_modules/ssh2/test/fixtures/id_rsa",
      "node_modules/.pnpm/ssh2@1.17.0/node_modules/ssh2/test/fixtures/https_key.pem",
      "node_modules/.pnpm/firecrawl@4.30.1/node_modules/firecrawl/.env.example",
      "node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/.env-example",
      "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/fixtures/.ssh/id_ed25519",
    ].map((relative) => storeLink(f, relative));
    f.write("node_modules/.pnpm/ssh2@1.17.0/node_modules/ssh2/lib/index.js");
    NodeFS.symlinkSync(
      ".pnpm/ssh2@1.17.0/node_modules/ssh2",
      NodePath.join(f.target, "node_modules/ssh2"),
    );
    const cache = NodePath.join(f.target, "node_modules");
    const report = inspectCache(f.target, cache, f.git);
    NodeAssert.equal(report.classification, "reclaimable", String(report.reasons));
    // Five protected files plus the protected `.ssh` directory.
    NodeAssert.equal(report.storeLinkedProtectedEntries, 6);
    const result = cleanup.removeCachesChecked({ path: f.target }, [cache], f.context, f.root);
    NodeAssert.equal(result.removedCaches.length, 1, JSON.stringify(result.cacheRemovals));
    NodeAssert.equal(NodeFS.existsSync(cache), false);
    for (const { store, value } of links) {
      NodeAssert.equal(NodeFS.readFileSync(store, "utf8"), value, "store copy survives");
      NodeAssert.equal(NodeFS.statSync(store).nlink, 1);
    }
  },
);

NodeTest.test(
  "protected names stay blocking unless they are store-linked files inside a pnpm package",
  (t) => {
    const blocked = [
      // Single-link file: no other copy of the bytes exists.
      (f) => f.write("node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/.env.local", "unique\n"),
      // Outside a package directory, even when hard-linked.
      (f) => storeLink(f, "node_modules/.pnpm/.env").file,
      (f) => storeLink(f, "node_modules/.pnpm/pkg@1.0.0/.env").file,
      (f) => storeLink(f, "node_modules/.pnpm/pkg@1.0.0/node_modules/.env").file,
      (f) => storeLink(f, "node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/.env").file,
      (f) => storeLink(f, "node_modules/.pnpm/node_modules/pkg/.env").file,
      (f) => storeLink(f, "node_modules/pkg/id_rsa").file,
      (f) => storeLink(f, "apps/web/node_modules/pkg/.npmrc").file,
      // Only node_modules has a package store layout.
      (f) => storeLink(f, ".turbo/.pnpm/pkg@1.0.0/node_modules/pkg/id_rsa").file,
      // Git metadata, even hard-linked.
      (f) => storeLink(f, "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/.git").file,
      // A credential-shaped symlink is never unlinked by name exemption.
      (f) => {
        const outside = NodePath.join(f.main, "id_rsa");
        NodeFS.writeFileSync(outside, "outside the cache\n");
        const link = NodePath.join(
          f.target,
          "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/id_rsa",
        );
        NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
        NodeFS.symlinkSync(outside, link);
        return outside;
      },
      // A protected directory may hold only store-linked files.
      (f) => {
        storeLink(f, "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/.ssh/id_rsa");
        return f.write("node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/.ssh/config", "unique\n");
      },
      (f) => {
        const outside = NodePath.join(f.main, "known_hosts");
        NodeFS.writeFileSync(outside, "outside the cache\n");
        const link = NodePath.join(
          f.target,
          "node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/.aws/known_hosts",
        );
        NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
        NodeFS.symlinkSync(outside, link);
        return outside;
      },
    ];
    for (const [index, make] of blocked.entries()) {
      const f = fixture(t);
      const kept = make(f);
      const before = NodeFS.readFileSync(kept);
      const cache = cachePathFor(f, kept);
      const report = inspectCache(f.target, cache, f.git);
      NodeAssert.equal(report.classification, "retained-data", `case ${index}`);
      NodeAssert.ok(
        report.reasons.includes("cache-contains-env-secret-or-git-metadata"),
        `case ${index}: ${report.reasons}`,
      );
      const result = cleanup.removeCachesChecked({ path: f.target }, [cache], f.context, f.root);
      NodeAssert.equal(result.removedCaches.length, 0, `case ${index}`);
      NodeAssert.deepEqual(NodeFS.readFileSync(kept), before, `case ${index}`);
    }
  },
);

function cachePathFor(f, file) {
  const relative = NodePath.relative(f.target, file);
  if (relative.startsWith("..")) return NodePath.join(f.target, "node_modules");
  const parts = relative.split(NodePath.sep);
  const index = parts.findIndex((part) => ["node_modules", ".turbo", ".next"].includes(part));
  return NodePath.join(f.target, ...parts.slice(0, index + 1));
}

NodeTest.test("a store-linked fixture that loses its other link before unlink is retained", (t) => {
  const f = fixture(t);
  const { file, store, value } = storeLink(
    f,
    "node_modules/.pnpm/ssh2@1.17.0/node_modules/ssh2/id_rsa",
  );
  const cache = NodePath.join(f.target, "node_modules");
  const result = removeCache(f.target, cache, f.git, () => {
    NodeFS.unlinkSync(store);
    return [];
  });
  NodeAssert.equal(result.removed, false);
  NodeAssert.equal(result.partial, false);
  NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), value, "now the only copy, so it stays");
});

NodeTest.test(
  "reclaimable and retained cache rows both expose the store-linked protected count",
  (t) => {
    const f = fixture(t);
    f.write(".turbo/cache");
    const turbo = inspectCache(f.target, NodePath.join(f.target, ".turbo"), f.git);
    NodeAssert.equal(turbo.storeLinkedProtectedEntries, 0);
    f.write("node_modules/pkg/.env.local");
    const kept = inspectCache(f.target, NodePath.join(f.target, "node_modules"), f.git);
    NodeAssert.equal(kept.storeLinkedProtectedEntries, 0);
    NodeAssert.equal(kept.sizeUnknown, true);
  },
);

NodeTest.test("two links in the same cache cannot stand in for a protected fixture backup", (t) => {
  const f = fixture(t);
  const cache = NodePath.join(f.target, "node_modules");
  const { store, file } = storeLink(f, "node_modules/.pnpm/a@1/node_modules/a/example.pem");
  NodeFS.linkSync(file, NodePath.join(cache, "second-name"));
  NodeFS.unlinkSync(store);
  NodeAssert.equal(inspectCache(f.target, cache, f.git).classification, "retained-data");
  NodeAssert.ok(NodeFS.existsSync(file));
});

NodeTest.test("removing duplicate package hard links retains the outside copy", (t) => {
  const f = fixture(t);
  const cache = NodePath.join(f.target, "node_modules");
  for (const name of ["example.pem", "index.js"]) {
    const { file } = storeLink(f, "node_modules/.pnpm/a@1/node_modules/a/" + name);
    NodeFS.linkSync(file, NodePath.join(cache, "second-" + name + ".copy"));
  }
  const result = removeCache(f.target, cache, f.git, () => []);
  NodeAssert.equal(result.removed, true);
  NodeAssert.equal(NodeFS.readdirSync(NodePath.join(f.main, "store")).length, 2);
});
