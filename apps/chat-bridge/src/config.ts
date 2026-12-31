// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * The bridge's settings file. Secrets never go here: Slack tokens come from
 * the environment, and the T3 login is saved separately by `login`.
 */
import type { MachineFiles } from "./machineFiles.ts";
import type { ModelSelection } from "./modelCommand.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ChannelRoute, PoolMachine, ThreadRoute } from "./platform.ts";
import { parsePeerConfig, type PeerConfig } from "./peer/index.ts";
import type { ReadOnlyBase } from "./readOnlyBase.ts";

export interface BridgeConfig {
  /** The T3 server's origin, such as `http://127.0.0.1:3773`. */
  readonly t3Url: string;
  /** Pins thread and project calls to this environment on the configured server. */
  readonly t3EnvironmentId?: string | undefined;
  /**
   * Which T3 project a mention in each Slack channel starts its thread in. A
   * channel may have several entries; the first whose `match` the message
   * contains, or the first without `match`, wins.
   */
  readonly channelProjects: ReadonlyArray<ChannelRoute>;
  /** The T3 project a direct message to the bot starts its thread in. Omit to ignore direct messages. */
  readonly dmProjectId?: string | undefined;
  /** The linked machine `dmProjectId` is on. Omit for the T3 server itself. */
  readonly dmEnvironmentId?: string | undefined;
  /**
   * Named lists of linked machines. A route that names one with `pool` starts each new chat
   * on its least loaded machine that answers; a thread stays where it started.
   */
  readonly pools: Readonly<Record<string, ReadonlyArray<PoolMachine>>>;
  /** The pool direct messages without a `dmMachines` entry start on, in place of `dmEnvironmentId`. */
  readonly dmPool?: ReadonlyArray<PoolMachine> | undefined;
  readonly peer?: PeerConfig | undefined;
  /**
   * Linked machines kept ready for direct messages, one person each. An entry with a `userId`
   * is that person's. Anyone else's first direct message takes a free unnamed one for good;
   * with none free, theirs go to `dmProjectId`.
   */
  readonly dmMachines: ReadonlyArray<DmMachine>;
  /** Start each direct-message thread in a new worktree from this branch. Omit to use the project root. */
  readonly dmWorktreeFrom?: string | undefined;
  /** Slack user ids who may use the bot. Everyone else gets a short refusal. */
  readonly allowedUserIds: ReadonlyArray<string>;
  /** Also allow every full member of the workspace. Off unless set to true. */
  readonly allowEveryone: boolean;
  /** `steer` joins a reply to the run in flight; `queue` runs it after. */
  /**
   * Linked machines that serve their workspace files to the bridge, by environment id, so
   * `chat_post` can send a file from a thread that runs there.
   */
  readonly machines: Readonly<Record<string, MachineFiles>>;
  /**
   * Linked machines that keep a commit of links into a read-only checkout, by environment id. An
   * read-only job that only reads the repository starts its worktree from it there, while the
   * machine confirms it; anywhere else it starts as its route says.
   */
  readonly readOnlyBases: Readonly<Record<string, ReadOnlyBase>>;
  /**
   * Wake each machine in `machines` when one of its T3 scheduled tasks is due, and hold it awake
   * until the run ends. On by default when `machines` has any; `scheduleWakes: false` turns it off.
   */
  readonly scheduleWakes: boolean;
  /** The longest one wake holds a machine, in minutes. Default 30. */
  readonly scheduleWakeMaxMinutes: number;
  /** The shortest one wake holds a machine before deciding, in seconds, so T3 can start the run. Default 20. */
  readonly scheduleWakeMinSeconds: number;
  /** The port of the `chat_post` / `chat_react` MCP server on 127.0.0.1. */
  readonly toolsPort: number;
  /**
   * The address the chat-tools server binds. `127.0.0.1` unless set. Another address
   * serves agents on other machines, and then `T3_CHAT_BRIDGE_TOOLS_TOKEN` must be set:
   * callers that aren't on this machine send it as a bearer token.
   */
  readonly toolsHost: string;
  /**
   * Serve `slack_start` and `linear_start`. Off unless set to true: they take no chat
   * key, so every agent on the T3 server could call them.
   */
  readonly startTools: boolean;
  /** Enable the signed-in fleet file and message relay. */
  readonly threadMail?: boolean;
  readonly agentChats?: boolean;
  /** For new threads; T3 caps it at what the login was granted. Omit for T3's default. */
  readonly runtimeMode?: string | undefined;
  /**
   * For new threads, such as `{ "instanceId": "claudeAgent", "model": "claude-opus-5-5",
   * "options": [{ "id": "effort", "value": "medium" }] }`. Omit for the project's default.
   */
  readonly modelSelection?: ModelSelection | undefined;
  /**
   * Defaults this bridge used before `modelSelection`. A thread with no followed model that
   * is on one of these never got its chat's model either, so it switches like one on the
   * current default.
   */
  readonly formerModelSelections?: ReadonlyArray<ModelSelection> | undefined;
  /** iMessage through `t3-imessage` on a Mac. Omit to run without iMessage. */
  readonly imessage?: ImessageConfig | undefined;
  /** Linear agent sessions. Omit to run without Linear. Its secrets come from the environment. */
  readonly linear?: LinearConfig | undefined;
  readonly slack: SlackConfig;
}

