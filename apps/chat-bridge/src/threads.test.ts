// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "vite-plus/test";

import type { T3Tools } from "./t3Client.ts";
import { readOnlyBaseRef, T3Threads } from "./threads.ts";

interface Item {
  readonly itemId: string;
  readonly type: string;
  readonly runId: string;
  readonly text: string;
}

/**
 * `t3_thread_read` paged as T3 0.1.13 and later page it: with no position it
 * returns only the newest page, and with `afterPosition` it reads forward.
 */
function pagedT3(all: ReadonlyArray<Item>): T3Tools {
  const rows = all.map((item, position) => ({ position, ...item }));
  return {
    upload: async () => {},
    call: async <T>(tool: string, args: Record<string, unknown>): Promise<T> => {
      assert.strictEqual(tool, "t3_thread_read");
      const thread = { projectId: "p", worktreePath: null, title: "t", itemCount: rows.length };
      if (args.itemId !== undefined) {
        return { thread, items: rows.filter((row) => row.itemId === args.itemId) } as T;
      }
      const limit = Number(args.limit);
      if (typeof args.afterPosition !== "number") {
        return { thread, items: rows.slice(-limit), nextPosition: null, hasMore: false } as T;
      }
      const after = args.afterPosition;
      const items = rows.filter((row) => row.position > after).slice(0, limit);
      const last = items.at(-1)?.position ?? null;
      return {
        thread,
        items,
        nextPosition: last,
        hasMore: last !== null && last < rows.length - 1,
      } as T;
    },
  };
}

const message = (index: number, runId: string): Item => ({
  itemId: `item-${index}`,
  type: "assistant_message",
  runId,
  text: `text ${index}`,
});

it("finds a run's answer that is more than one page before the thread's end", async () => {
  const items = [
    message(0, "run-1"),
    ...Array.from({ length: 150 }, (_, i) => message(i + 1, "run-2")),
  ];
  const threads = new T3Threads(pagedT3(items));

  assert.strictEqual(await threads.finalAnswer("thread", "run-1"), "text 0");
  assert.strictEqual(await threads.finalAnswer("thread", "run-2"), "text 150");
});

it("reads a short thread's activity from its first item", async () => {
  const items = Array.from({ length: 5 }, (_, i) => message(i, "run-1"));
  const threads = new T3Threads(pagedT3(items));

  const read = await threads.activity("thread", undefined);

  assert.deepStrictEqual(
    read.items.map((item) => item.position),
    [0, 1, 2, 3, 4],
  );
  assert.strictEqual(read.lastPosition, 4);
});

it("runs a thread's calls on the linked machine it was started on", async () => {
  const calls: Array<{ tool: string; environmentId: string | undefined }> = [];
  const t3: T3Tools = {
    upload: async () => {},
    call: async <T>(
      tool: string,
      _args: Record<string, unknown>,
      options?: { environmentId?: string | undefined },
    ): Promise<T> => {
      calls.push({ tool, environmentId: options?.environmentId });
      if (tool === "t3_thread_launch") return { threadId: "remote", runId: "run-1" } as T;
      if (tool === "t3_thread_list") return { threads: [], nextCursor: null } as T;
      return { runId: "run-1", status: "completed", timedOut: false } as T;
    },
  };
  const machines = new Map<string, string>();
  const threads = new T3Threads(t3, {}, () => {}, {
    threadEnvironment: (threadId: string) => machines.get(threadId),
    setThreadEnvironment: (threadId: string, environmentId: string) =>
      void machines.set(threadId, environmentId),
    threadEnvironments: () => [...new Set(machines.values())],
  });

  const start = { title: "t", text: "hi", attachments: [], requestId: "r" };
  await threads.start({ ...start, projectId: "p", environmentId: "sprite-1" });
  await threads.waitForRun("remote", "run-1", 1);
  await threads.waitForRun("home", "run-1", 1);
  await threads.updatedSince(0);
  const imported = await threads.importFiles(
    [{ name: "a.png", mimeType: "image/png", sizeBytes: 1, fetch: undefined }],
    "sprite-1",
  );

  assert.deepStrictEqual(calls, [
    { tool: "t3_thread_launch", environmentId: "sprite-1" },
    { tool: "t3_thread_wait", environmentId: "sprite-1" },
    { tool: "t3_thread_wait", environmentId: undefined },
    { tool: "t3_thread_list", environmentId: undefined },
    { tool: "t3_thread_list", environmentId: "sprite-1" },
  ]);
  assert.deepStrictEqual(imported.attachments, []);
  assert.strictEqual(imported.skipped.length, 1);
});

