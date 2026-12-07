// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { holdMachineAwake, MachineFileError, readMachineFile } from "./machineFiles.ts";

it("asks the thread's machine for a shared file and words its refusals for the agent", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "machine-files-"));
  const keyFile = NodePath.join(dir, "key");
  NodeFS.writeFileSync(keyFile, "secret\n");
  const machine = { fileUrl: "https://sprite.example/__file", keyFile };
  const roots = ["/home/sprite/.t3/worktrees/nextcard/w1", "/home/sprite/work/nextcard"];
  const seen: Array<{ url: URL; authorization: string | null }> = [];
  const answer = (status: number, body = "") =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: new URL(String(input)),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response(body, { status });
    }) as typeof fetch;

  const file = await readMachineFile(
    machine,
    roots,
    { path: "shots/a.png" },
    100,
    answer(200, "png"),
  );
  assert.strictEqual(file.filename, "a.png");
  assert.strictEqual(file.data.toString(), "png");
  assert.strictEqual(seen[0]!.authorization, "Bearer secret");
  assert.strictEqual(seen[0]!.url.searchParams.get("path"), "shots/a.png");
  assert.deepStrictEqual(seen[0]!.url.searchParams.getAll("root"), roots);

  const refused = async (status: number) =>
    readMachineFile(machine, roots, { path: "../x" }, 100, answer(status)).then(
      () => "sent",
      (error: unknown) => (error instanceof MachineFileError ? error.message : "other"),
    );
  assert.match(await refused(403), /outside the workspace/);
  assert.match(await refused(404), /does not exist/);
  assert.match(await refused(413), /too large/);
  assert.match(await refused(500), /HTTP 500/);
  // A machine that sends more than it was asked to is cut off here too.
  const tooLong = await readMachineFile(
    machine,
    roots,
    { path: "big" },
    2,
    answer(200, "toolong"),
  ).then(
    () => "sent",
    (error: unknown) => (error instanceof Error ? error.message : "other"),
  );
  assert.match(tooLong, /too large/);
  NodeFS.rmSync(dir, { recursive: true });
});

it("holds a machine awake at /__hold/<key> until the hold ends or is let go", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "machine-hold-"));
  const keyFile = NodePath.join(dir, "key");
  NodeFS.writeFileSync(keyFile, "secret\n");
  const machine = { fileUrl: "https://sprite.example/__file", keyFile };
  const urls: Array<string> = [];
  const answer = (response: () => Response) =>
    (async (input: string | URL | Request) => {
      urls.push(String(input));
      return response();
    }) as typeof fetch;

  await holdMachineAwake(
    machine,
    new AbortController().signal,
    answer(() => new Response("..\n")),
  );
  assert.deepEqual(urls, ["https://sprite.example/__hold/secret"]);

  const refused = await holdMachineAwake(
    machine,
    new AbortController().signal,
    answer(() => new Response("", { status: 404 })),
  ).then(
    () => "held",
    (error: unknown) => (error instanceof Error ? error.message : "other"),
  );
  assert.match(refused, /HTTP 404/);

  // A hold still open ends quietly when the bridge lets go.
  const controller = new AbortController();
  const open = new ReadableStream<Uint8Array>({
    start: (stream) =>
      controller.signal.addEventListener("abort", () => stream.error(new Error("aborted"))),
  });
  const holding = holdMachineAwake(
    machine,
    controller.signal,
    answer(() => new Response(open)),
  );
  controller.abort();
  await holding;
  NodeFS.rmSync(dir, { recursive: true });
});