export interface SlackConfig {
  readonly transport: "socket" | "http";
  readonly httpPort?: number;
  /** Independent of the delivery mechanism. Default to full workspace members. */
  readonly eligibility: "workspace" | "person";
  readonly noReactionUserIds: ReadonlyArray<string>;
  /**
   * Other apps' bots whose messages reach the agent, by bot user id (U…) or bot id (B…).
   * Only in a Slack thread already bound to a T3 thread, as an aside: they never start a
   * chat or ask for an answer. Every other bot's message is dropped.
   */
  readonly deliverBots: ReadonlyArray<string>;
  /**
   * Continue a thread the bot posted in when the bridge has no record of it: a reply there
   * starts a new T3 thread that reads the Slack thread first. For a bridge started without
   * the database of the one it replaces. Off unless true.
   */
  readonly adoptOwnThreads: boolean;
  /**
   * Serve every channel the bot is a member of, except Slack Connect channels: a mention in
   * one without a `channelProjects` entry starts its thread on this route, and `slack_start`
   * may post there. Omit to serve only `channelProjects`.
   */
  readonly memberChannels?: ThreadRoute | undefined;
}

export interface LinearConfig {
  /** The app's name in Linear, as people @mention it, such as "assistant". */
  readonly botName: string;
  /** The loopback port of the webhook server; public ingress forwards `webhookPath` to it. */
  readonly webhookPort: number;
  readonly webhookPath: string;
  /** Where a session on an issue of a team without its own route starts its thread. */
  readonly defaultRoute: ThreadRoute;
  /** Per-team routes, by team key (the "ENG" in ENG-123). */
  readonly teams: ReadonlyArray<ThreadRoute & { readonly team: string }>;
  /** Linear user ids that may use the agent; with `allowEveryone`, anyone in the workspace. */
  readonly allowedUserIds: ReadonlyArray<string>;
  /** On by default: anyone in the Linear workspace who can mention the app may use it. */
  readonly allowEveryone: boolean;
}

export interface ImessageConfig {
  /** Where `t3-imessage` listens, usually an SSH tunnel to the Mac: `127.0.0.1:47821`. */
  readonly host: string;
  readonly port: number;
  /** Where each new conversation starts its thread: a project, and optionally a new worktree and a note. */
  readonly route: ThreadRoute;
  /** Phone numbers and emails, as Messages shows them, that may use the bot. */
  readonly allowedHandles: ReadonlyArray<string>;
  /** Also allow anyone who messages the account. Off unless set to true. */
  readonly allowEveryone: boolean;
  /** Messages services to read. Default `["iMessage"]`; others, such as SMS, are left alone. */
  readonly services: ReadonlyArray<string>;
  /** On the very first start, also answer messages after this Messages row id. */
  readonly startAfterRowId?: number | undefined;
  /**
   * Let the agent send tapbacks. They need imsg's private Messages bridge (SIP
   * off on the Mac, then `imsg launch`), and stay off until it runs. Default off.
   */
  readonly outboundReactions: boolean;
}

export const DEFAULT_TOOLS_PORT = 3920;

export function dataDir(): string {
  return process.env.T3_CHAT_BRIDGE_HOME ?? NodePath.join(NodeOS.homedir(), ".t3-chat-bridge");
}

class ConfigError extends Error {}

