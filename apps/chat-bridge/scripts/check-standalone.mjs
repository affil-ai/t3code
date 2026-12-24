#!/usr/bin/env node
// Run a real directory export, with no workspaces, parent dependencies, or service identity.
import * as NodeAssert from "node:assert";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { checkConversation } from "./check-conversation.mjs";

const root = NodePath.resolve(import.meta.dirname, "..");
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-alone-"));
const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
const env = { PATH: process.env.PATH, HOME: dir, CI: "true", NO_COLOR: "1" };
const npm = (...args) =>
  NodeChildProcess.execFileSync("npm", args, { cwd: dir, env, stdio: "inherit" });
try {
  for (const file of ["package.json", "package-lock.json", ...manifest.files]) {
    NodeFS.cpSync(NodePath.join(root, file), NodePath.join(dir, file), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  const lock = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package-lock.json"), "utf8"));
  for (const [name, entry] of Object.entries(lock.packages)) {
    NodeAssert.strict(
      !entry.link && !name.includes("../"),
      "Dependencies must install outside the workspace",
    );
    NodeAssert.strict(!/(^|\/)convex$/.test(name), "A private integration SDK entered the install");
  }
  NodeAssert.strict(
    !NodeFS.existsSync(NodePath.join(dir, "..", "node_modules")),
    "Pick an isolated temp directory",
  );
  npm("ci", "--ignore-scripts", "--no-audit", "--no-fund");
  npm("run", "typecheck");
  npm("test");
  // Exercise the production import graph independently of the test runner.
  npm("prune", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund");
  const guard = NodePath.join(dir, "guard.mjs");
  NodeFS.writeFileSync(
    guard,
    `
    import { registerHooks } from "node:module";
    import { Socket } from "node:net";
    const reject = (what) => { process.stderr.write("Unexpected " + what + "\\n"); process.exit(9); };
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (process.env.TEST_LOOPBACK !== "1" || options.host !== "127.0.0.1") reject("network access");
      return connect.apply(this, args);
    };
    registerHooks({ resolve(name, context, next) {
      if (name === "convex" || name.startsWith("convex/") || name.includes("/office/")) reject("application dependency");
      return next(name, context);
    } });
  `,
  );
  const output = NodeChildProcess.execFileSync(
    process.execPath,
    ["--import", guard, "src/bin.ts", "manifest", "--name", "Example"],
    { cwd: dir, env, encoding: "utf8" },
  );
  const slack = JSON.parse(output);
  NodeAssert.strict.equal(slack.settings.socket_mode_enabled, true);
  NodeAssert.strict.equal(slack.display_information.name, "Example");
  NodeAssert.ok(slack.oauth_config.scopes.bot.includes("reactions:read"));
  for (const event of ["reaction_added", "reaction_removed"]) {
    NodeAssert.ok(slack.settings.event_subscriptions.bot_events.includes(event));
  }
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "bridge.db"));
  db.exec(
    "CREATE TABLE outbound_send (event_id, chat_thread_key, state, at); INSERT INTO outbound_send VALUES ('a','slack:C1:1.2','held',42), ('b','slack:C1:1.2','sent',43)",
  );
  db.close();
  const held = NodeChildProcess.execFileSync(
    process.execPath,
    ["--import", guard, "src/bin.ts", "held-sends"],
    {
      cwd: dir,
      env: { ...env, T3_CHAT_BRIDGE_HOME: dir },
      encoding: "utf8",
    },
  );
  NodeAssert.strict.deepEqual(JSON.parse(held), [
    { eventId: "a", chatThreadKey: "slack:C1:1.2", at: 42 },
  ]);
  // The installed thread-mail command must never guess where to send its bearer.
  const mailHome = NodePath.join(dir, "mail-test");
  const mailConfig = NodePath.join(mailHome, ".config/chat-bridge");
  NodeFS.mkdirSync(mailConfig, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(mailHome, ".t3/userdata"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(mailHome, ".t3/userdata/environment-id"), "fixture");
  NodeFS.writeFileSync(NodePath.join(mailConfig, "tools-token"), "fixture-only");
  const target = NodePath.join(mailConfig, "thread-mail-url");
  const mailCheck = () =>
    NodeChildProcess.spawnSync(
      process.execPath,
      ["--import", guard, "src/thread-mail.mjs", "check"],
      { cwd: dir, env: { ...env, HOME: mailHome }, encoding: "utf8" },
    );
  for (const invalid of [
    undefined,
    "http://example.org/mcp/thread-mail",
    "https://example.org/wrong",
  ]) {
    if (invalid) NodeFS.writeFileSync(target, invalid);
    const result = mailCheck();
    NodeAssert.strict.equal(result.status, 1);
    NodeAssert.strict.match(result.stderr, /thread-mail-url/);
  }
  NodeFS.writeFileSync(target, "https://bridge.example.org/mcp/thread-mail");
  const originalGuard = NodeFS.readFileSync(guard, "utf8");
  NodeFS.appendFileSync(
    guard,
    `
    globalThis.fetch = async (url, request) => {
      if (String(url) !== "https://bridge.example.org/mcp/thread-mail" ||
          request.headers.authorization !== "Bearer fixture-only" ||
          request.redirect !== "error") reject("thread-mail destination");
      return Response.json({ok:true});
    };
  `,
  );
  const result = mailCheck();
  NodeAssert.strict.equal(result.status, 0, result.stderr);
  NodeAssert.strict.deepEqual(JSON.parse(result.stdout), { ok: true });
  NodeFS.writeFileSync(guard, originalGuard);
  await checkConversation(dir);
  console.log("Clean install, typecheck, tests and isolated production CLI passed");
} finally {
  NodeFS.rmSync(dir, { recursive: true, force: true });
}
