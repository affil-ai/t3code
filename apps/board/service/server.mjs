import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { startRemote } from "../remote.mjs";
import { serveInspector } from "./inspector.mjs";
import { coordinator } from "./work.mjs";
import { t3 } from "./t3.mjs";

process.umask(0o077);
const dir = NodePath.join(NodeOS.homedir(), ".thread-board");
NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
const cfg = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "config.json"), "utf8"));
const api = t3(cfg);
await api.verify();
const service = coordinator(dir, api.locate, api.notify, Date.now, cfg);
await service.seed();
const web = cfg.inspector && serveInspector(cfg.inspector, service.inspect);
async function handle(env, request) {
  try {
    return await service.run(env, request);
  } catch (error) {
    if (error.constructor === Error && !error.code && error.message.length < 100)
      return { error: error.message };
    console.warn("Board request failed", error.name);
    return { error: "Board unavailable. Recheck ownership before making changes." };
  }
}
async function put(machine, destination, content) {
  const temp = await NodeFSP.mkdtemp(NodePath.join(dir, "send-"));
  try {
    const file = NodePath.join(temp, "response");
    await NodeFSP.writeFile(file, content, { mode: 0o600 });
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      cfg.putCommand,
      [machine.name, destination, file],
      {
        timeout: 30000,
      },
    );
  } finally {
    await NodeFSP.rm(temp, { recursive: true, force: true });
  }
}

// Run under an exclusive service lock, including during socket replacement.
const path = NodePath.join(dir, "board.sock");
NodeFS.rmSync(path, { force: true });
const server = NodeNet.createServer((socket) => {
  let data = "";
  socket.on("error", () => {});
  socket.setTimeout(50000, () => socket.destroy());
  socket.setEncoding("utf8");
  socket.on("data", function receive(chunk) {
    data += chunk;
    if (data.length > 16000) return socket.destroy();
    if (!data.includes("\n")) return;
    socket.removeListener("data", receive);
    let request;
    try {
      request = JSON.parse(data);
    } catch {
      return socket.destroy();
    }
    void handle(cfg.environmentId, request).then((result) => socket.end(JSON.stringify(result)));
  });
});
server.listen(path, () => console.log("Board ready", cfg.machines.length, "linked hosts"));
const stop = startRemote(cfg.machines, handle, put);
async function upkeep() {
  try {
    await service.maintain();
  } catch {
    console.warn("Board maintenance failed. Will retry.");
  } finally {
    setTimeout(upkeep, 60000).unref();
  }
}
void upkeep();
process.once("SIGTERM", async () => {
  web?.close();
  web?.closeAllConnections();
  server.close();
  await stop();
  await service.close();
  process.exit(0);
});