const fail = (message: string): never => {
  throw new ConfigError(message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown, field: string): Array<string> =>
  Array.isArray(value) && value.every((each) => typeof each === "string" && each !== "")
    ? value
    : fail(`${field} must be a list of ids.`);

const optionalText = (entry: Record<string, unknown>, field: string): string | undefined => {
  const value = entry[field];
  if (value === undefined) return undefined;
  return typeof value === "string" && value.trim() !== ""
    ? value
    : fail(`${field} must be non-empty text.`);
};

type Pools = Readonly<Record<string, ReadonlyArray<PoolMachine>>>;

function parsePools(raw: unknown): Pools {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return fail("pools must be an object of machine lists, keyed by name.");
  const pools: Record<string, ReadonlyArray<PoolMachine>> = {};
  for (const [name, list] of Object.entries(raw)) {
    if (!Array.isArray(list) || list.length === 0)
      return fail(`pools.${name} must be a list with at least one machine.`);
    pools[name] = list.map((entry: unknown) => {
      if (
        !isRecord(entry) ||
        typeof entry.environmentId !== "string" ||
        entry.environmentId === "" ||
        typeof entry.projectId !== "string" ||
        entry.projectId === ""
      )
        return fail(`Each pools.${name} entry needs an environmentId and a projectId.`);
      return { environmentId: entry.environmentId, projectId: entry.projectId };
    });
    if (new Set(pools[name]!.map((each) => each.environmentId)).size !== pools[name]!.length)
      return fail(`pools.${name} names a machine twice.`);
  }
  return pools;
}

/** The pool a route names, or nothing. A pooled route takes its machine and project from the pool. */
function poolOf(
  entry: Record<string, unknown>,
  pools: Pools,
  field: string,
): ReadonlyArray<PoolMachine> | undefined {
  const name = entry.pool;
  if (name === undefined) return undefined;
  if (typeof name !== "string" || pools[name] === undefined)
    return fail(`${field}.pool must name an entry of pools.`);
  if (entry.environmentId !== undefined)
    return fail(`${field} has both pool and environmentId; keep one.`);
  return pools[name];
}

/** `projectId`, `environmentId` and `pool` of a route; a pool's first member stands in until one is chosen. */
function routeTarget(
  entry: Record<string, unknown>,
  pools: Pools,
  field: string,
): Pick<ThreadRoute, "projectId" | "environmentId" | "pool"> {
  const pool = poolOf(entry, pools, field);
  if (pool !== undefined)
    return { projectId: pool[0]!.projectId, environmentId: pool[0]!.environmentId, pool };
  const environmentId = optionalText(entry, "environmentId");
  return {
    projectId: entry.projectId as string,
    ...(environmentId === undefined ? {} : { environmentId }),
  };
}

function parseRoute(entry: unknown, pools: Pools = {}): ChannelRoute {
  if (
    !isRecord(entry) ||
    typeof entry.channelId !== "string" ||
    (typeof entry.projectId !== "string" && entry.pool === undefined)
  )
    return fail("Each channelProjects entry needs channelId and projectId (or pool).");
  const match = optionalText(entry, "match");
  if (entry.routePeer !== undefined && typeof entry.routePeer !== "boolean")
    return fail("routePeer must be boolean.");
  const worktreeFrom = optionalText(entry, "worktreeFrom");
  const note = optionalText(entry, "note");
  return {
    channelId: entry.channelId,
    ...routeTarget(entry, pools, `channelProjects ${entry.channelId}`),
    ...(entry.routePeer === true ? { routePeer: true } : {}),
    ...(match === undefined ? {} : { match }),
    ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
    ...(note === undefined ? {} : { note }),
  };
}

function parseImessage(raw: unknown): ImessageConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return fail("imessage must be an object.");
  const host = raw.host ?? "127.0.0.1";
  const port = raw.port ?? 47821;
  if (typeof host !== "string" || host === "") fail("imessage.host must be a host name.");
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0) {
    fail("imessage.port must be a port number.");
  }
  if (typeof raw.projectId !== "string" || raw.projectId === "") {
    fail("imessage.projectId is required.");
  }
  for (const field of ["allowEveryone", "outboundReactions"]) {
    if (raw[field] !== undefined && typeof raw[field] !== "boolean") {
      fail(`imessage.${field} must be true or false.`);
    }
  }
  if (
    raw.startAfterRowId !== undefined &&
    (typeof raw.startAfterRowId !== "number" || !Number.isInteger(raw.startAfterRowId))
  ) {
    fail("imessage.startAfterRowId must be a whole number.");
  }
  const worktreeFrom = optionalText(raw, "worktreeFrom");
  const note = optionalText(raw, "note");
  return {
    host: host as string,
    port: port as number,
    route: {
      projectId: raw.projectId as string,
      ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
      ...(note === undefined ? {} : { note }),
    },
    allowedHandles:
      raw.allowedHandles === undefined
        ? []
        : stringList(raw.allowedHandles, "imessage.allowedHandles"),
    allowEveryone: raw.allowEveryone === true,
    services:
      raw.services === undefined ? ["iMessage"] : stringList(raw.services, "imessage.services"),
    startAfterRowId: raw.startAfterRowId as number | undefined,
    outboundReactions: raw.outboundReactions === true,
  };
}

