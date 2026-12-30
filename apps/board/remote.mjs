import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const TTL = 60_000;
const MAX_PENDING = 32;
const MAX_WORKERS = 6;
const MAX_REQUEST = 64 * 1024;
const MAX_FILE = 512 * 1024;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const OUTBOX = "outbox.json";

function requestOf(value) {
  const { id, threadId, tool, args } = value ?? {};
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    typeof threadId !== "string" ||
    !threadId.trim() ||
    typeof tool !== "string" ||
    !tool.trim() ||
    !args ||
    typeof args !== "object" ||
    Array.isArray(args)
  )
    return;
  const request = { id, threadId, tool, args };
  if (Buffer.byteLength(JSON.stringify(request)) <= MAX_REQUEST) return request;
}

async function limitedText(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("Board file too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readLocal(path, limit = MAX_FILE) {
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) {
      throw new Error("Invalid board file");
    }
    const data = Buffer.alloc(info.size);
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await file.read(data, offset, info.size - offset);
      if (!bytesRead) throw new Error("Incomplete board file");
      offset += bytesRead;
    }
    return data.toString("utf8");
  } finally {
    await file.close();
  }
}

function missing(error) {
  if (error.code !== "ENOENT") throw error;
}

// Pin each directory on Linux. A concurrent rename or symlink swap must not
// redirect a later read, rename or unlink into a different directory.
async function directory(path, create) {
  if (create) {
    await NodeFSP.mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const file = await NodeFSP.open(path, NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
      throw new Error("Unsafe board directory");
    }
    return { file, path: `/proc/self/fd/${file.fd}` };
  } catch (error) {
    await file.close();
    throw error;
  }
}

// An abstract Unix socket is a cross-process, crash-released lock. No stale
// lockfile to steal and no window where two clients can replace the same snapshot.
async function lock(root) {
  const { dev, ino } = await root.file.stat();
  const deadline = performance.now() + 5_000;
  while (true) {
    const server = NodeNet.createServer((socket) => socket.destroy());
    try {
      server.listen({ path: `\0thread-board-${dev}-${ino}`, exclusive: true });
      await NodeEvents.once(server, "listening");
      return server;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || performance.now() >= deadline) throw error;
      await NodeTimersPromises.setTimeout(15 + Math.random() * 30);
    }
  }
}

async function update(root, inbox, request, add) {
  const guard = await lock(root);
  try {
    const path = NodePath.join(root.path, OUTBOX);
    const text = await readLocal(path).catch(missing);
    const entries = text === undefined ? [] : JSON.parse(text).requests;
    const now = Date.now();
    const requests = [];
    for (const entry of entries) {
      if (!requestOf(entry) || !Number.isSafeInteger(entry.expiresAt)) continue;
      if (entry.expiresAt <= now) {
        await NodeFSP.unlink(NodePath.join(inbox.path, entry.id + ".json")).catch(missing);
      } else if (entry.id !== request.id) {
        requests.push(entry);
      } else if (add) {
        throw new Error("Board request already pending");
      }
    }
    if (add) requests.push({ ...request, expiresAt: now + TTL });
    const body = JSON.stringify({ requests });
    if (requests.length > MAX_PENDING || Buffer.byteLength(body) > MAX_FILE) {
      throw new Error("Board outbox full");
    }
    const temp = NodePath.join(root.path, NodeCrypto.randomUUID() + ".tmp");
    const file = await NodeFSP.open(temp, "wx", 0o600);
    try {
      await file.writeFile(body);
      await NodeFSP.rename(temp, path);
    } finally {
      await file.close();
      await NodeFSP.unlink(temp).catch(missing);
    }
  } finally {
    guard.close();
  }
}

export async function remoteCall(request, home = NodeOS.homedir()) {
  const message = requestOf(request);
  if (!message) throw new Error("Invalid or oversized board request");
  const dirs = [];
  try {
    for (const part of [home, "work", ".thread-board", "inbox"]) {
      const parent = dirs.at(-1);
      dirs.push(await directory(parent ? NodePath.join(parent.path, part) : part, !!parent));
    }
    const [, , root, inbox] = dirs;
    const reply = NodePath.join(inbox.path, message.id + ".json");
    await update(root, inbox, message, true);
    try {
      const deadline = performance.now() + TTL;
      while (performance.now() < deadline) {
        const text = await readLocal(reply).catch(missing);
        if (text !== undefined) {
          const envelope = JSON.parse(text);
          if (envelope?.id === message.id && envelope.error) {
            throw new Error("Remote board request failed or response too large");
          }
          if (envelope?.id !== message.id || !Object.hasOwn(envelope, "response")) {
            throw new Error("Invalid board response");
          }
          return envelope.response;
        }
        await NodeTimersPromises.setTimeout(150);
      }
      throw new Error("Board request timed out");
    } finally {
      await update(root, inbox, message, false);
      await NodeFSP.unlink(reply).catch(missing);
    }
  } finally {
    await Promise.all(dirs.map(({ file }) => file.close()));
  }
}

