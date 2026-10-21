// Read-only release evidence. No credentials are discovered, stored, or returned.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
const { execFile } = NodeChildProcess;
const { promisify } = NodeUtil;
const { createHash } = NodeCrypto;
const { createReadStream } = NodeFS;
const fs = NodeFSP;
const { tmpdir } = NodeOS;
const { join, resolve } = NodePath;

const execute = promisify(execFile);
const publicOrigin = "https://t3.olumbe.com";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const check = (ok, message) => {
  if (!ok) throw Error(message);
};
const identity = ({ version, commit, repository }) => ({ version, commit, repository });
function fields(actual, expected, path) {
  for (const [key, value] of Object.entries(expected))
    check(JSON.stringify(actual?.[key]) === JSON.stringify(value), `${path}: ${key} mismatch`);
}
const safePath = (name) =>
  name &&
  !/[\\?#]/.test(name) &&
  [...name].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127) &&
  !name.startsWith("/") &&
  name.split("/").every((part) => part !== ".." && part !== ".");
async function hashFile(path, regular = true) {
  if (regular) check((await fs.lstat(path)).isFile(), "Expected a regular file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function inventory(root, prefix = "") {
  const files = {};
  for (const entry of await fs.readdir(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    check(safePath(name) && !entry.isSymbolicLink(), "Unsafe client file");
    if (entry.isDirectory()) Object.assign(files, await inventory(root, name));
    else files[name] = await hashFile(join(root, name));
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}
function metadata(data, expected) {
  fields(data, { ...identity(expected), url: publicOrigin }, "/fork-release.json metadata");
  const files = { ...expected.files };
  delete files["fork-release.json"];
  check(
    data.files &&
      Object.keys(data.files).length === Object.keys(files).length &&
      Object.entries(files).every(([path, hash]) => data.files[path] === hash),
    "Release metadata client mismatch",
  );
  return { status: "verified", version: data.version, commit: data.commit };
}

/** Copies only into a private temporary directory; never executes the installed binary. */
export async function verifyLinuxRuntime(home, manifest) {
  check(
    manifest?.schema === 1 &&
      manifest.repository === "affil-ai/t3code" &&
      /^[a-f0-9]{40}$/.test(manifest.commit ?? "") &&
      /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?\.fork\.\d+$/.test(manifest.version ?? ""),
    "Invalid release manifest",
  );
  const artifacts = manifest.artifacts?.filter((artifact) => artifact.platform === "linux-x64");
  check(artifacts?.length === 1, "Require one Linux archive");
  const artifact = artifacts[0];
  fields(artifact, { commit: manifest.commit, version: manifest.version }, "Linux archive");
  check(
    /^[a-f0-9]{64}$/.test(artifact.sha256 ?? "") &&
      Number.isSafeInteger(artifact.bytes) &&
      artifact.bytes > 0,
    "Invalid Linux archive provenance",
  );
  const temporary = await fs.mkdtemp(join(tmpdir(), "t3-runtime-health-"));
  try {
    const archive = join(temporary, "archive.tar.gz");
    await fs.copyFile(artifact.path, archive);
    await fs.chmod(archive, 0o600);
    check(
      (await fs.stat(archive)).size === artifact.bytes &&
        (await hashFile(archive)) === artifact.sha256,
      "Linux archive checksum/size mismatch",
    );
    const tar = async (args) => {
      try {
        return (
          await execute("tar", [...args, "--file", archive], {
            timeout: 120_000,
            maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, TAR_OPTIONS: "", LC_ALL: "C" },
          })
        ).stdout;
      } catch {
        throw Error("Linux archive inspection/extraction failed");
      }
    };
    const stem = `t3-${manifest.version}-linux-x64`;
    const names = (await tar(["-tz", "--quoting-style=escape"])).trimEnd().split("\n");
    const types = (await tar(["-tzv", "--quoting-style=escape"])).trimEnd().split("\n");
    check(
      names.length === types.length &&
        new Set(names).size === names.length &&
        names.every(
          (name, i) =>
            safePath(name) && name.startsWith(`${stem}/`) && ["-", "d"].includes(types[i][0]),
        ),
      "Unsafe Linux archive entries",
    );
    const extracted = join(temporary, "unpacked");
    await fs.mkdir(extracted, { mode: 0o700 });
    await tar(["-xz", "--no-same-owner", "--no-same-permissions", "-C", extracted]);
    const bundled = join(extracted, stem);
    const installed = join(home, "runtime/versions", manifest.version);
    const binarySha256 = await hashFile(join(bundled, "t3"));
    check(
      (await hashFile(join(installed, "t3"))) === binarySha256,
      "Installed binary checksum mismatch",
    );
    const files = await inventory(join(bundled, "client"));
    check(
      JSON.stringify(await inventory(join(installed, "client"))) === JSON.stringify(files),
      "Installed client checksums differ",
    );
    const html = await fs.readFile(join(bundled, "client/index.html"), "utf8");
    const script = html.match(/<script\b[^>]*\btype=["']module["'][^>]*>/i)?.[0];
    const entryPath = script?.match(/\bsrc=["']([^"']+)["']/i)?.[1]?.replace(/^\//, "");
    check(safePath(entryPath) && files[entryPath], "Client entry asset missing");
    const client = {
      ...identity(manifest),
      files,
      indexSha256: files["index.html"],
      entryPath,
      entrySha256: files[entryPath],
    };
    client.releaseMetadata = files["fork-release.json"]
      ? metadata(
          JSON.parse(await fs.readFile(join(bundled, "client/fork-release.json"), "utf8")),
          client,
        )
      : { status: "legacy-absent" };
    return { binarySha256, client };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

/** Pass the exact systemctl MainPID, never a process-name search result. */
export async function verifyLinuxProcess(pid, home, manifest, runtime) {
  check(Number.isSafeInteger(pid) && pid > 0, "Invalid service PID");
  const executable = `/proc/${pid}/exe`;
  check(
    (await fs.readlink(executable)) === resolve(home, "runtime/versions", manifest.version, "t3"),
    "Service executable target mismatch",
  );
  check(
    (await hashFile(executable, false)) === runtime.binarySha256,
    "Running binary checksum mismatch",
  );
  return { status: "verified", pid, binarySha256: runtime.binarySha256 };
}

// The same deadline covers headers and body. Never follow redirects or include
// transport diagnostics, response bodies, locations, or credential headers in errors.
function probe(options) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  check(
    Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30_000,
    "Invalid probe timeout",
  );
  return async (origin, path, headers = {}) => {
    try {
      const response = await fetcher(`${origin.replace(/\/$/, "")}${path}`, {
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw Error();
        chunks.push(chunk);
      }
      return {
        status: response.status,
        challenge: response.headers.get("www-authenticate"),
        bytes: Buffer.concat(chunks),
      };
    } catch {
      throw Error(`${path}: request failed or timed out`);
    }
  };
}
function json(response, path) {
  check(response.status === 200, `${path}: unexpected HTTP status ${response.status}`);
  try {
    return JSON.parse(response.bytes.toString());
  } catch {
    throw Error(`${path}: invalid JSON`);
  }
}
function checkHash(response, expected, path) {
  check(
    response.status === 200 &&
      /^[a-f0-9]{64}$/.test(expected ?? "") &&
      digest(response.bytes) === expected,
    `${path}: client checksum/status mismatch`,
  );
}

/** Exact route bytes, not a classification based on HTML appearance or hosting. */
export async function verifyWebRoute(expected, options = {}) {
  const get = probe(options);
  const origin = options.origin ?? publicOrigin;
  const root = await get(origin, "/");
  if ([301, 302, 303, 307, 308, 403].includes(root.status))
    return { status: "inconclusive", reason: "access-or-redirect", httpStatus: root.status };
  checkHash(root, expected.indexSha256, "/");
  check(safePath(expected.entryPath), "Invalid client entry path");
  checkHash(
    await get(origin, `/${expected.entryPath}`),
    expected.entrySha256,
    `/${expected.entryPath}`,
  );
  const receipt = await get(origin, "/fork-release.json");
  const releaseMetadata =
    receipt.status === 404 ||
    (receipt.status === 200 && digest(receipt.bytes) === expected.indexSha256)
      ? { status: "legacy-absent" }
      : metadata(json(receipt, "/fork-release.json"), expected);
  return {
    status: "verified",
    indexSha256: expected.indexSha256,
    entryPath: expected.entryPath,
    entrySha256: expected.entrySha256,
    releaseMetadata,
  };
}

/** HTTP evidence only. Browser session acceptance always remains pending. */
export async function verifyLinuxHealth(manifest, options = {}) {
  const get = probe(options);
  const directOrigin = options.directOrigin ?? "http://127.0.0.1:3778";
  const proxyOrigin = options.proxyOrigin ?? "http://127.0.0.1:3779";
  const externalOrigin = options.publicOrigin ?? publicOrigin;
  const expected = options.runtime?.client ?? options.expectedClient;
  fields(expected, identity(manifest), "Expected runtime client provenance");
  const path = "/.well-known/t3/environment";
  const discover = async (origin) => {
    const data = json(await get(origin, path), path);
    fields(data, { serverVersion: manifest.version, orchestrationProtocolVersion: 2 }, path);
    check(
      typeof data.environmentId === "string" && data.environmentId.length > 0,
      `${path}: missing environment`,
    );
    return {
      environmentId: data.environmentId,
      serverVersion: data.serverVersion,
      orchestrationProtocolVersion: 2,
    };
  };
  const direct = await discover(directOrigin);
  const proxy = await discover(proxyOrigin);
  fields(proxy, { environmentId: direct.environmentId }, path);
  proxy.client = await verifyWebRoute(expected, { ...options, origin: proxyOrigin });
  check(proxy.client.status === "verified", "/: proxy client inconclusive");
  const shellPath = "/api/orchestration/shell";
  const shell = json(
    await get(proxyOrigin, shellPath, {
      ...options.shellHeaders,
      "x-t3-orchestration-protocol": "2",
    }),
    shellPath,
  );
  check(
    Number.isSafeInteger(shell.snapshotSequence) &&
      shell.snapshotSequence >= 0 &&
      [shell.projects, shell.threads, shell.archivedThreads].every(Array.isArray),
    `${shellPath}: invalid protocol-2 snapshot`,
  );
  const resourcePath = "/.well-known/oauth-protected-resource/mcp";
  const resource = json(await get(externalOrigin, resourcePath), resourcePath);
  fields(
    resource,
    { resource: `${publicOrigin}/mcp`, authorization_servers: [publicOrigin] },
    resourcePath,
  );
  const authorizationPath = "/.well-known/oauth-authorization-server";
  const authorization = json(await get(externalOrigin, authorizationPath), authorizationPath);
  fields(
    authorization,
    {
      issuer: publicOrigin,
      authorization_endpoint: `${publicOrigin}/oauth/mcp/authorize`,
      token_endpoint: `${publicOrigin}/oauth/mcp/token`,
      registration_endpoint: `${publicOrigin}/oauth/mcp/register`,
    },
    authorizationPath,
  );
  const mcp = await get(externalOrigin, "/mcp");
  check(
    mcp.status === 401 &&
      /^Bearer(?:\s|$)/i.test(mcp.challenge ?? "") &&
      /resource_metadata="([^"]+)"/.exec(mcp.challenge)?.[1] === `${publicOrigin}${resourcePath}`,
    "/mcp: expected unauthenticated 401 resource challenge",
  );
  const root = await verifyWebRoute(options.expectedPublicClient ?? expected, {
    ...options,
    origin: externalOrigin,
  });
  const local = { status: "verified", direct, proxy, shell: "verified" };
  return {
    status: root.status === "verified" ? "http-verified" : "inconclusive",
    local,
    direct,
    proxy,
    public: { oauth: "verified", root },
    browserSession: "pending",
  };
}
