// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off -- A plain Node script; it does not use Effect.
// Asks this machine's T3 server about a linked Sprite.
//   node sprite-project.ts <environment id>                  prints the fleet project's id, or NONE
//   node sprite-project.ts <environment id> --idle [since]   prints idle or busy; with a time in
//                                                            seconds, a thread updated since is busy
// Signs in with a read-only session that `t3 auth session issue` makes for ten minutes, or with the
// saved login t3Login names ({ t3Url, accessToken }), used only for the T3 server it was made for.
// Lists threads and projects only: reading a thread could mark a result as delivered.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { fleetConfig } from "./sprite-api.mjs";

const [environmentId, mode, since] = process.argv.slice(2);
if (!environmentId || (mode !== undefined && mode !== "--idle")) {
  console.error("usage: sprite-project.ts <environment id> [--idle [since]]");
  process.exit(64);
}
const fleet = fleetConfig();
const origin = new URL(fleet.t3Url).origin;

function token(): string {
  if (fleet.t3Login) {
    const saved = JSON.parse(NodeFS.readFileSync(fleet.t3Login, "utf8"));
    if (new URL(saved.t3Url).origin !== origin || !saved.accessToken)
      throw new Error("t3Login was not saved for t3Url");
    return saved.accessToken;
  }
  const command = ["auth", "session", "issue", "--base-dir", process.env.T3_BASE || fleet.t3Base];
  const access = ["--subject", "mcp-client", "--scope", "orchestration:read", "--ttl", "10m"];
  return NodeChildProcess.execFileSync(
    process.env.T3_BIN || fleet.t3Bin,
    [...command, ...access, "--label", "sandbox fleet", "--token-only"],
    { encoding: "utf8", timeout: 30_000 },
  ).trim();
}

const headers: Record<string, string> = {
  authorization: `Bearer ${token()}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
let id = 0;

async function rpc(method: string, params: object, notify = false) {
  const response = await fetch(new URL("/mcp", origin), {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: ++id }), method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(40_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`T3 answered ${response.status} to ${method}`);
  headers["mcp-session-id"] ??= response.headers.get("mcp-session-id") ?? "";
  if (notify) return undefined;
  const messages = text.trimStart().startsWith("{")
    ? [text]
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5));
  const answer = messages.map((each) => JSON.parse(each)).find((each) => each.id === id);
  if (!answer?.result) throw new Error(`T3 gave no result for ${method}`);
  return answer.result;
}

async function call(name: string, args: object) {
  const result = await rpc("tools/call", { name, arguments: { ...args, environmentId } });
  if (result.isError || !result.structuredContent) throw new Error(`${name} failed`);
  return result.structuredContent;
}
const threads = async (filter: object): Promise<Array<{ updatedAt: string }>> =>
  (await call("t3_thread_list", { allProjects: true, includeSubagents: true, limit: 1, ...filter }))
    .threads;

const { protocolVersion } = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "sandbox-fleet", version: "1" },
});
if (!headers["mcp-session-id"]) delete headers["mcp-session-id"];
headers["mcp-protocol-version"] = protocolVersion;
await rpc("notifications/initialized", {}, true);

if (mode === "--idle") {
  const active = ["preparing", "queued", "starting", "running", "waiting"];
  let busy = (await threads({ statuses: active })).length > 0;
  // On expiry allow time to collect a finished delegate's result. Manual returns can happen
  // immediately once all active and waiting turns have settled.
  if (!busy && since) {
    const recent = await threads({});
    busy = recent.some((thread) => !(Date.parse(thread.updatedAt) < Number(since) * 1000));
  }
  console.log(busy ? "busy" : "idle");
} else {
  const { projects }: { projects: Array<{ id: string; workspaceRoot: string }> } = await call(
    "t3_project_list",
    {},
  );
  const suffix = `/${fleet.project.dir}`;
  console.log(projects.find((each) => each.workspaceRoot.endsWith(suffix))?.id ?? "NONE");
}
