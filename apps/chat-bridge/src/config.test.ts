import { assert, it } from "vite-plus/test";

import { DEFAULT_TOOLS_PORT, dmRoute, parseConfig } from "./config.ts";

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
