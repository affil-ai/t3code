/** The optional local peer: one trusted process that hands work in and takes deliveries out. */
import type { ThreadRoute } from "../platform.ts";

export interface PeerConfig {
  /** The peer's platform id, and so the prefix of its conversations' keys, such as "support". */
  readonly name: string;
  /** As people and agents read it. */
  readonly displayName: string;
  /** Absolute. Its directory must be private to this user; it is created so when missing. */
  readonly socketPath: string;
  /** The environment variable holding the bearer token. Config never holds the token itself. */
  readonly tokenEnv: string;
  /** Where a new conversation of the peer starts its thread. */
  readonly route: ThreadRoute;
  /** Slack channels the peer may link conversations and send jobs to, and hears bindings of. */
  readonly channels: ReadonlyArray<string>;
  readonly observe: {
    /** Public channels whose messages the peer gets a copy of. */
    readonly channels: ReadonlyArray<string>;
    /** Buttons that are the peer's, by `action_id`. */
    readonly signedActionIds?: ReadonlyArray<string>;
    readonly signedDirectActionIds?: ReadonlyArray<string>;
    readonly actionIds: ReadonlyArray<string>;
    /** Shortcuts and modals that are the peer's, by `callback_id`. */
    readonly callbackIds: ReadonlyArray<string>;
    /** Pass on `response_url`, which lets its holder change the clicked message for 30 minutes. */
    readonly responseUrls: boolean;
  };
}

const RESERVED = new Set(["slack", "imessage", "linear"]);
/** `sun_path` holds 108 bytes on Linux and 104 on macOS, its ending NUL included. */
const SOCKET_PATH_BYTES = 103;

const fail = (message: string): never => {
  throw new Error(`Invalid config: ${message}`);
};

function record(
  value: unknown,
  path: string,
  keys: ReadonlyArray<string>,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return fail(`${path} must be an object.`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`${path}.${unknown} is not a setting.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string, pattern: RegExp, what: string): string {
  return typeof value === "string" && pattern.test(value)
    ? value
    : fail(`${path} must be ${what}.`);
}

function list(value: unknown, path: string, pattern: RegExp, what: string): ReadonlyArray<string> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return fail(`${path} must be a list.`);
  return [...new Set(value.map((each, index) => text(each, `${path}[${index}]`, pattern, what)))];
}

const ID = /^\S{1,300}$/;

/** The config file's `peer` section. Without one there is no peer and no listener. */
export function parsePeerConfig(raw: unknown): PeerConfig | undefined {
  if (raw === undefined) return undefined;
  const peer = record(raw, "peer", [
    "name",
    "displayName",
    "socketPath",
    "tokenEnv",
    "route",
    "channels",
    "observe",
  ]);
  const name = text(
    peer.name,
    "peer.name",
    /^[a-z][a-z0-9-]{0,31}$/,
    "lowercase letters, digits and dashes",
  );
  if (RESERVED.has(name)) fail(`peer.name can't be ${name}, a built-in platform.`);
  const socketPath = text(peer.socketPath, "peer.socketPath", /^\/[^\0]+$/, "an absolute path");
  if (Buffer.byteLength(socketPath) > SOCKET_PATH_BYTES)
    fail(`peer.socketPath must be at most ${SOCKET_PATH_BYTES} bytes.`);
  const route = record(peer.route, "peer.route", ["projectId", "environmentId", "worktreeFrom"]);
  const observe = record(peer.observe ?? {}, "peer.observe", [
    "channels",
    "actionIds",
    "signedActionIds",
    "signedDirectActionIds",
    "callbackIds",
    "responseUrls",
  ]);
  if (observe.responseUrls !== undefined && typeof observe.responseUrls !== "boolean")
    fail("peer.observe.responseUrls must be true or false.");
  return {
    name,
    displayName:
      peer.displayName === undefined
        ? name[0]!.toUpperCase() + name.slice(1)
        : text(
            peer.displayName,
            "peer.displayName",
            /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/,
            "a short plain name",
          ),
    socketPath,
    tokenEnv:
      peer.tokenEnv === undefined
        ? "T3_CHAT_BRIDGE_PEER_TOKEN"
        : text(
            peer.tokenEnv,
            "peer.tokenEnv",
            /^[A-Z][A-Z0-9_]{0,99}$/,
            "an environment variable's name",
          ),
    route: {
      projectId: text(route.projectId, "peer.route.projectId", ID, "a project id"),
      ...(route.environmentId === undefined
        ? {}
        : {
            environmentId: text(
              route.environmentId,
              "peer.route.environmentId",
              ID,
              "an environment id",
            ),
          }),
      ...(route.worktreeFrom === undefined
        ? {}
        : {
            worktreeFrom: text(route.worktreeFrom, "peer.route.worktreeFrom", ID, "a branch name"),
          }),
    },
    // Never a direct message: those start with D.
    channels: list(
      peer.channels,
      "peer.channels",
      /^[CG][A-Z0-9]{2,30}$/,
      "a Slack channel id, not a direct message",
    ),
    observe: {
      channels: list(
        observe.channels,
        "peer.observe.channels",
        /^C[A-Z0-9]{2,30}$/,
        "a public Slack channel id",
      ),
      signedActionIds: list(
        observe.signedActionIds,
        "peer.observe.signedActionIds",
        ID,
        "an action_id",
      ),
      signedDirectActionIds: list(
        observe.signedDirectActionIds,
        "peer.observe.signedDirectActionIds",
        ID,
        "an action_id",
      ),
      actionIds: list(observe.actionIds, "peer.observe.actionIds", ID, "an action_id"),
      callbackIds: list(observe.callbackIds, "peer.observe.callbackIds", ID, "a callback_id"),
      responseUrls: observe.responseUrls === true,
    },
  };
}