function parseThreadRoute(
  raw: Record<string, unknown>,
  field: string,
  pools: Pools = {},
): ThreadRoute {
  if (raw.pool === undefined && (typeof raw.projectId !== "string" || raw.projectId === ""))
    fail(`${field}.projectId is required.`);
  const worktreeFrom = optionalText(raw, "worktreeFrom");
  const note = optionalText(raw, "note");
  return {
    ...routeTarget(raw, pools, field),
    ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
    ...(note === undefined ? {} : { note }),
  };
}

function parseLinear(raw: unknown): LinearConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return fail("linear must be an object.");
  const port = raw.webhookPort ?? 3930;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0) {
    fail("linear.webhookPort must be a port number.");
  }
  const path = raw.webhookPath ?? "/linear/webhook";
  if (typeof path !== "string" || !path.startsWith("/"))
    fail("linear.webhookPath must start with /.");
  if (raw.allowEveryone !== undefined && typeof raw.allowEveryone !== "boolean") {
    fail("linear.allowEveryone must be true or false.");
  }
  const teams = raw.teams ?? [];
  if (!Array.isArray(teams)) fail("linear.teams must be a list.");
  return {
    botName: typeof raw.botName === "string" && raw.botName !== "" ? raw.botName : "assistant",
    webhookPort: port as number,
    webhookPath: path as string,
    defaultRoute: parseThreadRoute(raw, "linear"),
    teams: (teams as Array<unknown>).map((entry) => {
      if (!isRecord(entry) || typeof entry.team !== "string" || entry.team === "") {
        return fail("Each linear.teams entry needs a team key.");
      }
      return { team: entry.team, ...parseThreadRoute(entry, `linear.teams ${entry.team}`) };
    }),
    allowedUserIds:
      raw.allowedUserIds === undefined
        ? []
        : stringList(raw.allowedUserIds, "linear.allowedUserIds"),
    allowEveryone: raw.allowEveryone !== false,
  };
}

function parseSlack(raw: unknown, pools: Pools = {}): SlackConfig {
  if (raw === undefined) raw = {};
  if (!isRecord(raw)) return fail("slack must be an object.");
  if (raw.transport !== undefined && raw.transport !== "socket" && raw.transport !== "http")
    return fail(
      'slack.transport must be "socket" or "http". Migrate webhook delivery before switching.',
    );
  if (
    raw.httpPort !== undefined &&
    (raw.transport !== "http" ||
      typeof raw.httpPort !== "number" ||
      !Number.isInteger(raw.httpPort) ||
      raw.httpPort < 1 ||
      raw.httpPort > 65535)
  )
    return fail("slack.httpPort requires HTTP mode and a port number.");
  if (
    raw.eligibility !== undefined &&
    raw.eligibility !== "workspace" &&
    raw.eligibility !== "person"
  )
    return fail('slack.eligibility must be "workspace" or "person".');
  return {
    ...(raw.transport === "http"
      ? { transport: "http" as const, httpPort: Number(raw.httpPort ?? 3940) }
      : { transport: "socket" as const }),
    eligibility: raw.eligibility === "person" ? "person" : "workspace",
    noReactionUserIds:
      raw.noReactionUserIds === undefined
        ? []
        : stringList(raw.noReactionUserIds, "slack.noReactionUserIds"),
    deliverBots:
      raw.deliverBots === undefined ? [] : stringList(raw.deliverBots, "slack.deliverBots"),
    adoptOwnThreads: raw.adoptOwnThreads === true,
    ...(raw.memberChannels === undefined
      ? {}
      : {
          memberChannels: isRecord(raw.memberChannels)
            ? parseThreadRoute(raw.memberChannels, "slack.memberChannels", pools)
            : fail("slack.memberChannels must be an object."),
        }),
  };
}

