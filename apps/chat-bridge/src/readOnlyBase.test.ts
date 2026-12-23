// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { confirmReadOnlyBase } from "./readOnlyBase.ts";
import type { T3Tools } from "./t3Client.ts";
import { T3Threads } from "./threads.ts";

const TAG = "refs/tags/office-job-base";

/** The base ref the bridge really gives T3 for a pinned commit. */
async function launchedBase(commit: string): Promise<string> {
  let base = "";
  const tools: T3Tools = {
    upload: async () => {},
    call: async <T>(_tool: string, args: Record<string, unknown>) => {
      base = (args.workspaceStrategy as { readonly baseRef: string }).baseRef;
      return { threadId: "thread-1", runId: null } as T;
    },
  };
  const job = { projectId: "p", title: "t", text: "t", attachments: [], requestId: "r" };
  await new T3Threads(tools).start({ ...job, worktreeFromCommit: commit });
  return base;
}

it("starts from the pinned commit alone, whatever the tag and other refs say before or after T3's check", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-base-"));
  const repo = NodePath.join(root, "repo");
  const run = (args: ReadonlyArray<string>, input = "") =>
    NodeChildProcess.spawnSync(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args],
      {
        cwd: repo,
        input,
        encoding: "utf8",
      },
    );
  const git = (args: ReadonlyArray<string>, input?: string) => {
    const result = run(args, input);
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    NodeFS.mkdirSync(repo);
    git(["init", "-q", "-b", "dev"]);
    git(["commit", "-q", "--allow-empty", "-m", "automated job folder notes"]);
    const base = git(["commit-tree", git(["mktree"]), "-m", "automated job folder"]);
    git(["update-ref", TAG, base]);
    const down = git(["hash-object", "-w", "--stdin"], "down\n");
    const changes: ReadonlyArray<ReadonlyArray<string>> = [
      ["update-ref", "-d", TAG],
      ["update-ref", TAG, down],
      ["update-ref", TAG, "HEAD"],
    ];
    const launched = await launchedBase(base);
    const missing = "f".repeat(40);
    for (const name of [TAG, base, missing])
      for (const parent of ["refs", "refs/heads", "refs/tags", "refs/remotes", "refs/heads/feat"])
        git(["update-ref", `${parent}/${name}`, "HEAD"]);
    // T3's two checks before it answers the bridge. Only then does it make the branch and worktree.
    const accepts = (ref: string) =>
      run(["rev-parse", "--verify", `${ref}^{commit}`]).status === 0 ||
      git(["for-each-ref", "--count=1", `refs/**/${ref}`]) !== "";
    assert.isFalse(accepts(await launchedBase(missing)));
    changes.forEach((change, index) => {
      assert.isTrue(accepts(launched));
      git(change);
      const folder = NodePath.join(root, `job-${index}`);
      git(["worktree", "add", "-q", "-b", `job-${index}`, folder, launched]);
      assert.strictEqual(git(["-C", folder, "rev-parse", "HEAD"]), base);
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("uses a machine's commit only when it confirms the pinned one, freshly and with its key", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-key-"));
  const machine = { fileUrl: "https://web.example/__file", keyFile: NodePath.join(dir, "key") };
  NodeFS.writeFileSync(machine.keyFile, "secret\n");
  const base = { commit: "a".repeat(40), readyFile: "/home/sprite/work/.job-base/ready" };
  const now = 1_800_000_000_000;
  const asked: Array<string> = [];
  const confirm = (body: string | Response | Error) =>
    confirmReadOnlyBase(base, machine, {
      now,
      fetchFile: async (url, init) => {
        const { searchParams } = new URL(String(url));
        asked.push(
          [
            searchParams.get("path"),
            searchParams.get("root"),
            new Headers(init?.headers).get("authorization"),
          ].join(" "),
        );
        if (body instanceof Error) throw body;
        return typeof body === "string" ? new Response(body) : body;
      },
    });
  const refused = async (attempt: Promise<string>) =>
    assert.isTrue(
      await attempt.then(
        () => false,
        () => true,
      ),
    );
  try {
    const at = now / 1000;
    assert.strictEqual(await confirm(`${base.commit} ${at - 1200}\n`), base.commit);
    assert.deepStrictEqual(asked, [`${base.readyFile} /home/sprite/work/.job-base Bearer secret`]);
    for (const answer of [
      `${"b".repeat(40)} ${at}\n`,
      `${base.commit} ${at - 2101}\n`,
      `${base.commit} ${at + 2101}\n`,
      `${base.commit}\n`,
      `${base.commit} ${at}\nmore\n`,
      "",
      new Response(null, { status: 404 }),
      new Error("unreachable"),
    ])
      await refused(confirm(answer));
    await refused(confirmReadOnlyBase(base, undefined, { now }));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
