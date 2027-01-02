// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- A plain Node script; it does not use Effect.
// The driver for Fly Sprites (https://sprites.dev). DRIVER.md has the contract it implements.
// It talks to the public Sprites API, or through the module fleet.json names in apiTransport.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

function parseAnswer(status, text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // An NDJSON stream or plain text; the caller reads `text`.
  }
  return json === undefined ? { status, text } : { status, json };
}

/** The built-in transport: the dated API (Sprites 2) with an organization token. */
function httpTransport(config) {
  const version = config.beta;
  if (!version) throw new Error("the API config needs an API version (`beta`)");
  const base = config.baseUrl ?? "https://api.sprites.dev";
  const tokenFile = config.tokenFile ?? "~/.config/sprites/token";
  const token = NodeFS.readFileSync(tokenFile.replace(/^~(?=\/)/, NodeOS.homedir()), "utf8").trim();

  async function send(method, path, body, type = "application/json", timeoutMs = 300_000) {
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin) throw new Error("the path must stay on the API host");
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "sprites-api-version": version,
            ...(body === undefined ? {} : { "content-type": type }),
          },
          ...(body === undefined ? {} : { body }),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        // A write that got no answer may have happened. Only a read is safe to send again.
        if (method !== "GET" || attempt >= 4) throw error;
      }
      if (response && !(method === "GET" && response.status >= 500 && attempt < 4))
        return parseAnswer(response.status, await response.text());
      await response?.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }

  return {
    request: ({ method, path, body }) =>
      send(method, path, body === undefined ? undefined : JSON.stringify(body)),
    async exec({ name, script, stdin, timeoutSeconds }) {
      const sprite = `/v1/sprites/${encodeURIComponent(name)}`;
      let argv = ["bash", "-c", script];
      if (stdin !== undefined) {
        // This API's exec has no standard input, so the bytes travel as a private temporary file.
        const file = `/tmp/.fleet-${NodeCrypto.randomBytes(12).toString("hex")}`;
        const written = await send(
          "PUT",
          `${sprite}/fs/write?path=${encodeURIComponent(file)}&mode=0600`,
          stdin,
          "application/octet-stream",
        );
        if (written.status >= 300) throw new Error(`write to ${name} answered ${written.status}`);
        const wrapper = `trap 'rm -f -- "$1"' EXIT; bash -c "$2" < "$1"`;
        argv = ["bash", "-c", wrapper, "fleet", file, script];
      }
      const answer = await send(
        "POST",
        `${sprite}/exec`,
        JSON.stringify({ argv, timeout_ms: Math.min(timeoutSeconds, 600) * 1000 }),
        "application/json",
        (timeoutSeconds + 60) * 1000,
      );
      if (answer.status >= 300) return { status: answer.status, output: "" };
      const events = answer.json
        ? [answer.json]
        : answer.text
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
      const failed = events.find((event) => event.type === "error");
      if (failed) throw new Error(`exec: ${failed.error?.code ?? "failed"}`);
      if (!events.some((event) => event.type === "exec")) throw new Error("exec ended early");
      const all = (type) =>
        events
          .filter((event) => event.type === type)
          .map((event) => event.data)
          .join("");
      return { status: 200, output: all("stdout"), stderr: all("stderr") };
    },
  };
}

/** The last event of an NDJSON answer; fails on an error status or an error event. */
function lastEvent(answer) {
  if (answer.status >= 300)
    throw new Error(`${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 600)}`);
  // A stream of one event parses as plain JSON.
  if (answer.json && typeof answer.json === "object" && answer.json.type !== "error")
    return answer.json;
  const lines = String(answer.text ?? JSON.stringify(answer.json) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { line };
      }
    });
  const error = lines.find((line) => line.type === "error" || line.error);
  if (error) throw new Error(JSON.stringify(error).slice(0, 800));
  return lines.at(-1) ?? null;
}

