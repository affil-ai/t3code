import * as NodeFS from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export function t3({ t3Url, login, environmentId }) {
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
  async function call(name, args) {
    const pending = (connection ??= connect());
    try {
      const result = await (
        await pending
      ).callTool({ name, arguments: args }, undefined, { timeout: 12000 });
      if (result.isError) throw Error("T3 call failed");
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    } catch {
      if (connection === pending) connection = undefined;
      void pending.then((c) => c.close()).catch(() => {});
      throw Error("Could not verify T3 connection");
    }
  }
  async function active({ env, thread }) {
    let cursor;
    for (let page = 0; page < 20; page++) {
      const data = await call("t3_thread_list", {
        environmentId: env,
        allProjects: true,
        includeSubagents: true,
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
        limit: 100,
        cursor,
      });
      if (data.threads.some((t) => t.threadId === thread)) return true;
      if (data.nextCursor == null) return false;
      cursor = data.nextCursor;
    }
    throw Error("Incomplete T3 activity check");
  }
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
    active,
    notify,
    async verify() {
      if ((await call("t3_environment_read", {})).environmentId !== environmentId)
        throw Error("Wrong T3 host");
    },
  };
}
