#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script; it does not use Effect.
// One command for everything the scripts ask of the sandbox platform, plus the fleet settings. The
// platform itself is behind a driver: drivers/fly-sprites.mjs, or the module fleet.json names.
// DRIVER.md has the contract.
//
//   sprite-api.mjs get <name>                  the machine's record (null when it does not exist)
//   sprite-api.mjs create <name> [label]       create it (needs approval)
//   sprite-api.mjs delete <name>               delete it (needs approval)
//   sprite-api.mjs configure <name> <json>     set label, or cpus + ramGiB + alwaysOn (needs approval)
//   sprite-api.mjs expose <name> [t3|dev]      open its T3 address or dev ports (needs approval)
//   sprite-api.mjs run <name> <script> [secs]  run a bash script in it and print its output
//   sprite-api.mjs script <name> <local script> [args]  run a local script there; exits with its status
//   sprite-api.mjs put <name> <remote> <local> [mode]   copy a local text file into it
//   sprite-api.mjs checkpoint <name> [id]      take a checkpoint (needs approval)
//   sprite-api.mjs checkpoints <name>          list checkpoints
//   sprite-api.mjs fork <source> <checkpoint> <new name>   fork a checkpoint (needs approval)
//   sprite-api.mjs can <verb>                  exit 0 when the driver has this optional verb
//   sprite-api.mjs raw <METHOD> <path> [json]  any Sprites API call (Fly only; SPRITE_NAME names it)
//   sprite-api.mjs config json|shell|guest     print the checked fleet settings; no network
//
// SPRITES_API_CONFIG names the API config (default ~/.config/sprites/api.json). Fleet settings are
// in ~/.config/sprites/fleet.json. README.md describes both.
//
// Exit status: 2 the call failed, 3 a person has to approve it first, 64 usage.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const HOME = NodeOS.homedir();
const CFG = NodePath.join(HOME, ".config/sprites");

const DEFAULTS = {
  template: "v2-golden",
  autoApprovePrefix: "v2-",
  cpus: 16,
  ramGiB: 32,
  t3Bin: "~/.local/bin/t3",
  t3Base: "~/.t3",
  t3Url: "http://127.0.0.1:3773",
  t3Login: "",
  driver: "",
  apiTransport: "",
  hostSuffix: ".sprites.app",
  guestHome: "/home/sprite",
  hooksDir: "~/.config/sprites/hooks",
  requiredHooks: [],
  gateOnly: [],
  publicDevUrls: false,
  reserveReceiver: false,
  agentPackages: ["@anthropic-ai/claude-code", "@openai/codex"],
  project: {
    repo: "",
    branch: "main",
    dir: "work/project",
    title: "Project",
    install: "",
    dev: "",
  },
};
const PATHS = ["t3Bin", "t3Base", "t3Login", "driver", "apiTransport", "hooksDir"];
/** Hooks that only make sense together: a credential that is issued must also be revocable. */
const CREDENTIAL_HOOKS = ["credential-issue", "credential-revoke", "credential-absent"];
/** Read as text and sent to the worker, so it needs no execute bit. */
const TEXT_HOOKS = new Set(["gate.sh"]);

function checked(defaults, given, where) {
  const result = { ...defaults };
  for (const [key, value] of Object.entries(given)) {
    const want = defaults[key];
    if (want === undefined) throw new Error(`${where}: unknown setting ${key}`);
    if (
      typeof value !== typeof want ||
      Array.isArray(value) !== Array.isArray(want) ||
      value === null
    )
      throw new Error(`${where}: ${key} has the wrong type`);
    if (Array.isArray(value) && !value.every((item) => typeof item === "string"))
      throw new Error(`${where}: ${key} must list strings`);
    result[key] =
      typeof want === "object" && !Array.isArray(want)
        ? checked(want, value, `${where}: ${key}`)
        : value;
  }
  return result;
}