export function parseConfig(raw: unknown): BridgeConfig {
  if (!isRecord(raw)) return fail("The config must be a JSON object.");
  const t3Url = typeof raw.t3Url === "string" ? raw.t3Url : fail("t3Url is required.");
  if (!URL.canParse(t3Url)) fail(`t3Url is not a URL: ${t3Url}`);
  const pools = parsePools(raw.pools);
  const channelProjects = Array.isArray(raw.channelProjects)
    ? raw.channelProjects.map((entry) => parseRoute(entry, pools))
    : fail("channelProjects must be a list.");
  // Follow-ups always steer the run in flight; the old setting is accepted only as "steer".
  if (raw.followUpMode !== undefined && raw.followUpMode !== "steer") {
    fail("followUpMode was removed: replies always steer the run in flight. Remove the setting.");
  }
  const toolsPort = raw.toolsPort ?? DEFAULT_TOOLS_PORT;
  if (typeof toolsPort !== "number" || !Number.isInteger(toolsPort) || toolsPort <= 0) {
    fail("toolsPort must be a port number.");
  }
  if (
    raw.dmProjectId !== undefined &&
    (typeof raw.dmProjectId !== "string" || raw.dmProjectId === "")
  ) {
    fail("dmProjectId must be a project id.");
  }
  const dmWorktreeFrom = optionalText(raw, "dmWorktreeFrom");
  const dmPool =
    raw.dmPool === undefined ? undefined : poolOf({ pool: raw.dmPool }, pools, "dmPool");
  if (dmPool !== undefined && raw.dmEnvironmentId !== undefined)
    fail("dmPool replaces dmEnvironmentId; keep one.");
  if (dmWorktreeFrom !== undefined && raw.dmProjectId === undefined && dmPool === undefined) {
    fail("dmWorktreeFrom needs dmProjectId.");
  }
  if (raw.allowEveryone !== undefined && typeof raw.allowEveryone !== "boolean") {
    fail("allowEveryone must be true or false.");
  }
  if (raw.scheduleWakes !== undefined && typeof raw.scheduleWakes !== "boolean") {
    fail("scheduleWakes must be true or false.");
  }
  const scheduleWakeMaxMinutes = raw.scheduleWakeMaxMinutes ?? 30;
  if (typeof scheduleWakeMaxMinutes !== "number" || !(scheduleWakeMaxMinutes > 0)) {
    fail("scheduleWakeMaxMinutes must be a positive number of minutes.");
  }
  const scheduleWakeMinSeconds = raw.scheduleWakeMinSeconds ?? 20;
  if (typeof scheduleWakeMinSeconds !== "number" || !(scheduleWakeMinSeconds >= 0)) {
    fail("scheduleWakeMinSeconds must be a number of seconds.");
  }
  if (raw.startTools !== undefined && typeof raw.startTools !== "boolean") {
    fail("startTools must be true or false.");
  }
  if (raw.runtimeMode !== undefined && typeof raw.runtimeMode !== "string") {
    fail("runtimeMode must be a string.");
  }
  if (
    raw.modelSelection !== undefined &&
    (!isRecord(raw.modelSelection) ||
      typeof raw.modelSelection.instanceId !== "string" ||
      typeof raw.modelSelection.model !== "string" ||
      (raw.modelSelection.options !== undefined && !Array.isArray(raw.modelSelection.options)))
  ) {
    fail("modelSelection needs an instanceId and a model, and options must be a list.");
  }
  if (
    raw.formerModelSelections !== undefined &&
    (!Array.isArray(raw.formerModelSelections) ||
      raw.formerModelSelections.some(
        (each) =>
          !isRecord(each) ||
          typeof each.instanceId !== "string" ||
          typeof each.model !== "string" ||
          (each.options !== undefined &&
            (!Array.isArray(each.options) ||
              each.options.some((option) => !isRecord(option) || typeof option.id !== "string"))),
      ))
  ) {
    fail("formerModelSelections must be a list of model selections.");
  }
  const machines = parseMachines(raw.machines);
  const peer = parsePeerConfig(raw.peer);
  const slack = parseSlack(raw.slack, pools);
  if (peer?.observe.signedActionIds?.length && slack.transport !== "http")
    fail("Signed peer actions require slack.transport set to http.");
  return {
    t3Url,
    t3EnvironmentId: optionalText(raw, "t3EnvironmentId"),
    channelProjects,
    dmProjectId: (raw.dmProjectId as string | undefined) ?? dmPool?.[0]!.projectId,
    dmWorktreeFrom,
    dmEnvironmentId: optionalText(raw, "dmEnvironmentId") ?? dmPool?.[0]!.environmentId,
    pools,
    ...(dmPool === undefined ? {} : { dmPool }),
    peer,
    dmMachines: parseDmMachines(raw.dmMachines),
    machines,
    readOnlyBases: parseReadOnlyBases(raw.readOnlyBases),
    scheduleWakes: raw.scheduleWakes !== false && Object.keys(machines).length > 0,
    scheduleWakeMaxMinutes: scheduleWakeMaxMinutes as number,
    scheduleWakeMinSeconds: scheduleWakeMinSeconds as number,
    allowedUserIds: stringList(raw.allowedUserIds, "allowedUserIds"),
    allowEveryone: raw.allowEveryone === true,
    toolsPort: toolsPort as number,
    toolsHost: optionalText(raw, "toolsHost") ?? "127.0.0.1",
    startTools: raw.startTools === true,
    ...(raw.agentChats === true ? { agentChats: true } : {}),
    ...(raw.threadMail === true ? { threadMail: true } : {}),
    runtimeMode: raw.runtimeMode as string | undefined,
    modelSelection: raw.modelSelection as ModelSelection | undefined,
    formerModelSelections: raw.formerModelSelections as ReadonlyArray<ModelSelection> | undefined,
    imessage: parseImessage(raw.imessage),
    linear: parseLinear(raw.linear),
    slack,
  };
}

