import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { assert, it } from "vite-plus/test";

import { T3Client } from "./t3Client.ts";

/** A T3 stand-in: `slow` never answers, `held` answers when released, anything else at once. */
function fakeServer() {
  let opened = 0;
  let release = () => {};
  const open = async () => {
    opened += 1;
    const server = new Server({ name: "t3", version: "0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "slow") await new Promise(() => {});
      if (request.params.name === "held") await new Promise<void>((resolve) => (release = resolve));
      return { content: [], structuredContent: { tool: request.params.name } };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    return client;
  };
  return { open, opened: () => opened, release: () => release() };
}

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => "answered",
    (error: unknown) => String(error),
  );

it("keeps the session when one call times out, so calls in flight still answer", async () => {
  const server = fakeServer();
  const t3 = new T3Client(new URL("http://t3.invalid"), "token", undefined, server.open);
  const waiting = t3.call<{ tool: string }>("held", {});
  assert.match(await rejection(t3.call("slow", {}, { timeoutMs: 20 })), /timed out/i);
  server.release();
  assert.deepStrictEqual(await waiting, { tool: "held" });
  assert.strictEqual(server.opened(), 1);
  await t3.close();
});

it("opens a new session after three timeouts in a row with no answer between", async () => {
  const server = fakeServer();
  const t3 = new T3Client(new URL("http://t3.invalid"), "token", undefined, server.open);
  for (let each = 0; each < 2; each += 1)
    assert.match(await rejection(t3.call("slow", {}, { timeoutMs: 10 })), /timed out/i);
  // An answer between timeouts starts the count again.
  await t3.call("fast", {});
  for (let each = 0; each < 2; each += 1) await rejection(t3.call("slow", {}, { timeoutMs: 10 }));
  assert.strictEqual(server.opened(), 1);
  await rejection(t3.call("slow", {}, { timeoutMs: 10 }));
  await t3.call("fast", {});
  assert.strictEqual(server.opened(), 2, "the third timeout in a row dropped the session");
  await t3.close();
});
