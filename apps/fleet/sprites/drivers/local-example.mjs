// @effect-diagnostics nodeBuiltinImport:off -- A plain Node script; it does not use Effect.
// An example driver to copy, and the one the offline lifecycle test runs on. Each machine is a folder
// on this computer. IT ISOLATES NOTHING: commands run as you, with HOME set to that folder. Use it
// only to see how a driver fits together. DRIVER.md has the contract.
//
// API config: { "root": "/folder/for/machines", "image": "/folder/copied/into/a/new/machine" }.
// The image supplies what a real one would, including `sprite-env` in .local/bin.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export default function open({ config, fleet }) {
  if (!config.root || !config.image) throw new Error("local-example needs root and image");
  const folder = (name) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("bad machine name");
    return NodePath.join(config.root, name);
  };
  const home = (name) => NodePath.join(folder(name), "home");
  const record = (name) => NodePath.join(folder(name), "machine.json");
  const snapshot = (name, id) => NodePath.join(folder(name), "checkpoints", id);
  const get = ({ name }) =>
    NodeFS.existsSync(record(name)) ? JSON.parse(NodeFS.readFileSync(record(name), "utf8")) : null;
  const save = (machine) =>
    NodeFS.writeFileSync(record(machine.name), JSON.stringify(machine, null, 1));
  const need = (name) => {
    const machine = get({ name });
    if (!machine) throw new Error(`no machine ${name}`);
    return machine;
  };
  const make = (source, fields) => {
    if (get(fields)) throw new Error(`${fields.name} already exists`);
    NodeFS.cpSync(source, home(fields.name), { recursive: true, verbatimSymlinks: true });
    save({
      ...fields,
      id: NodeCrypto.randomUUID(),
      status: "present",
      url: `https://${fields.name}${fleet.hostSuffix}`,
      public: false,
      publicDev: false,
    });
  };

  return {
    get,
    create: ({ name, label, cpus, ramGiB }) =>
      make(config.image, { name, label, cpus, ramGiB, alwaysOn: true, forked: false }),
    destroy: ({ name }) => NodeFS.rmSync(folder(name), { recursive: true, force: true }),
    exec({ name, script, stdin, timeoutSeconds }) {
      const { cpus } = need(name);
      const run = NodeChildProcess.spawnSync("bash", ["-c", script], {
        cwd: home(name),
        env: {
          HOME: home(name),
          PATH: `${home(name)}/.local/bin:/usr/bin:/bin`,
          LOCAL_EXAMPLE_CPUS: String(cpus),
        },
        input: stdin ?? "",
        encoding: "utf8",
        timeout: timeoutSeconds * 1000,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (run.error) throw run.error;
      return { stdout: run.stdout, stderr: run.stderr };
    },
    // Everything below is optional. Leave out what your platform cannot do.
    checkpoint({ name, id }) {
      need(name);
      NodeFS.cpSync(home(name), snapshot(name, id), { recursive: true, verbatimSymlinks: true });
    },
    checkpoints({ name }) {
      const all = NodePath.dirname(snapshot(name, "x"));
      return NodeFS.existsSync(all) ? NodeFS.readdirSync(all).map((id) => ({ id })) : [];
    },
    fork: ({ source, checkpoint, name }) =>
      make(snapshot(source, checkpoint), { ...need(source), name, forked: true }),
    configure({ name, label, cpus, ramGiB, alwaysOn }) {
      const given = Object.entries({ label, cpus, ramGiB, alwaysOn });
      save({ ...need(name), ...Object.fromEntries(given.filter(([, v]) => v !== undefined)) });
    },
    expose: ({ name, dev }) => save({ ...need(name), [dev ? "publicDev" : "public"]: true }),
  };
}
