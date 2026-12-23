// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import { assert, it } from "vite-plus/test";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { applyRouting, DEFAULT_TOOLS_PORT, dmRoute, parseConfig, reloadRouting } from "./config.ts";

it("reads each machine's read-only base, reloads it without a restart and refuses anything but a full SHA", () => {
  const raw = { t3Url: "http://x", channelProjects: [], allowedUserIds: [] };
  const running = parseConfig(raw);
  assert.deepStrictEqual(running.readOnlyBases, {});
  const entry = { commit: "a".repeat(40), readyFile: "/home/sprite/work/.job-base/ready" };
  const readOnlyBases = { "env-a": entry };
  const result = applyRouting(running, parseConfig({ ...raw, readOnlyBases }));
  assert.deepStrictEqual(result, { changed: ["readOnlyBases"], needsRestart: [] });
  assert.deepStrictEqual(running.readOnlyBases, readOnlyBases);
  for (const bad of [
    [],
    { "env-a": "office-job-base" },
    { "env-a": { ...entry, commit: "87bcbad2a6" } },
    { "env-a": { ...entry, commit: "refs/tags/office-job-base" } },
    { "env-a": { ...entry, readyFile: "ready" } },
  ])
    assert.throws(() => parseConfig({ ...raw, readOnlyBases: bad }), /readOnlyBases/);
});

it("fills defaults and rejects a bad config", () => {
  const config = parseConfig({
    t3Url: "http://127.0.0.1:3773",
    t3EnvironmentId: "shared-environment",
    channelProjects: [{ channelId: "C1", projectId: "p" }],
    allowedUserIds: ["U1"],
  });
  assert.strictEqual(config.toolsPort, DEFAULT_TOOLS_PORT);
  assert.strictEqual(config.t3EnvironmentId, "shared-environment");
  assert.throws(
    () =>
      parseConfig({
        t3Url: "http://localhost",
        channelProjects: [],
        allowedUserIds: [],
        t3EnvironmentId: "",
      }),
    /t3EnvironmentId/,
  );
  assert.isFalse(config.allowEveryone, "the allowlist is the default");
  assert.isFalse(config.startTools, "slack_start and linear_start are off unless enabled");
  assert.throws(
    () =>
      parseConfig({ t3Url: "http://x", channelProjects: [], allowedUserIds: [], startTools: 1 }),
    /startTools/,
  );
  assert.throws(
    () =>
      parseConfig({
        t3Url: "http://x",
        channelProjects: [],
        allowedUserIds: [],
        allowEveryone: "yes",
      }),
    /allowEveryone/,
  );
  assert.throws(() => parseConfig({ channelProjects: [], allowedUserIds: [] }), /t3Url/);
  assert.isFalse(config.scheduleWakes, "no machines, nothing to wake");
  const machines = { env: { fileUrl: "https://sprite.example/__file", keyFile: "/k" } };
  const base = { t3Url: "http://x", channelProjects: [], allowedUserIds: [], machines };
  assert.isTrue(parseConfig(base).scheduleWakes, "on by default with machines");
  assert.strictEqual(parseConfig(base).scheduleWakeMaxMinutes, 30);
  assert.strictEqual(parseConfig(base).scheduleWakeMinSeconds, 20);
  assert.throws(
    () => parseConfig({ ...base, scheduleWakeMinSeconds: -1 }),
    /scheduleWakeMinSeconds/,
  );
  assert.isFalse(parseConfig({ ...base, scheduleWakes: false }).scheduleWakes);
  assert.throws(
    () => parseConfig({ ...base, scheduleWakeMaxMinutes: 0 }),
    /scheduleWakeMaxMinutes/,
  );
  assert.throws(
    () =>
      parseConfig({
        t3Url: "http://x",
        channelProjects: [],
        allowedUserIds: [],
        followUpMode: "queue",
      }),
    /followUpMode/,
  );
});

it("reads channel routes with a match, a worktree branch and a note", () => {
  const config = parseConfig({
    t3Url: "http://127.0.0.1:3773",
    channelProjects: [
      {
        channelId: "C1",
        projectId: "n",
        environmentId: "sprite-1",
        match: "[webapp]",
        worktreeFrom: "dev",
        note: "Light.",
      },
      { channelId: "C1", projectId: "p" },
    ],
    allowedUserIds: ["U1"],
  });
  assert.deepStrictEqual(config.channelProjects, [
    {
      channelId: "C1",
      projectId: "n",
      environmentId: "sprite-1",
      match: "[webapp]",
      worktreeFrom: "dev",
      note: "Light.",
    },
    { channelId: "C1", projectId: "p" },
  ]);
  assert.throws(
    () =>
      parseConfig({
        t3Url: "http://x",
        channelProjects: [{ channelId: "C1", projectId: "p", match: "" }],
        allowedUserIds: [],
      }),
    /match/,
  );
});

