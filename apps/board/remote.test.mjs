import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { remoteCall, startRemote } from "./remote.mjs";

function request() {
  return { id: NodeCrypto.randomUUID(), threadId: "thread", tool: "list", args: {} };
}

async function fixture(t) {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "board-"));
  t.after(() => NodeFSP.rm(home, { recursive: true, force: true }));
  const root = NodePath.join(home, "work", ".thread-board");
  const keyFile = NodePath.join(home, "key");
  await NodeFSP.writeFile(keyFile, "fake-key\n");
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
      return new Response(await NodeFSP.readFile(NodePath.join(root, path)));
    } catch (error) {
      if (error.code === "ENOENT") return new Response(null, { status: 404 });
      throw error;
    }
  });
  const put = async (_, path, content) => {
    await NodeFSP.writeFile(path + ".tmp", content);
    await NodeFSP.rename(path + ".tmp", path);
  };
  return { machine, root, pulls, put };
}

NodeTest.test(
  "concurrent callers publish one snapshot and consume only their own replies",
  async (t) => {
    const { machine, root, pulls, put } = await fixture(t);
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    const requests = Array.from({ length: 8 }, request);
    const events = NodeFSP.watch(root, { signal: t.signal });
    const calls = requests.map((entry) => remoteCall(entry, machine.home));
    const snapshot = async () =>
      JSON.parse(await NodeFSP.readFile(NodePath.join(root, "outbox.json"), "utf8")).requests;
    for await (const event of events) {
      if (event.filename === "outbox.json" && (await snapshot()).length === requests.length) break;
    }
    await NodeAssert.rejects(remoteCall(requests[0], machine.home), /already pending/);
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
      NodeAssert.deepEqual(await Promise.all(calls), requests.map(response));
    } finally {
      await stop();
    }
    NodeAssert.equal(handled.length, requests.length);
    for (const entry of requests) {
      NodeAssert.deepEqual(
        handled.find((item) => item.entry.id === entry.id),
        { env: "env", entry },
      );
    }
    for (const { url, options } of pulls) {
      NodeAssert.equal(url.origin + url.pathname, machine.fileUrl);
      NodeAssert.equal(url.searchParams.get("root"), root);
      NodeAssert.ok(Number(url.searchParams.get("max")) <= 512 * 1024);
      NodeAssert.equal(options.headers.authorization, "Bearer fake-key");
      NodeAssert.equal(options.redirect, "error");
    }
    NodeAssert.deepEqual(await snapshot(), []);
    NodeAssert.deepEqual(await NodeFSP.readdir(NodePath.join(root, "inbox")), []);
  },
);

NodeTest.test("rejects unsafe paths and oversized requests before dispatch", async (t) => {
  const { machine, root } = await fixture(t);
  const { home, keyFile } = machine;
  const entry = request();
  await NodeAssert.rejects(remoteCall({ ...entry, id: "../key" }, home), /Invalid/);
  await NodeAssert.rejects(
    remoteCall({ ...entry, args: { data: "é".repeat(40_000) } }, home),
    /oversized/,
  );
  await NodeFSP.mkdir(NodePath.join(home, "work"), { mode: 0o700 });
  await NodeFSP.symlink(home, root);
  await NodeAssert.rejects(remoteCall(entry, home), { code: "ENOTDIR" });
  await NodeFSP.rm(root);
  await NodeFSP.mkdir(NodePath.join(root, "inbox"), { recursive: true, mode: 0o700 });
  const outbox = NodePath.join(root, "outbox.json");
  await NodeFSP.symlink(keyFile, outbox);
  await NodeAssert.rejects(remoteCall(entry, home), { code: "ELOOP" });
  await NodeFSP.rm(outbox);
  await NodeFSP.symlink(keyFile, NodePath.join(root, "inbox", entry.id + ".json"));
  await NodeAssert.rejects(remoteCall(entry, home), { code: "ELOOP" });
  NodeAssert.equal(await NodeFSP.readFile(keyFile, "utf8"), "fake-key\n");
  NodeAssert.deepEqual(JSON.parse(await NodeFSP.readFile(outbox, "utf8")).requests, []);
});

NodeTest.test(
  "restarted pollers skip receipts, stale and invalid entries and ignore routing claims",
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
    const { machine, root, put } = await fixture(t);
    await NodeFSP.mkdir(NodePath.join(root, "inbox"), { recursive: true, mode: 0o700 });
    const corrupt = request();
    await NodeFSP.writeFile(NodePath.join(root, "inbox", corrupt.id + ".json"), "invalid");
    const delivered = request();
    const pending = request();
    const expiresAt = 1700000030000;
    await NodeFSP.writeFile(
      NodePath.join(root, "inbox", delivered.id + ".json"),
      JSON.stringify({ id: delivered.id, response: {} }),
    );
    await NodeFSP.writeFile(
      NodePath.join(root, "outbox.json"),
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
    NodeAssert.deepEqual(handled, [{ env: "env", entry: pending }]);
    NodeAssert.deepEqual(writes, [
      [
        machine,
        NodePath.join(root, "inbox", pending.id + ".json"),
        JSON.stringify({ id: pending.id, response: { ok: true } }),
      ],
    ]);
  },
);

NodeTest.test(
  "a failed delivery retries the same response without rerunning the handler",
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
    const { machine, root } = await fixture(t);
    const entry = request();
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(
      NodePath.join(root, "outbox.json"),
      JSON.stringify({
        requests: [{ ...entry, expiresAt: 1700000030000 }],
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
    NodeAssert.equal(calls, 1);
    NodeAssert.equal(bodies.length, 2);
    NodeAssert.equal(bodies[0], bodies[1]);
  },
);

NodeTest.test("refuses ambiguous or insecure machine configuration before polling", async (t) => {
  const { machine, pulls } = await fixture(t);
  for (const fileUrl of [
    "http://client.invalid/__file",
    "https://client.invalid/other",
    "https://user@client.invalid/__file",
  ]) {
    NodeAssert.throws(() => startRemote([{ ...machine, fileUrl }]), /Invalid/);
  }
  NodeAssert.throws(
    () => startRemote([machine, { ...machine, name: "second", environmentId: "other" }]),
    /Duplicate/,
  );
  NodeAssert.equal(pulls.length, 0);
});
