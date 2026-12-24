// Host settings for the cleanup scripts, read from the fleet.json staged beside
// them. A missing file means the generic defaults. A malformed one throws, so a
// bad deployment removes nothing. CLEANUP_SETTINGS names another file for manual
// runs and tests. The supervisor clears it.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const here = import.meta.dirname;
const CLEANUP_KEYS = ["stores", "checkoutParents", "longIdleProjects", "outputMarkers"];

function fail(name) {
  throw new Error(`invalid fleet setting: ${name}`);
}
function strings(value, name, valid = () => true) {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && valid(v))) fail(name);
  return value;
}
const directoryName = (value) => /^[A-Za-z0-9._-]+$/.test(value) && !/^\.+$/.test(value);
const homeRelative = (value) =>
  value === "" || (!NodePath.isAbsolute(value) && value.split("/").every(directoryName));

export function parseSettings(raw) {
  const cleanup = raw.cleanup ?? {};
  // A mistyped name must not quietly drop a protection.
  for (const key of Object.keys(cleanup)) if (!CLEANUP_KEYS.includes(key)) fail(`cleanup.${key}`);
  const stores = strings(cleanup.stores ?? [".t3", ".t3-stock"], "cleanup.stores", directoryName);
  if (!stores.length) fail("cleanup.stores");
  const settings = {
    stores,
    checkoutParents: strings(
      cleanup.checkoutParents ?? ["", "work"],
      "cleanup.checkoutParents",
      homeRelative,
    ),
    longIdleProjects: strings(
      cleanup.longIdleProjects ?? [],
      "cleanup.longIdleProjects",
      directoryName,
    ),
    outputMarkers: strings(cleanup.outputMarkers ?? [], "cleanup.outputMarkers", directoryName),
    unsetEnv: strings(raw.unsetEnv ?? [], "unsetEnv", (v) => /^[A-Z][A-Z0-9_]*$/.test(v)),
    resources: null,
    jobs: null,
    globalFile: raw.global?.file ?? (raw.global ? "global.json" : null),
  };
  if (raw.resources) {
    const { command, owned, reportKey = "resourceState" } = raw.resources;
    if (!strings(command, "resources.command").length) fail("resources.command");
    if (!owned || typeof owned !== "object" || Array.isArray(owned)) fail("resources.owned");
    // An empty prefix would claim every reference.
    strings(Object.values(owned), "resources.owned", (v) => v.length > 0);
    if (typeof reportKey !== "string") fail("resources.reportKey");
    settings.resources = { command, owned, reportKey };
  }
  if (raw.jobs) {
    const { module, reportKey = "finishedJobs" } = raw.jobs;
    if (typeof module !== "string" || typeof reportKey !== "string") fail("jobs");
    settings.jobs = { module, reportKey };
  }
  return settings;
}

export function loadSettings(
  file = process.env.CLEANUP_SETTINGS || NodePath.join(here, "fleet.json"),
) {
  if (!process.env.CLEANUP_SETTINGS && !NodeFS.existsSync(file)) return parseSettings({});
  return parseSettings(JSON.parse(NodeFS.readFileSync(file, "utf8")));
}

export function expand(value) {
  return value.replaceAll("{release}", here).replaceAll("{home}", NodeOS.homedir());
}