function endpoint(machine) {
  if (!URL.canParse(machine.fileUrl)) throw new Error("Invalid remote board URL");
  const url = new URL(machine.fileUrl);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/__file" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !NodePath.posix.isAbsolute(machine.home) ||
    !NodePath.posix.isAbsolute(machine.keyFile) ||
    !machine.environmentId ||
    !machine.name
  )
    throw new Error("Invalid remote board machine");
  const root = NodePath.posix.join(machine.home, "work", ".thread-board");
  url.searchParams.set("root", root);
  url.searchParams.set("max", String(MAX_FILE));
  return { machine, url, root, seen: new Map() };
}

async function pull(peer, path, key, signal) {
  const url = new URL(peer.url);
  url.searchParams.set("path", path);
  const result = await fetch(url, {
    headers: { authorization: `Bearer ${key}` },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  if (result.status !== 200) {
    await result.body?.cancel();
    if (result.status === 404) return;
    throw new Error("Board file unavailable");
  }
  return JSON.parse(await limitedText(result.body, MAX_FILE));
}

async function answer(handle, environmentId, request) {
  const { id } = request;
  try {
    const response = await handle(environmentId, request);
    const body = JSON.stringify({ id, response });
    if (response !== undefined && Buffer.byteLength(body) <= MAX_FILE) return body;
    return JSON.stringify({ id, error: "Board response too large" });
  } catch {
    return JSON.stringify({ id, error: "Board request failed" });
  }
}

async function poll(peer, handle, put, signal) {
  const { machine, seen } = peer;
  for (const [id, state] of seen) {
    if (state.expiresAt <= Date.now()) seen.delete(id);
  }
  const key = (await readLocal(machine.keyFile, 4096)).trim();
  if (!key) return;
  const outbox = await pull(peer, OUTBOX, key, signal);
  if (!Array.isArray(outbox?.requests) || outbox.requests.length > MAX_PENDING) return;
  const visited = new Set();
  for (const entry of outbox.requests) {
    const request = requestOf(entry);
    const expiresAt = entry?.expiresAt;
    const now = Date.now();
    if (!request || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + TTL)
      continue;
    const { id } = request;
    const path = `inbox/${id}.json`;
    let state = seen.get(id);
    if (signal.aborted) return;
    if (visited.has(id) || state?.done || (state && state.request !== JSON.stringify(request)))
      continue;
    visited.add(id);
    if (!state && seen.size >= 256) continue;
    // A receipt survives a restart or a lost put acknowledgement. The service
    // deduplicates (environmentId, id) across a crash between handle and put.
    try {
      if ((await pull(peer, path, key, signal)) !== undefined) {
        seen.set(id, { done: true, expiresAt });
        continue;
      }
    } catch {
      // An unreadable receipt is not proof that no reply was delivered.
      continue;
    }
    if (signal.aborted || expiresAt <= Date.now()) continue;
    if (!state) {
      state = { request: JSON.stringify(request), expiresAt, attempts: 0 };
      seen.set(id, state);
      state.body = await answer(handle, machine.environmentId, request);
    }
    if (signal.aborted || state.expiresAt <= Date.now()) continue;
    try {
      await put(machine, NodePath.posix.join(peer.root, path), state.body);
      state.done = true;
    } catch {
      state.done = ++state.attempts >= 3;
    }
    if (state.done) seen.set(id, { done: true, expiresAt });
  }
}

// put must install the file atomically under the configured remote home,
// refusing symlinks on that machine. Neither callback receives the bearer key.
export function startRemote(machines, handle, put) {
  const peers = machines.map(endpoint);
  for (const field of [
    (p) => p.url.origin,
    (p) => p.machine.environmentId,
    (p) => p.machine.name,
  ]) {
    if (new Set(peers.map(field)).size !== peers.length) throw new Error("Duplicate board machine");
  }
  const controller = new AbortController();
  const { signal } = controller;
  async function worker(queue) {
    while (!signal.aborted) {
      for (const peer of queue) {
        if (signal.aborted) return;
        try {
          await poll(peer, handle, put, signal);
        } catch {
          // A sleeping or unreachable machine must not stop the other polls.
        }
      }
      await NodeTimersPromises.setTimeout(1_500, undefined, { signal }).catch(() => {});
    }
  }
  const workers = peers
    .slice(0, MAX_WORKERS)
    .map((_, i) => worker(peers.filter((_, j) => j % MAX_WORKERS === i)));
  return () => {
    controller.abort();
    return Promise.all(workers);
  };
}
