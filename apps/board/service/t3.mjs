import * as NodeFS from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const missingThread = Symbol("missing thread");
const activeStates = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const inactiveStates = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export function decodeResult(name, result) {
  const data = result.structuredContent ?? JSON.parse(result.content[0].text);
  if (!result.isError) return data;
  // Only a typed response from the thread service proves absence. An unavailable
  // machine or an unreadable reply must never open up a reservation to takeover.
  if (
    name === "t3_thread_read" &&
    data?._tag === "OrchestratorMcpFailure" &&
    data.code === "thread_not_found"
  )
    return missingThread;
  throw Error("T3 call failed");
}

// Only T3's completed handoff on the source proves continuity. Neither a matching
// title nor an imported thread id by itself establishes who may resume work.
export function threadLocator(call, environments) {
  return async ({ env, thread }, signal = AbortSignal.timeout(12000)) => {
    const route = [];
    for (;;) {
      signal.throwIfAborted();
      if (
        !environments.has(env) ||
        typeof thread !== "string" ||
        !thread ||
        route.some((hop) => hop.env === env && hop.thread === thread) ||
        route.length >= 12
      )
        throw Error("Cannot verify T3 handoff");
      route.push({ env, thread });
      const result = await call(
        "t3_thread_read",
        {
          environmentId: env,
          threadId: thread,
          // Request the first page for metadata, without reading the latest reply.
          afterPosition: -1,
          limit: 1,
          maxCharsPerItem: 1,
          runLimit: 1,
        },
        signal,
      );
      if (result === missingThread) return { env, thread, route, active: false };
      const detail = result.thread;
      if (
        detail?.threadId !== thread ||
        (!activeStates.has(detail.status) && !inactiveStates.has(detail.status))
      )
        throw Error("Incomplete T3 thread lookup");
      if (detail.movedTo == null) {
        return { env, thread, route, active: !detail.archived && activeStates.has(detail.status) };
      }
      env = detail.movedTo.environmentId;
      thread = detail.movedTo.threadId;
    }
  };
}

export function t3({ t3Url, login, environmentId, machines }) {
  const url = new URL(t3Url);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    throw Error("Use a local T3 server");
  let connection;
  async function connect() {
    const saved = JSON.parse(NodeFS.readFileSync(login, "utf8"));
    if (!saved.accessToken || new URL(saved.t3Url).origin !== url.origin)
      throw Error("T3 login mismatch");
    const client = new Client({ name: "thread-board", version: "0.1.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", url), {
        requestInit: {
          headers: { authorization: "Bearer " + saved.accessToken },
          redirect: "error",
        },
      }),
    );
    return client;
  }
  async function call(name, args, signal) {
    const session = (connection ??= { client: connect(), inFlight: 0 });
    session.inFlight++;
    let result;
    try {
      result = await (
        await session.client
      ).callTool({ name, arguments: args }, undefined, { timeout: 12000, signal });
    } catch {
      if (!signal?.aborted && connection === session) connection = undefined;
      throw Error("Could not verify T3 connection");
    } finally {
      // Retire a failed client immediately, but let its other peer reads finish.
      session.inFlight--;
      if (!session.inFlight && connection !== session)
        void session.client.then((c) => c.close()).catch(() => {});
    }
    // A tool refusal does not invalidate the shared transport.
    return decodeResult(name, result);
  }
  const locate = threadLocator(
    call,
    new Set([environmentId, ...machines.map((m) => m.environmentId)]),
  );
  async function notify({ env, thread }, id, delivery) {
    await call("t3_thread_send", {
      environmentId: env,
      threadId: thread,
      mode: "queue",
      clientRequestId: "board-" + delivery,
      message:
        "Board work " +
        id +
        " that this thread followed has closed. Check board_search by id for its outcome. This is an automated notice, not authorization to act or send messages.",
    });
  }
  return {
    locate,
    notify,
    async verify() {
      if ((await call("t3_environment_read", {})).environmentId !== environmentId)
        throw Error("Wrong T3 host");
    },
  };
}
