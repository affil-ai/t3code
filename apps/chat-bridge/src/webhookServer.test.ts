// @effect-diagnostics nodeBuiltinImport:off -- Loopback test for a Node server.
import * as NodeHttp from "node:http";
import { expect, it } from "vite-plus/test";
import { startWebhookServer } from "./webhookServer.ts";

it("refuses a malformed request target and continues serving other webhooks", async () => {
  const server = await startWebhookServer(
    0,
    [{ path: "/ok", handle: async () => new Response() }],
    () => {},
  );
  const post = (path: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      NodeHttp.request(
        { hostname: "127.0.0.1", port: server.port, path, method: "POST" },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      )
        .on("error", reject)
        .end();
    });
  try {
    expect(await post("//")).toBe(400);
    expect(await post("/ok")).toBe(200);
  } finally {
    server.close();
  }
});
