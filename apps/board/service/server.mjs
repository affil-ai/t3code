import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startRemote } from "../remote.mjs";
import { coordinator } from "./work.mjs";
import { t3 } from "./t3.mjs";

process.umask(0o077);
const dir = join(homedir(), ".thread-board");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const api = t3(cfg);
await api.verify();
const service = coordinator(dir, api.active, api.notify);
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
  const temp = await mkdtemp(join(dir, "send-"));
  try {
    const file = join(temp, "response");
    await writeFile(file, content, { mode: 0o600 });
    await promisify(execFile)(cfg.putCommand, [machine.name, destination, file], {
      timeout: 30000,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Run under an exclusive service lock, including during socket replacement.
const path = join(dir, "board.sock");
rmSync(path, { force: true });
const server = createServer((socket) => {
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
  server.close();
  await stop();
  await service.close();
  process.exit(0);
});