it("locates a thread on a linked machine only when it is not known elsewhere, and keeps the route only when told", async () => {
  const environments = new Map<string, string>([["known", "env-a"]]);
  const asked: Array<string | undefined> = [];
  const threads = new T3Threads(
    {
      upload: async () => {},
      call: async <T>(
        _tool: string,
        _args: Record<string, unknown>,
        options?: { environmentId?: string | undefined },
      ) => {
        asked.push(options?.environmentId);
        if (options?.environmentId === "env-missing") throw new Error("thread_not_found");
        return { thread: { projectId: "p" }, items: [] } as T;
      },
    },
    {},
    undefined,
    {
      threadEnvironment: (threadId: string) => environments.get(threadId),
      setThreadEnvironment: (threadId: string, environmentId: string) =>
        void environments.set(threadId, environmentId),
      threadEnvironments: () => [...new Set(environments.values())],
    } as never,
  );
  const refused = (promise: Promise<unknown>) =>
    promise.then(
      () => "",
      (error: Error) => error.message,
    );
  // A thread already routed to one machine, or known on the T3 server itself, can't be pointed at another.
  assert.match(
    await refused(threads.locate("known", "env-b", false)),
    /already knows thread known on env-a/,
  );
  assert.match(await refused(threads.locate("local", "env-b", true)), /its own T3 server/);
  assert.match(await refused(threads.locate("new", "env-missing", false)), /thread_not_found/);
  assert.strictEqual(environments.get("known"), "env-a");
  // Found: its calls go there at once, and the route is saved or dropped with the binding.
  const dropped = await threads.locate("new", "env-b", false);
  assert.strictEqual(threads.environmentOf("new"), "env-b");
  dropped(false);
  assert.isUndefined(threads.environmentOf("new"));
  (await threads.locate("new", "env-b", false))(true);
  assert.strictEqual(environments.get("new"), "env-b");
  (await threads.locate("new", "env-b", false))(false);
  assert.strictEqual(environments.get("new"), "env-b", "a known route is never dropped");
  assert.deepStrictEqual(asked, ["env-missing", "env-b", "env-b"]);
});

it("asks for a read-only base that no other ref can stand in for, in a real repository", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-base-"));
  const repo = NodePath.join(root, "repo");
  const run = (args: ReadonlyArray<string>, input = "") =>
    NodeChildProcess.spawnSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: repo, input, encoding: "utf8" },
    );
  const git = (args: ReadonlyArray<string>, input?: string) => {
    const result = run(args, input);
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // The two checks T3 makes before it accepts a launch (`ThreadLaunchService.checkWorktreeBase`,
  // through `GitWorkflowService.hasCommit` and `hasRefNamed`).
  const accepts = (ref: string) =>
    run(["rev-parse", "--verify", `${ref}^{commit}`]).status === 0 ||
    (!/[*?[\\]/.test(ref) &&
      git(["for-each-ref", "--count=1", "--format=%(refname)", `refs/**/${ref}`]) !== "");
  try {
    NodeFS.mkdirSync(repo);
    git(["init", "-q", "-b", "dev"]);
    git(["commit", "-q", "--allow-empty", "-m", "Work"]);
    const tag = "office-job-base";
    const base = readOnlyBaseRef(tag);
    assert.isFalse(accepts(base));

    // A branch that ends in the name, and refs Git's own lookup would fall back to.
    for (const ref of [
      `refs/heads/feat/${tag}`,
      `refs/remotes/origin/${tag}`,
      ...["refs", "refs/tags", "refs/heads", "refs/remotes", "refs/remotes/origin"].map(
        (parent) => `${parent}/refs/tags/${tag}`,
      ),
    ])
      git(["update-ref", ref, "HEAD"]);
    assert.isTrue(accepts(tag), "the short name is taken for the branch");
    assert.isTrue(accepts(`refs/tags/${tag}~0`), "so is the full one");
    assert.isFalse(accepts(base), "missing");

    // What the host leaves while its checkout isn't read-only.
    git(["update-ref", `refs/tags/${tag}`, git(["hash-object", "-w", "--stdin"], "down\n")]);
    assert.isFalse(accepts(base), "down");

    const job = git(["commit-tree", git(["mktree"]), "-m", "Office job folder"]);
    git(["update-ref", `refs/tags/${tag}`, job]);
    assert.isTrue(accepts(base));
    const folder = NodePath.join(root, "job");
    git(["worktree", "add", "-q", "-b", "job", folder, base]);
    assert.strictEqual(git(["-C", folder, "rev-parse", "HEAD"]), job);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
