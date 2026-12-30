import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  watch,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { remoteCall, startRemote } from "./remote.mjs";

function request() {
  return { id: randomUUID(), threadId: "thread", tool: "list", args: {} };
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "board-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "work", ".thread-board");
  const keyFile = join(home, "key");
  await writeFile(keyFile, "fake-key\n");
  const machine = {
    home,
    keyFile,
    name: "client",
    environmentId: "env",
    fileUrl: "https://client.invalid/__file",
  };
  const pulls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    pulls.push({ url, options });
    const path = url.searchParams.get("path");
    try {
      return new Response(await readFile(join(root, path)));
    } catch (error) {
      if (error.code === "ENOENT") return new Response(null, { status: 404 });
      throw error;
    }
  });
  const put = async (_, path, content) => {
    await writeFile(path + ".tmp", content);
    await rename(path + ".tmp", path);
  };
  return { machine, root, pulls, put };
}

test(
  "concurrent callers publish one snapshot and consume only their own replies",
  { timeout: 10_000 },
  async (t) => {
    const { machine, root, pulls, put } = await fixture(t);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: 8 }, request);
    const events = watch(root, { signal: t.signal });
    const calls = requests.map((entry) => remoteCall(entry, machine.home));
    const snapshot = async () =>
      JSON.parse(await readFile(join(root, "outbox.json"), "utf8")).requests;
    for await (const event of events) {
      if (event.filename === "outbox.json" && (await snapshot()).length === requests.length) break;
    }
    await assert.rejects(remoteCall(requests[0], machine.home), /already pending/);
    const handled = [];
    const response = (entry) =>
      entry.id === requests[0].id ? { error: "denied" } : { result: entry.id };
    const stop = startRemote(
      [machine],
      async (env, entry) => {
        handled.push({ env, entry });
        return response(entry);
      },
      put,
    );
    try {
      assert.deepEqual(await Promise.all(calls), requests.map(response));
    } finally {
      await stop();
    }
    assert.equal(handled.length, requests.length);
    for (const entry of requests) {
      assert.deepEqual(
        handled.find((item) => item.entry.id === entry.id),
        { env: "env", entry },
      );
    }
    for (const { url, options } of pulls) {
      assert.equal(url.origin + url.pathname, machine.fileUrl);
      assert.equal(url.searchParams.get("root"), root);
      assert.ok(Number(url.searchParams.get("max")) <= 512 * 1024);
      assert.equal(options.headers.authorization, "Bearer fake-key");
      assert.equal(options.redirect, "error");
    }
    assert.deepEqual(await snapshot(), []);
    assert.deepEqual(await readdir(join(root, "inbox")), []);
  },
);

test("rejects unsafe paths and oversized requests before dispatch", async (t) => {
  const { machine, root } = await fixture(t);
  const { home, keyFile } = machine;
  const entry = request();
  await assert.rejects(remoteCall({ ...entry, id: "../key" }, home), /Invalid/);
  await assert.rejects(
    remoteCall({ ...entry, args: { data: "é".repeat(40_000) } }, home),
    /oversized/,
  );
  await mkdir(join(home, "work"), { mode: 0o700 });
  await symlink(home, root);
  await assert.rejects(remoteCall(entry, home), { code: "ENOTDIR" });
  await rm(root);
  await mkdir(join(root, "inbox"), { recursive: true, mode: 0o700 });
  const outbox = join(root, "outbox.json");
  await symlink(keyFile, outbox);
  await assert.rejects(remoteCall(entry, home), { code: "ELOOP" });
  await rm(outbox);
  await symlink(keyFile, join(root, "inbox", entry.id + ".json"));
  await assert.rejects(remoteCall(entry, home), { code: "ELOOP" });
  assert.equal(await readFile(keyFile, "utf8"), "fake-key\n");
  assert.deepEqual(JSON.parse(await readFile(outbox, "utf8")).requests, []);
});

test(
  "restarted pollers skip receipts, stale and invalid entries and ignore routing claims",
  { timeout: 5_000 },
  async (t) => {
    const { machine, root, put } = await fixture(t);
    await mkdir(join(root, "inbox"), { recursive: true, mode: 0o700 });
    const corrupt = request();
    await writeFile(join(root, "inbox", corrupt.id + ".json"), "invalid");
    const delivered = request();
    const pending = request();
    const expiresAt = Date.now() + 30_000;
    await writeFile(
      join(root, "inbox", delivered.id + ".json"),
      JSON.stringify({ id: delivered.id, response: {} }),
    );
    await writeFile(
      join(root, "outbox.json"),
      JSON.stringify({
        requests: [
          { ...request(), expiresAt: 0 },
          { ...request(), expiresAt, id: "../../outside" },
          { ...delivered, expiresAt },
          { ...corrupt, expiresAt },
          {
            ...pending,
            expiresAt,
            environmentId: "forged",
            fileUrl: "https://other.invalid",
            home: "/",
          },
          { ...pending, expiresAt },
        ],
      }),
    );
    const done = Promise.withResolvers();
    const handled = [];
    const writes = [];
    const stop = startRemote(
      [machine],
      async (env, entry) => {
        handled.push({ env, entry });
        return { ok: true };
      },
      async (...args) => {
        writes.push(args);
        await put(...args);
        done.resolve();
      },
    );
    t.after(stop);
    await done.promise;
    await stop();
    assert.deepEqual(handled, [{ env: "env", entry: pending }]);
    assert.deepEqual(writes, [
      [
        machine,
        join(root, "inbox", pending.id + ".json"),
        JSON.stringify({ id: pending.id, response: { ok: true } }),
      ],
    ]);
  },
);

test(
  "a failed delivery retries the same response without rerunning the handler",
  { timeout: 8_000 },
  async (t) => {
    const { machine, root } = await fixture(t);
    const entry = request();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(
      join(root, "outbox.json"),
      JSON.stringify({
        requests: [{ ...entry, expiresAt: Date.now() + 30_000 }],
      }),
    );
    const done = Promise.withResolvers();
    let calls = 0;
    const bodies = [];
    const stop = startRemote(
      [machine],
      async () => ({ count: ++calls }),
      async (_, __, body) => {
        bodies.push(body);
        if (bodies.length === 1) throw new Error("unavailable");
        done.resolve();
      },
    );
    t.after(stop);
    await done.promise;
    await stop();
    assert.equal(calls, 1);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
  },
);

test("refuses ambiguous or insecure machine configuration before polling", async (t) => {
  const { machine, pulls } = await fixture(t);
  for (const fileUrl of [
    "http://client.invalid/__file",
    "https://client.invalid/other",
    "https://user@client.invalid/__file",
  ]) {
    assert.throws(() => startRemote([{ ...machine, fileUrl }]), /Invalid/);
  }
  assert.throws(
    () => startRemote([machine, { ...machine, name: "second", environmentId: "other" }]),
    /Duplicate/,
  );
  assert.equal(pulls.length, 0);
});