it("routes direct messages to a project, in a new worktree when dmWorktreeFrom is set", () => {
  const base = { t3Url: "http://x", channelProjects: [], allowedUserIds: [] };
  assert.isUndefined(dmRoute(parseConfig(base)));
  assert.deepStrictEqual(dmRoute(parseConfig({ ...base, dmProjectId: "p" })), { projectId: "p" });
  assert.deepStrictEqual(
    dmRoute(parseConfig({ ...base, dmProjectId: "p", dmWorktreeFrom: "dev" })),
    {
      projectId: "p",
      worktreeFrom: "dev",
    },
  );
  assert.throws(
    () => parseConfig({ ...base, dmProjectId: "p", dmWorktreeFrom: " " }),
    /dmWorktreeFrom/,
  );
  assert.throws(() => parseConfig({ ...base, dmWorktreeFrom: "dev" }), /dmWorktreeFrom/);
});

it("uses Socket Mode for Slack unless told to read Office's relay", () => {
  const base = { t3Url: "http://x", channelProjects: [], allowedUserIds: [] };
  assert.strictEqual(parseConfig(base).slack.transport, "socket");
  assert.strictEqual(
    parseConfig({ ...base, slack: { transport: "office-relay" } }).slack.transport,
    "office-relay",
  );
  assert.throws(() => parseConfig({ ...base, slack: { transport: "http" } }), /slack.transport/);
});

it("ignores legacy Slack machine buttons without losing the other settings", () => {
  const config = parseConfig({
    t3Url: "http://x",
    channelProjects: [],
    allowedUserIds: [],
    slack: {
      transport: "office-relay",
      threadConnections: { targets: ["web", "shared"], via: { fly: "Fly 1", other: "Other" } },
    },
  });
  assert.strictEqual(config.slack.transport, "office-relay");
  assert.notProperty(config.slack, "threadConnections");
});

