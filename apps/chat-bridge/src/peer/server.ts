// @effect-diagnostics nodeBuiltinImport:off -- A plain Node listener; it does not use Effect.
/**
 * The peer's listener: HTTP on a Unix socket only this user can reach, with a bearer token on top.
 * JSON both ways: `/v1/submit`, `/v1/file`, `/v1/poll`, `/v1/ack`, `/v1/refuse`, `/v1/release`.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export interface PeerCalls {
  readonly submit: (body: unknown) => unknown;
  /** Saves one file for the turn submitted next. */
  readonly file: (body: unknown) => unknown;
  /** Reads what waits, except the ids in `skip`. */
  readonly poll: (skip: ReadonlyArray<string>) => unknown;
  readonly ack: (id: string) => unknown;
  /** Sets a delivery aside that the peer can never take; `release` puts it back. */
  readonly refuse: (id: string, code: string) => unknown;
  readonly release: (id: string) => unknown;
}

/** Room for a turn's files in base64. */
const MAX_BODY_BYTES = 48 * 1024 * 1024;

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

async function readJson(request: NodeHttp.IncomingMessage): Promise<unknown> {
  if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? ""))
    throw new HttpError(415, "json_only");
  const chunks: Array<Buffer> = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "bad_json");
  }
}

const PATHS = ["/v1/submit", "/v1/file", "/v1/poll", "/v1/ack", "/v1/refuse", "/v1/release"];
const MAX_SKIPPED = 5000;

const isId = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= 300;

function call(calls: PeerCalls, path: string | undefined, body: unknown): unknown {
  if (path === "/v1/submit") return calls.submit(body);
  if (path === "/v1/file") return calls.file(body);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new HttpError(400, "bad_request");
  const keys = Object.keys(body);
  if (path === "/v1/poll") {
    const { skip = [] } = body as { skip?: unknown };
    if (
      keys.some((key) => key !== "skip") ||
      !Array.isArray(skip) ||
      skip.length > MAX_SKIPPED ||
      !skip.every(isId)
    )
      throw new HttpError(400, "bad_request");
    return calls.poll(skip);
  }
  const { id, code } = body as { id?: unknown; code?: unknown };
  if (!isId(id)) throw new HttpError(400, "bad_request");
  if (path === "/v1/refuse") {
    // A code, so that no one's text ends up in a log by this way.
    if (keys.length !== 2 || typeof code !== "string" || !/^[A-Z][A-Z0-9_]{0,99}$/.test(code))
      throw new HttpError(400, "bad_request");
    return calls.refuse(id, code);
  }
  if (keys.length !== 1) throw new HttpError(400, "bad_request");
  return path === "/v1/release" ? calls.release(id) : calls.ack(id);
}

/** Creates the socket's directory when missing, and refuses one another user could enter. */
function privateDirectory(directory: string): void {
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error(`${directory} must be a directory only the bridge's user can enter (0700).`);
}

/** Removes a socket a stopped process left. One that answers, or any other file, is refused. */
async function clearStale(socketPath: string): Promise<void> {
  const stat = NodeFS.lstatSync(socketPath, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isSocket()) throw new Error(`${socketPath} exists and is not a socket.`);
  const refused = await new Promise<boolean>((resolve) => {
    const probe = NodeNet.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(false);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
  });
  if (!refused) throw new Error(`${socketPath} is in use by another process.`);
  NodeFS.unlinkSync(socketPath);
}

export async function startPeerServer(options: {
  readonly socketPath: string;
  readonly token: string;
  readonly calls: PeerCalls;
  readonly log: (line: string) => void;
}): Promise<{ close(): Promise<void> }> {
  const { socketPath, calls, log } = options;
  const expected = sha256(`Bearer ${options.token}`);
  const authorized = (header: string | undefined) =>
    header !== undefined && NodeCrypto.timingSafeEqual(sha256(header), expected);

  const answer = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
    // Before anything else is read or told, the paths included.
    if (!authorized(request.headers.authorization)) throw new HttpError(401, "unauthorized");
    if (!PATHS.includes(request.url ?? "")) throw new HttpError(404, "not_found");
    if (request.method !== "POST") throw new HttpError(405, "post_only");
    return call(calls, request.url, await readJson(request));
  };

  const server = NodeHttp.createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      if (response.destroyed) return;
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        // What is left of a refused body is not read.
        ...(status === 200 ? {} : { connection: "close" }),
      });
      response.end(JSON.stringify(body));
    };
    answer(request).then(
      (body) => send(200, body),
      (error: unknown) => {
        if (error instanceof HttpError) return send(error.status, { error: error.message });
        // The peer retries; the error's text could quote what it sent.
        log(
          `Peer request ${request.url} failed: ${error instanceof Error ? error.name : "error"}.`,
        );
        send(500, { error: "unavailable" });
      },
    );
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 16;

  privateDirectory(NodePath.dirname(socketPath));
  await clearStale(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    // The private directory already keeps others out until this lands.
    NodeFS.chmodSync(socketPath, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  server.on("error", (error) => log(`Peer listener: ${error.name}.`));
  return {
    close: () =>
      new Promise((resolve) => {
        // Node removes the socket file with the listener.
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
