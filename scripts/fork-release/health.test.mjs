import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";
const test = NodeTest.default;
const assert = NodeAssert.default;
const { createHash } = NodeCrypto;
const { execFileSync, spawn } = NodeChildProcess;
const fs = NodeFSP;
const { tmpdir } = NodeOS;
const { join } = NodePath;
const { createServer } = NodeHttp;
import {
  verifyLinuxRuntime,
  verifyLinuxHealth,
  verifyLinuxProcess,
  verifyWebRoute,
} from "./health.mjs";

const version = "0.1.0-stable.fork.69";
const commit = "a".repeat(40);
const repository = "affil-ai/t3code";
const publicOrigin = "https://t3.olumbe.com";
const index = '<!doctype html><script type="module" src="/assets/index-123.js"></script>';
const entry = "console.log('fixture client')";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const expectedClient = {
  version,
  commit,
  repository,
  indexSha256: sha256(index),
  entryPath: "assets/index-123.js",
  entrySha256: sha256(entry),
  files: { "index.html": sha256(index), "assets/index-123.js": sha256(entry) },
};
const manifestBase = { schema: 1, repository, version, commit };

async function runtimeFixture(t) {
  const folder = await fs.mkdtemp(join(tmpdir(), "t3-health-test-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const stem = `t3-${version}-linux-x64`;
  const source = join(folder, stem);
  const home = join(folder, "home");
  const installed = join(home, "runtime/versions", version);
  await fs.mkdir(join(source, "client/assets"), { recursive: true });
  await fs.writeFile(join(source, "t3"), "fixture executable");
  await fs.writeFile(join(source, "client/index.html"), index);
  await fs.writeFile(join(source, "client/assets/index-123.js"), entry);
  await fs.mkdir(join(home, "runtime/versions"), { recursive: true });
  await fs.cp(source, installed, { recursive: true });
  const archive = join(folder, "linux.tar.gz");
  const pack = async () => {
    execFileSync("tar", ["-czf", archive, "-C", folder, stem]);
    const bytes = await fs.readFile(archive);
    return {
      ...manifestBase,
      artifacts: [
        {
          ...manifestBase,
          platform: "linux-x64",
          path: archive,
          bytes: bytes.length,
          sha256: sha256(bytes),
        },
      ],
    };
  };
  return { home, source, installed, archive, pack, manifest: await pack() };
}

test("runtime proves binary and every bundled client byte without executing the binary", async (t) => {
  const f = await runtimeFixture(t);
  const result = await verifyLinuxRuntime(f.home, f.manifest);
  assert.equal(result.binarySha256, sha256("fixture executable"));
  assert.deepEqual(result.client.files, expectedClient.files);
  assert.equal(result.client.indexSha256, expectedClient.indexSha256);
  assert.equal(result.client.entrySha256, expectedClient.entrySha256);
  assert.equal(result.client.releaseMetadata.status, "legacy-absent");
  assert.equal(await fs.readFile(join(f.installed, "t3"), "utf8"), "fixture executable");
});

test("runtime rejects a corrupt archive, binary, client, and unexpected client files", async (t) => {
  const f = await runtimeFixture(t);
  const artifact = f.manifest.artifacts[0];
  await assert.rejects(
    verifyLinuxRuntime(f.home, {
      ...f.manifest,
      artifacts: [{ ...artifact, sha256: "0".repeat(64) }],
    }),
    /archive/i,
  );
  await fs.writeFile(join(f.installed, "t3"), "wrong executable");
  await assert.rejects(verifyLinuxRuntime(f.home, f.manifest), /binary/i);
  await fs.copyFile(join(f.source, "t3"), join(f.installed, "t3"));
  await fs.writeFile(join(f.installed, "client/assets/index-123.js"), "wrong client");
  await assert.rejects(verifyLinuxRuntime(f.home, f.manifest), /client/i);
  await fs.copyFile(
    join(f.source, "client/assets/index-123.js"),
    join(f.installed, "client/assets/index-123.js"),
  );
  await fs.writeFile(join(f.installed, "client/unexpected.js"), "extra");
  await assert.rejects(verifyLinuxRuntime(f.home, f.manifest), /client/i);
});

test("runtime rejects archive links before extraction and checks embedded source metadata", async (t) => {
  const f = await runtimeFixture(t);
  await fs.symlink("/etc/passwd", join(f.source, "client/leak"));
  await assert.rejects(verifyLinuxRuntime(f.home, await f.pack()), /archive/i);
  await fs.unlink(join(f.source, "client/leak"));
  const metadata = { ...manifestBase, url: publicOrigin, files: expectedClient.files };
  for (const dir of [f.source, f.installed]) {
    await fs.writeFile(join(dir, "client/fork-release.json"), JSON.stringify(metadata));
  }
  assert.equal(
    (await verifyLinuxRuntime(f.home, await f.pack())).client.releaseMetadata.status,
    "verified",
  );
  for (const dir of [f.source, f.installed]) {
    await fs.writeFile(
      join(dir, "client/fork-release.json"),
      JSON.stringify({ ...metadata, commit: "b".repeat(40) }),
    );
  }
  await assert.rejects(verifyLinuxRuntime(f.home, await f.pack()), /metadata/i);
});

test(
  "exact service PID check verifies the running executable, not a version string",
  { timeout: 5_000 },
  async (t) => {
    const f = await runtimeFixture(t);
    const executable = join(f.installed, "t3");
    await fs.copyFile(process.execPath, executable);
    await fs.chmod(executable, 0o700);
    const binarySha256 = sha256(await fs.readFile(executable));
    const child = spawn(executable, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const result = await verifyLinuxProcess(child.pid, f.home, f.manifest, { binarySha256 });
    assert.equal(result.status, "verified");
    await assert.rejects(
      verifyLinuxProcess(child.pid, f.home, f.manifest, { binarySha256: "0".repeat(64) }),
      /checksum/,
    );
    await assert.rejects(verifyLinuxProcess(0, f.home, f.manifest, { binarySha256 }), /PID/);
    await fs.rename(executable, join(f.installed, "old"));
    await assert.rejects(
      verifyLinuxProcess(child.pid, f.home, f.manifest, { binarySha256 }),
      /target/,
    );
  },
);

async function httpFixture(t) {
  const state = {};
  const requests = [];
  const discovery = {
    environmentId: "fixture-environment",
    serverVersion: version,
    orchestrationProtocolVersion: 2,
  };
  const server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    const [side, ...parts] = req.url.split("/").filter(Boolean);
    const path = `/${parts.join("/")}`;
    const reply = (code, body, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (state.hang === `${side}${path}`) return;
    if (state.hangBody === `${side}${path}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"unfinished":');
      return;
    }
    if (path === "/.well-known/t3/environment") {
      return reply(200, { ...discovery, ...state[side] });
    }
    if (path === "/api/orchestration/shell") {
      if (
        state.shellUnauthorized ||
        req.headers.authorization !== "Bearer fixture-private" ||
        req.headers["x-t3-orchestration-protocol"] !== "2"
      )
        return reply(401, {});
      return reply(
        200,
        state.shell ?? { snapshotSequence: 0, projects: [], threads: [], archivedThreads: [] },
      );
    }
    if (path === "/.well-known/oauth-protected-resource/mcp")
      return reply(200, {
        resource: `${publicOrigin}/mcp`,
        authorization_servers: [state.issuer ?? publicOrigin],
      });
    if (path === "/.well-known/oauth-authorization-server")
      return reply(200, {
        issuer: publicOrigin,
        authorization_endpoint: `${publicOrigin}/oauth/mcp/authorize`,
        token_endpoint: `${publicOrigin}/oauth/mcp/token`,
        registration_endpoint: `${publicOrigin}/oauth/mcp/register`,
      });
    if (path === "/mcp")
      return reply(
        state.mcpStatus ?? 401,
        {},
        {
          "www-authenticate":
            state.challenge ??
            `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp"`,
        },
      );
    if (path === "/" && side === "public" && state.access)
      return reply(state.access, "", {
        location: "/secret-login?token=never-log",
        "set-cookie": "private=never-log",
      });
    if (path === "/") return reply(200, state.index ?? index, { "content-type": "text/html" });
    if (path === "/assets/index-123.js") return reply(200, state.entry ?? entry);
    if (path === "/fork-release.json" && state.htmlFallback) return reply(200, index);
    if (path === "/fork-release.json")
      return reply(state.metadata ? 200 : 404, state.metadata ?? {});
    return reply(404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    requests,
    origin,
    options: {
      directOrigin: `${origin}/direct`,
      proxyOrigin: `${origin}/proxy`,
      publicOrigin: `${origin}/public`,
      expectedClient,
      shellHeaders: { authorization: "Bearer fixture-private" },
      timeoutMs: 500,
    },
  };
}

test("HTTP probes verify exact route bytes, discovery, authenticated protocol and public OAuth", async (t) => {
  const f = await httpFixture(t);
  const result = await verifyLinuxHealth(manifestBase, f.options);
  assert.equal(result.status, "http-verified");
  assert.equal(result.browserSession, "pending");
  assert.equal(result.proxy.client.releaseMetadata.status, "legacy-absent");
  assert.equal(result.public.root.status, "verified");
  assert.ok(f.requests.some((r) => r.url === "/proxy/api/orchestration/shell" && r.authorization));
  assert.ok(f.requests.filter((r) => r.url.startsWith("/public/")).every((r) => !r.authorization));
  f.state.metadata = { ...manifestBase, url: publicOrigin, files: expectedClient.files };
  const web = await verifyWebRoute(expectedClient, { ...f.options, origin: `${f.origin}/public` });
  assert.equal(web.releaseMetadata.status, "verified");
});

test("HTTP failures catch wrong version, protocol, environment, bytes, shell and MCP 401", async (t) => {
  const f = await httpFixture(t);
  for (const mutation of [
    { direct: { serverVersion: "wrong" } },
    { direct: { orchestrationProtocolVersion: 1 } },
    { proxy: { serverVersion: "wrong" } },
    { proxy: { environmentId: "wrong" } },
    { index: `${index}wrong` },
    { entry: "wrong entry" },
    { shellUnauthorized: true },
    { shell: { message: "not a shell snapshot" } },
    { mcpStatus: 200 },
    { challenge: 'Bearer resource_metadata="http://wrong.test/metadata"' },
    { issuer: "http://t3.olumbe.com" },
    {
      metadata: {
        ...manifestBase,
        commit: "b".repeat(40),
        url: publicOrigin,
        files: expectedClient.files,
      },
    },
  ]) {
    Object.assign(f.state, mutation);
    await assert.rejects(verifyLinuxHealth(manifestBase, f.options));
    for (const key of Object.keys(mutation)) delete f.state[key];
  }
});

test("public Access redirects and 403 are inconclusive, never followed or disclosed", async (t) => {
  const f = await httpFixture(t);
  for (const access of [302, 403]) {
    f.state.access = access;
    const result = await verifyLinuxHealth(manifestBase, f.options);
    assert.equal(result.status, "inconclusive");
    assert.equal(result.local.status, "verified");
    assert.equal(result.public.oauth, "verified");
    assert.equal(result.public.root.status, "inconclusive");
    assert.equal(result.browserSession, "pending");
    assert.doesNotMatch(JSON.stringify(result), /never-log|secret-login|private=/);
  }
  assert.ok(f.requests.every((r) => !r.url.includes("secret-login")));
});

test("legacy SPA HTML metadata fallback is absent, never claimed as JSON provenance", async (t) => {
  const f = await httpFixture(t);
  f.state.htmlFallback = true;
  const result = await verifyLinuxHealth(manifestBase, {
    ...f.options,
    expectedClient: undefined,
    runtime: { client: expectedClient },
  });
  assert.equal(result.local.proxy.client.releaseMetadata.status, "legacy-absent");
  assert.equal(result.public.root.releaseMetadata.status, "legacy-absent");
});

test("a stalled HTTP fixture is bounded and reports only the probe path", async (t) => {
  const f = await httpFixture(t);
  for (const mode of ["hang", "hangBody"]) {
    f.state[mode] = "direct/.well-known/t3/environment";
    await assert.rejects(verifyLinuxHealth(manifestBase, { ...f.options, timeoutMs: 25 }), {
      message: "/.well-known/t3/environment: request failed or timed out",
    });
    delete f.state[mode];
  }
});