function machine(sprite) {
  const config = sprite.config ?? {};
  const services = sprite.url_settings?.services ?? {};
  return {
    id: sprite.id,
    name: sprite.name,
    status: sprite.status === "deleting" ? "deleting" : "present",
    url: sprite.url ?? "",
    label: (sprite.labels ?? []).join(","),
    cpus: config.max_cpus ?? null,
    ramGiB: config.max_ram_gb ?? null,
    alwaysOn: config.auto_idle === false,
    public: sprite.url_settings?.auth === "public",
    publicDev: Object.entries(services).some(
      ([name, service]) => name.startsWith("dev") && service?.auth === "public",
    ),
    forked: (sprite.fork_depth ?? 0) > 0,
  };
}

export default async function open({ config, fleet }) {
  const transport = fleet.apiTransport
    ? await (await import(NodeURL.pathToFileURL(fleet.apiTransport).href)).default(config)
    : httpTransport(config);
  const path = (name) => `/v1/sprites/${encodeURIComponent(name)}`;
  const write = async (method, target, body, name, approved) =>
    lastEvent(await transport.request({ method, path: target, body, name, approved }));

  const driver = {
    ownsApproval: transport.ownsApproval === true,
    async get({ name }) {
      const answer = await transport.request({ method: "GET", path: path(name), approved: false });
      if (answer.status === 404) return null;
      if (answer.status >= 300) throw new Error(`get ${name}: ${answer.status}`);
      return machine(answer.json);
    },
    create: ({ name, label, cpus, ramGiB, approved }) =>
      write(
        "POST",
        "/v1/sprites",
        {
          name,
          url_settings: { auth: "public" },
          labels: label ? [label] : [],
          // Always on: a large Sprite cannot suspend, so an idle one would stop and end its processes.
          ...(config.beta
            ? { config: { max_cpus: cpus, max_ram_gb: ramGiB, auto_idle: false } }
            : {}),
        },
        name,
        approved,
      ),
    async destroy({ name, approved }) {
      const answer = await transport.request({
        method: "DELETE",
        path: path(name),
        name,
        approved,
      });
      if (answer.status !== 404) lastEvent(answer);
    },
    async exec(input) {
      const answer = await transport.exec(input);
      if (answer.status >= 300) throw new Error(`exec answered ${answer.status}`);
      return { stdout: answer.output ?? "", stderr: answer.stderr ?? "" };
    },
    checkpoint: ({ name, id, approved }) =>
      write("POST", `${path(name)}/checkpoint`, id ? { id } : {}, name, approved),
    async checkpoints({ name }) {
      const answer = await transport.request({
        method: "GET",
        path: `${path(name)}/checkpoints`,
        approved: false,
      });
      lastEvent(answer);
      return answer.json;
    },
    /** Any Sprites API call. Only this driver has it. */
    raw: (input) => transport.request(input),
  };
  // Forks, sizes and URL settings are Sprites 2.
  if (config.beta) {
    driver.fork = ({ source, checkpoint, name, approved }) =>
      write(
        "POST",
        `${path(source)}/fork`,
        { id: checkpoint, new_sprite_name: name },
        name,
        approved,
      );
    driver.configure = async ({ name, label, cpus, ramGiB, alwaysOn, approved }) => {
      const put = (body) => write("PUT", path(name), body, name, approved);
      if (label !== undefined) await put({ labels: [label] });
      if (cpus === undefined) return;
      await put({ config: { max_cpus: cpus, max_ram_gb: ramGiB, auto_idle: !alwaysOn } });
      // A new size needs a cold restart. The Sprite may already be stopped.
      for (const [verb, body] of [
        ["stop", { cold: true }],
        ["start", {}],
      ])
        await write("POST", `${path(name)}/${verb}`, body, name, approved).catch(() => {});
    };
    driver.expose = async ({ name, dev, reservation, approved }) => {
      const auth = "public";
      let settings = { auth };
      if (dev) {
        // The provider can replace the service map. Preserve the policy of unrelated services.
        const before = await transport.request({
          method: "GET",
          path: path(name),
          approved: false,
        });
        if (before.status !== 200 || before.json?.name !== name || !before.json.url_settings)
          throw new Error("cannot verify existing service policies");
        const services = { ...before.json.url_settings.services, "dev-proxy": { auth } };
        if (fleet.reserveReceiver && reservation === "reserved") services.dev3 = { auth };
        settings = { services };
      }
      return write("PUT", path(name), { url_settings: settings }, name, approved);
    };
  }
  return driver;
}