it("reads former default models and rejects malformed ones", () => {
  const base = { t3Url: "http://x", channelProjects: [], allowedUserIds: [] };
  const astra = {
    instanceId: "codex",
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  assert.deepEqual(parseConfig({ ...base, formerModelSelections: [astra] }).formerModelSelections, [
    astra,
  ]);
  for (const bad of [
    astra,
    [{ instanceId: "codex" }],
    [{ ...astra, options: { reasoningEffort: "medium" } }],
    [{ ...astra, options: [null] }],
  ])
    assert.throws(
      () => parseConfig({ ...base, formerModelSelections: bad }),
      /formerModelSelections/,
    );
});

it("reads slack.memberChannels as a route, and serves only listed channels without it", () => {
  const base = { t3Url: "http://x", channelProjects: [], allowedUserIds: [] };
  assert.isUndefined(parseConfig(base).slack.memberChannels);
  assert.deepStrictEqual(
    parseConfig({ ...base, slack: { memberChannels: { projectId: "p", worktreeFrom: "dev" } } })
      .slack.memberChannels,
    { projectId: "p", worktreeFrom: "dev" },
  );
  assert.throws(() => parseConfig({ ...base, slack: { memberChannels: {} } }), /memberChannels/);
  assert.throws(() => parseConfig({ ...base, slack: { memberChannels: true } }), /memberChannels/);
});

it("routes may name a pool of machines", () => {
  const pools = {
    shared: [
      { environmentId: "env-a", projectId: "p-a" },
      { environmentId: "env-b", projectId: "p-b" },
    ],
  };
  const base = { t3Url: "http://x", allowedUserIds: [], pools };
  const config = parseConfig({
    ...base,
    channelProjects: [
      { channelId: "C1", pool: "shared", worktreeFrom: "dev" },
      { channelId: "C2", projectId: "p", environmentId: "env-c" },
    ],
    dmPool: "shared",
    dmWorktreeFrom: "dev",
    slack: { memberChannels: { pool: "shared" } },
  });
  // The first member stands in until a chat is placed.
  assert.deepStrictEqual(config.channelProjects[0], {
    channelId: "C1",
    projectId: "p-a",
    environmentId: "env-a",
    pool: pools.shared,
    worktreeFrom: "dev",
  });
  assert.isUndefined(config.channelProjects[1]!.pool);
  assert.deepStrictEqual(dmRoute(config), {
    projectId: "p-a",
    environmentId: "env-a",
    pool: pools.shared,
    worktreeFrom: "dev",
  });
  assert.deepStrictEqual(config.slack.memberChannels?.pool, pools.shared);
  // A config without pools reads as before.
  const plain = parseConfig({
    t3Url: "http://x",
    allowedUserIds: [],
    channelProjects: [{ channelId: "C1", projectId: "p" }],
  });
  assert.deepStrictEqual(plain.pools, {});
  assert.deepStrictEqual(plain.channelProjects, [{ channelId: "C1", projectId: "p" }]);

  const bad = (extra: Record<string, unknown>, message: RegExp) =>
    assert.throws(() => parseConfig({ ...base, channelProjects: [], ...extra }), message);
  bad({ channelProjects: [{ channelId: "C1", pool: "missing" }] }, /pool must name/);
  bad(
    { channelProjects: [{ channelId: "C1", pool: "shared", environmentId: "env-a" }] },
    /both pool and environmentId/,
  );
  bad({ pools: { empty: [] } }, /at least one machine/);
  bad({ pools: { one: [{ environmentId: "env-a" }] } }, /environmentId and a projectId/);
  bad({ pools: { twice: [pools.shared[0], pools.shared[0]] } }, /twice/);
  bad({ dmPool: "shared", dmEnvironmentId: "env-a" }, /dmPool replaces/);
  bad({ channelProjects: [{ channelId: "C1" }] }, /channelId and projectId/);
});

it("applies a changed config's routing in place and keeps the old one when the file is bad", () => {
  const raw = {
    t3Url: "http://x",
    allowedUserIds: ["U1"],
    channelProjects: [{ channelId: "C1", projectId: "p", environmentId: "env-old" }],
    dmMachines: [{ environmentId: "env-old", projectId: "p", userId: "U1" }],
    slack: { memberChannels: { projectId: "p", environmentId: "env-old" } },
  };
  const running = parseConfig(raw);
  const held = running;
  const result = applyRouting(
    running,
    parseConfig({
      ...raw,
      channelProjects: [{ channelId: "C1", pool: "shared" }],
      pools: { shared: [{ environmentId: "env-new", projectId: "p-new" }] },
      dmMachines: [{ environmentId: "env-new", projectId: "p-new", userId: "U1" }],
      slack: { memberChannels: { projectId: "p-new", environmentId: "env-new" } },
      toolsPort: 4000,
    }),
  );
  assert.sameMembers(
    [...result.changed],
    ["channelProjects", "pools", "dmMachines", "slack.memberChannels"],
  );
  assert.deepStrictEqual(result.needsRestart, ["toolsPort"]);
  // The same object, so everything holding the running config sees the new routes.
  assert.strictEqual(held.channelProjects[0]!.environmentId, "env-new");
  assert.strictEqual(held.dmMachines[0]!.environmentId, "env-new");
  assert.strictEqual(held.slack.memberChannels?.environmentId, "env-new");
  assert.notStrictEqual(held.toolsPort, 4000, "other settings wait for a restart");

  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bridge-config-"));
  const file = NodePath.join(dir, "config.json");
  const lines: Array<string> = [];
  NodeFS.writeFileSync(file, '{ "t3Url": "http://x", "channelProjects": [');
  assert.isFalse(reloadRouting(file, running, (line) => lines.push(line)));
  assert.match(lines[0]!, /keeping the routes already loaded/);
  assert.strictEqual(held.channelProjects[0]!.environmentId, "env-new");
  NodeFS.writeFileSync(file, JSON.stringify({ ...raw, toolsPort: 4000, pools: {} }));
  assert.isTrue(reloadRouting(file, running, (line) => lines.push(line)));
  assert.strictEqual(held.channelProjects[0]!.environmentId, "env-old");
  assert.match(lines[1]!, /Reloaded routing/);
  assert.isFalse(
    reloadRouting(file, running, (line) => lines.push(line)),
    "nothing changed",
  );
  NodeFS.rmSync(dir, { recursive: true });
});

it("allows Slack channels to opt into routing Office starts", () => {
  const parse = (routeOffice: unknown) =>
    parseConfig({
      t3Url: "http://localhost",
      allowedUserIds: [],
      channelProjects: [{ channelId: "C1", projectId: "shared", routeOffice }],
    });
  assert.isTrue(parse(true).channelProjects[0]?.routeOffice);
  assert.isUndefined(parse(false).channelProjects[0]?.routeOffice);
  assert.throws(() => parse("true"), /routeOffice/);
});

it("reads slack.teammateDms as member ids, off without it, and reloads it", () => {
  const parse = (slack?: unknown) =>
    parseConfig({ t3Url: "http://x", allowedUserIds: [], channelProjects: [], slack });
  assert.isUndefined(parse().slack.teammateDms);
  for (const bad of ["U0JEN", ["jen"], ["C0123"], ["USLACKBOT"], [""]])
    assert.throws(() => parse({ teammateDms: bad }), /slack.teammateDms/);
  const running = parse({ teammateDms: ["U0JEN", "U0BO"] });
  const removed = applyRouting(running, parse({ teammateDms: ["U0BO"] }));
  assert.deepStrictEqual(removed, { changed: ["slack.teammateDms"], needsRestart: [] });
  assert.deepStrictEqual(running.slack.teammateDms, ["U0BO"]);
  applyRouting(running, parse({}));
  assert.isUndefined(running.slack.teammateDms);
});