function parseReadOnlyBases(raw: unknown): Readonly<Record<string, ReadOnlyBase>> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return fail("readOnlyBases must be an object keyed by environment id.");
  const bases: Record<string, ReadOnlyBase> = {};
  for (const [environmentId, entry] of Object.entries(raw)) {
    const { commit, readyFile } = isRecord(entry) ? entry : {};
    if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit))
      return fail(`readOnlyBases.${environmentId}.commit must be a full commit SHA.`);
    if (typeof readyFile !== "string" || !readyFile.startsWith("/"))
      return fail(`readOnlyBases.${environmentId}.readyFile must be an absolute path.`);
    bases[environmentId] = { commit, readyFile };
  }
  return bases;
}

function parseMachines(raw: unknown): Readonly<Record<string, MachineFiles>> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return fail("machines must be an object keyed by environment id.");
  }
  const machines: Record<string, MachineFiles> = {};
  for (const [environmentId, entry] of Object.entries(raw)) {
    const each = entry as { fileUrl?: unknown; keyFile?: unknown };
    if (typeof each?.fileUrl !== "string" || !URL.canParse(each.fileUrl)) {
      return fail(`machines.${environmentId}.fileUrl must be a URL.`);
    }
    if (typeof each.keyFile !== "string" || each.keyFile === "") {
      return fail(`machines.${environmentId}.keyFile must be a file path.`);
    }
    machines[environmentId] = { fileUrl: each.fileUrl, keyFile: each.keyFile };
  }
  return machines;
}

export interface DmMachine {
  readonly environmentId: string;
  readonly projectId: string;
  /** The Slack user this machine is for. */
  readonly userId?: string | undefined;
}

function parseDmMachines(raw: unknown): ReadonlyArray<DmMachine> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return fail("dmMachines must be a list.");
  const people = new Set<string>();
  const environments = new Set<string>();
  return raw.map((entry: unknown) => {
    const each = entry as { environmentId?: unknown; projectId?: unknown; userId?: unknown };
    if (typeof each?.environmentId !== "string" || typeof each.projectId !== "string") {
      return fail("Each dmMachines entry needs an environmentId and a projectId.");
    }
    if (
      !each.environmentId.trim() ||
      !each.projectId.trim() ||
      environments.has(each.environmentId)
    )
      return fail("Each dmMachines entry needs a unique environment and a project.");
    environments.add(each.environmentId);
    if (each.userId !== undefined) {
      if (typeof each.userId !== "string" || !each.userId.trim() || people.has(each.userId))
        return fail("A dmMachines userId must be a unique Slack user id.");
      people.add(each.userId);
    }
    return {
      environmentId: each.environmentId,
      projectId: each.projectId,
      ...(each.userId === undefined ? {} : { userId: each.userId }),
    };
  });
}