/** Reads fleet.json. A missing file means the defaults; anything wrong in it is an error. */
export function fleetConfig() {
  const file = process.env.SPRITES_FLEET_CONFIG ?? NodePath.join(CFG, "fleet.json");
  let given = {};
  if (NodeFS.existsSync(file)) given = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (typeof given !== "object" || given === null || Array.isArray(given))
    throw new Error("fleet.json: expected an object");
  const fleet = checked(DEFAULTS, given, "fleet.json");
  for (const key of PATHS) {
    fleet[key] = fleet[key].replace(/^~(?=\/|$)/, HOME);
    if (fleet[key] !== "" && !NodePath.isAbsolute(fleet[key]))
      throw new Error(`fleet.json: ${key} must be an absolute path`);
  }
  const bad = (key) => new Error(`fleet.json: ${key} is not valid`);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fleet.template) || fleet.template.startsWith("v2-release-"))
    throw bad("template");
  for (const key of ["cpus", "ramGiB"])
    if (!Number.isInteger(fleet[key]) || fleet[key] < 1 || fleet[key] > 99) throw bad(key);
  if (!/^(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(fleet.hostSuffix)) throw bad("hostSuffix");
  if (!/^(\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/.test(fleet.guestHome)) throw bad("guestHome");
  const { project } = fleet;
  // The front proxy shares files only from ~/work and T3's worktrees, so projects live there.
  if (!/^work(\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/.test(project.dir)) throw bad("project.dir");
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(project.branch)) throw bad("project.branch");
  if (
    project.repo !== "" &&
    !/^(https:\/\/|ssh:\/\/(git@)?|file:\/\/|git@)[^\s@]+$/.test(project.repo)
  )
    throw new Error("fleet.json: project.repo must be a clone URL without credentials");
  if (project.title === "" || /[\n\r]/.test(project.title)) throw bad("project.title");

  const hook = (name) => NodePath.join(fleet.hooksDir, name);
  const present = (name) => NodeFS.existsSync(hook(name));
  for (const name of fleet.requiredHooks)
    if (!present(name)) throw new Error(`required hook ${name} is missing from ${fleet.hooksDir}`);
  const credentials = CREDENTIAL_HOOKS.filter(present);
  if (credentials.length > 0 && credentials.length < CREDENTIAL_HOOKS.length)
    throw new Error(`install ${CREDENTIAL_HOOKS.join(", ")} together`);
  if (NodeFS.existsSync(fleet.hooksDir)) {
    // A hook that lost its execute bit must not read as "no hook".
    for (const entry of NodeFS.readdirSync(fleet.hooksDir, { withFileTypes: true })) {
      if (entry.isDirectory() || TEXT_HOOKS.has(entry.name)) continue;
      try {
        NodeFS.accessSync(hook(entry.name), NodeFS.constants.X_OK);
      } catch {
        throw new Error(`hook ${entry.name} is not executable`);
      }
    }
  }
  return fleet;
}

const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function shellConfig(fleet) {
  const { project: _project, ...rest } = fleet;
  const lines = Object.entries(rest)
    .filter(([, value]) => !Array.isArray(value))
    .map(
      ([key, value]) =>
        `FLEET_${key.replace(/([a-z0-9])([A-Z][a-z])/g, "$1_$2").toUpperCase()}=${quote(value)}`,
    );
  return `${lines.join("\n")}\n`;
}

/** What a Sprite needs to know. It goes to every Sprite, so it never carries a secret. */
function guestConfig({ project, agentPackages }) {
  const lines = Object.entries(project).map(
    ([key, value]) => `FLEET_PROJECT_${key.toUpperCase()}=${quote(value)}`,
  );
  return `${lines.join("\n")}\nFLEET_AGENT_PACKAGES=${quote(agentPackages.join(" "))}\n`;
}

class ApprovalRequired extends Error {
  code = "approval-required";
}

const REQUIRED = ["get", "create", "destroy", "exec"];
const OPTIONAL = ["upload", "checkpoint", "checkpoints", "fork", "configure", "expose", "raw"];

async function openDriver(fleet) {
  const configFile = process.env.SPRITES_API_CONFIG || NodePath.join(CFG, "api.json");
  const config = NodeFS.existsSync(configFile)
    ? JSON.parse(NodeFS.readFileSync(configFile, "utf8"))
    : {};
  const file = fleet.driver || NodePath.join(import.meta.dirname, "drivers/fly-sprites.mjs");
  const { default: open } = await import(NodeURL.pathToFileURL(file).href);
  const driver = await open({ config, fleet });
  for (const verb of REQUIRED)
    if (typeof driver[verb] !== "function") throw new Error(`the driver has no ${verb}`);
  return driver;
}

async function main([cmd, ...args]) {
  const fleet = fleetConfig();
  if (cmd === "config") {
    const print = {
      json: () => `${JSON.stringify(fleet)}\n`,
      shell: () => shellConfig(fleet),
      guest: () => guestConfig(fleet),
    }[args[0]];
    if (!print) throw new Error("config json|shell|guest");
    process.stdout.write(print());
    return 0;
  }

  const driver = await openDriver(fleet);
  // An empty prefix approves nothing; it must not match every name.
  const prefix = process.env.SPRITE_AUTO_APPROVE ?? fleet.autoApprovePrefix;
  const autoApproved = (name) => Boolean(prefix && name?.startsWith(prefix));

  /** Lets a change through when its name is approved in advance or a person approves it. */
  function approve(action, name) {
    if (autoApproved(name)) return true;
    // A gateway that asks people itself decides, and throws "approval-required" when it must wait.
    if (driver.ownsApproval) return false;
    const hook = NodePath.join(fleet.hooksDir, "approve");
    if (name && NodeFS.existsSync(hook)) {
      const { status } = NodeChildProcess.spawnSync(hook, [action, name], {
        stdio: ["ignore", 2, 2],
      });
      if (status === 0) return true;
    }
    throw new ApprovalRequired(
      `approval needed to ${action} ${name ?? "(set SPRITE_NAME)"}; after a person approves, run again with SPRITE_AUTO_APPROVE set to that name`,
    );
  }
  const need = (verb) => {
    if (!driver[verb]) throw new Error(`this fleet's driver has no ${verb}`);
    return driver[verb].bind(driver);
  };
  const exec = (name, script, stdin, seconds) =>
    driver.exec({
      name,
      script,
      ...(stdin === undefined ? {} : { stdin }),
      timeoutSeconds: Number(seconds),
      approved: autoApproved(name),
    });
  const print = (value) => process.stdout.write(`${JSON.stringify(value ?? null, null, 1)}\n`);

  switch (cmd) {
    case "can":
      if (!OPTIONAL.includes(args[0])) throw new Error(`can: ${OPTIONAL.join("|")}`);
      return driver[args[0]] ? 0 : 1;
    case "get":
      print(await driver.get({ name: args[0] }));
      return 0;
    case "create": {
      const [name, label = ""] = args;
      const size = {
        cpus: Number(process.env.SPRITE_CPUS || fleet.cpus),
        ramGiB: Number(process.env.SPRITE_RAM_GB || fleet.ramGiB),
      };
      await driver.create({ name, label, ...size, approved: approve("create", name) });
      return 0;
    }
    case "delete":
      await driver.destroy({ name: args[0], approved: approve("delete", args[0]) });
      return 0;
    case "configure": {
      const [name, json] = args;
      const configure = need("configure");
      await configure({ ...JSON.parse(json), name, approved: approve("change", name) });
      return 0;
    }
    case "expose": {
      const [name, what = "t3", reservation] = args;
      if (what !== "t3" && what !== "dev") throw new Error("expose <name> [t3|dev]");
      const expose = need("expose");
      await expose({ name, dev: what === "dev", reservation, approved: approve("change", name) });
      return 0;
    }
    case "run": {
      const [name, script, seconds] = args;
      const out = await exec(name, script, undefined, seconds ?? 110);
      process.stdout.write(out.stdout ?? "");
      process.stderr.write(out.stderr ?? "");
      return 0;
    }
    case "script": {
      // Nothing is left in the Sprite. The script's status comes back on a marker line only this
      // call knows, so output cannot be mistaken for it.
      const [name, local, ...rest] = args;
      const marker = `__exit_${NodeCrypto.randomBytes(8).toString("hex")}=`;
      const out = await exec(
        name,
        `bash -s -- ${rest.map(quote).join(" ")}; echo "${marker}$?"`,
        NodeFS.readFileSync(local, "utf8"),
        process.env.SPRITE_RUN_SECONDS ?? 110,
      );
      const text = String(out.stdout ?? "");
      const status = text.match(new RegExp(`${marker}(\\d+)`));
      process.stdout.write(
        text
          .replace(new RegExp(`${marker}\\d+\\n?`), "")
          .split("\n")
          .filter((line) => !/bind: warning: line editing/.test(line))
          .join("\n"),
      );
      process.stderr.write(out.stderr ?? "");
      return status ? Number(status[1]) : 2;
    }
    case "put": {
      const [name, remote, local, mode = "644"] = args;
      if (!/^[0-7]{3,4}$/.test(mode)) throw new Error("mode must be octal");
      const data = NodeFS.readFileSync(local, "utf8");
      if (driver.upload) {
        await driver.upload({ name, path: remote, data, mode, approved: autoApproved(name) });
        return 0;
      }
      const to = quote(remote);
      const out = await exec(
        name,
        `set -e; cd "$HOME"; mkdir -p "$(dirname ${to})"; (umask 077; cat > ${to}.part); chmod ${mode} ${to}.part; mv ${to}.part ${to}; echo "bytes=$(wc -c < ${to} | tr -d ' ')"`,
        data,
        110,
      );
      const { size } = NodeFS.statSync(local);
      if (!new RegExp(`bytes=${size}\\b`).test(String(out.stdout ?? "")))
        throw new Error(`put ${remote}: the copy is not ${size} bytes`);
      return 0;
    }
    case "checkpoint": {
      const [name, id] = args;
      print(await need("checkpoint")({ name, id, approved: approve("checkpoint", name) }));
      return 0;
    }
    case "checkpoints":
      print(await need("checkpoints")({ name: args[0] }));
      return 0;
    case "fork": {
      const [source, checkpoint, name] = args;
      print(await need("fork")({ source, checkpoint, name, approved: approve("fork", name) }));
      return 0;
    }
    case "raw": {
      const [method, path, json] = args;
      const verb = method.toUpperCase();
      const raw = need("raw");
      const name = process.env.SPRITE_NAME;
      const answer = await raw({
        method: verb,
        path,
        ...(json ? { body: JSON.parse(json) } : {}),
        name,
        approved: verb === "GET" ? false : approve("change", name),
      });
      print(answer);
      return verb !== "GET" && answer.status >= 300 ? 2 : 0;
    }
    default:
      console.error(
        "usage: sprite-api.mjs get|create|delete|configure|expose|run|script|put|checkpoint|checkpoints|fork|can|raw|config ...",
      );
      return 64;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`sprite-api: ${error.message}`);
    process.exitCode = error.code === "approval-required" ? 3 : 2;
  }
}