/** The route a direct message starts its thread on, or undefined when DMs are ignored. */
export const dmRoute = (config: BridgeConfig): ThreadRoute | undefined =>
  config.dmProjectId === undefined
    ? undefined
    : {
        projectId: config.dmProjectId,
        ...(config.dmEnvironmentId === undefined ? {} : { environmentId: config.dmEnvironmentId }),
        ...(config.dmPool === undefined ? {} : { pool: config.dmPool }),
        ...(config.dmWorktreeFrom === undefined ? {} : { worktreeFrom: config.dmWorktreeFrom }),
      };

export function loadConfig(file: string): BridgeConfig {
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch {
    return fail(`No config at ${file}. See apps/chat-bridge/README.md.`);
  }
  try {
    return parseConfig(JSON.parse(text));
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(`${file}: ${error.message}`);
    return fail(`${file} is not valid JSON.`);
  }
}

/** The settings a running bridge takes from a changed config file. Everything else is read at start. */
const ROUTING_FIELDS = [
  "channelProjects",
  "dmProjectId",
  "dmEnvironmentId",
  "dmWorktreeFrom",
  "dmMachines",
  "dmPool",
  "pools",
  "machines",
  "readOnlyBases",
] as const satisfies ReadonlyArray<keyof BridgeConfig>;

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * Copies `next`'s routing into `current`, in place, so everything that holds the running
 * config sees it: channel routes, the direct-message route and machines, pools, machine
 * file addresses and `slack.memberChannels`. Returns what changed, and which other
 * settings differ and still need a restart.
 */
export function applyRouting(
  current: BridgeConfig,
  next: BridgeConfig,
): { readonly changed: ReadonlyArray<string>; readonly needsRestart: ReadonlyArray<string> } {
  const target = current as { -readonly [K in keyof BridgeConfig]: BridgeConfig[K] };
  const changed: Array<string> = [];
  const needsRestart: Array<string> = [];
  const routing = new Set<string>(ROUTING_FIELDS);
  for (const field of ROUTING_FIELDS) {
    if (same(current[field], next[field])) continue;
    changed.push(field);
    (target as Record<string, unknown>)[field] = next[field];
  }
  const { memberChannels: currentMember, ...currentSlack } = current.slack;
  const { memberChannels: nextMember, ...nextSlack } = next.slack;
  if (!same(currentMember, nextMember)) {
    changed.push("slack.memberChannels");
    target.slack = {
      ...currentSlack,
      ...(nextMember === undefined ? {} : { memberChannels: nextMember }),
    };
  }
  if (!same(currentSlack, nextSlack)) needsRestart.push("slack");
  for (const field of new Set([...Object.keys(current), ...Object.keys(next)])) {
    if (routing.has(field) || field === "slack") continue;
    if (!same(current[field as keyof BridgeConfig], next[field as keyof BridgeConfig]))
      needsRestart.push(field);
  }
  return { changed, needsRestart };
}

/**
 * Reads the config file again and applies its routing to the running config. A file that
 * can't be read or is invalid changes nothing: the bridge keeps the routes it has.
 */
export function reloadRouting(
  file: string,
  current: BridgeConfig,
  log: (line: string) => void,
): boolean {
  let next: BridgeConfig;
  try {
    next = loadConfig(file);
  } catch (error) {
    log(
      `The config changed but can't be used; keeping the routes already loaded. ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  const { changed, needsRestart } = applyRouting(current, next);
  if (changed.length > 0)
    log(
      `Reloaded routing from the config (${changed.join(", ")}): ${current.channelProjects.length} channel route(s), ${current.dmMachines.length} direct-message machine(s), ${Object.keys(current.pools).length} pool(s). New chats use it from now; threads stay on their machines.`,
    );
  if (needsRestart.length > 0)
    log(`The config also changed ${needsRestart.join(", ")}; that needs a restart to apply.`);
  return changed.length > 0;
}
