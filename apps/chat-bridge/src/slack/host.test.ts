import type { Chat } from "chat";
import { assert, it } from "vite-plus/test";

import { fakeSlackApi } from "./fakeSlackApi.ts";
import { NO_REACT_TO_STARTER, openThreadButton, slackPlatform } from "./platform.ts";

import {
  chatThreadKeyOf,
  mentionedUserIds,
  fileShared,
  redactSlackSecrets,
  uploadedFileIds,
  waitUntil,
  splitMarkdown,
  stripBotMention,
  toEarlierMessages,
  toInboundEvent,
  createSlackHost,
  type SlackChatHost,
  type SlackTransport,
} from "./host.ts";

it("strips only the leading bot mention", () => {
  assert.strictEqual(stripBotMention("@t3 fix it", ["t3"]), "fix it");
  assert.strictEqual(stripBotMention("@T3: fix it", ["t3"]), "fix it");
  assert.strictEqual(stripBotMention("ask @t3 later", ["t3"]), "ask @t3 later");
  assert.strictEqual(stripBotMention("@t3bot hi", ["t3"]), "@t3bot hi");
  // Slack renders the mention with the bot's display name, or its id when the lookup failed.
  assert.strictEqual(
    stripBotMention("@[Dev] Helper what?", ["[Dev] Helper", "dev-helper"]),
    "what?",
  );
  assert.strictEqual(stripBotMention("@U0BOT hi", ["", "t3", "U0BOT"]), "hi");
});

it("maps a Chat SDK message to an inbound event", () => {
  const event = toInboundEvent(
    { id: "slack:C0MAPPED:1700000000.000100" },
    {
      id: "1700000000.000200",
      text: "@t3 also the lint",
      author: { userId: "U1", userName: "ada", fullName: "Ada", isBot: false, isMe: false },
      raw: {
        files: [{ name: "trace.log", url_private_download: "https://files.slack.com/trace.log" }],
      },
    },
    {
      kind: "follow_up",
      addressed: true,
      botNames: ["t3"],
      mentions: [{ userId: "U2", name: "Grace" }],
    },
  );
  const { files, ...rest } = event;
  assert.deepStrictEqual(rest, {
    eventId: "slack:C0MAPPED:1700000000.000200",
    chatThreadKey: "slack:C0MAPPED:1700000000.000100",
    channelId: "C0MAPPED",
    messageId: "1700000000.000200",
    kind: "follow_up",
    addressed: true,
    direct: false,
    author: { userId: "U1", userName: "ada", fullName: "Ada" },
    text: "also the lint",
    mentions: [{ userId: "U2", name: "Grace" }],
  });
  assert.deepStrictEqual(files, [
    {
      name: "trace.log",
      mimeType: undefined,
      sizeBytes: undefined,
      url: "https://files.slack.com/trace.log",
    },
  ]);
});

it("reads mentioned user ids from Slack's raw text, without the bot", () => {
  assert.deepStrictEqual(
    mentionedUserIds("<@U0BOT> ask <@U0GRACE|grace> and <@U0ADA>, then <@U0GRACE>", "U0BOT"),
    ["U0GRACE", "U0ADA"],
  );
  assert.deepStrictEqual(mentionedUserIds(undefined, "U0BOT"), []);
});

it("redacts Slack tokens and socket tickets", () => {
  assert.strictEqual(
    redactSlackSecrets(
      "xoxb-123-456-abcDEF and xapp-1-A0-789-ff; wss://x/?ticket=abc-123&app_id=A0",
    ),
    "<redacted> and <redacted>; wss://x/?ticket=<redacted>&app_id=A0",
  );
});

it("reads the thread before a message, oldest first, with names and files", async () => {
  const downloads: Array<string> = [];
  const earlier = await toEarlierMessages(
    [
      { ts: "100.3", user: "U0GRACE", text: "if a &lt; b &amp;&amp; c &gt; d" },
      {
        ts: "100.1",
        user: "U0ADA",
        text: "first <@U0GRACE>",
        files: [
          {
            name: "a.png",
            mimetype: "image/png",
            size: 3,
            url_private_download: "https://files/a",
          },
        ],
      },
      {
        ts: "100.2",
        bot_id: "B1",
        bot_profile: { name: "CI" },
        text: "build failed",
        files: [{ name: "gone" }],
      },
      { ts: "100.4", user: "U0ADA", text: "" },
      { ts: "100.5", user: "U0ADA", text: "the mention itself" },
      { ts: "100.6", user: "U0ADA", text: "after" },
    ],
    "100.5",
    async (userId) => (userId === "U0ADA" ? "Ada" : "Grace"),
    async (url) => {
      downloads.push(url);
      return new Uint8Array([1]);
    },
  );
  assert.deepStrictEqual(
    earlier.map(({ files, ...rest }) => ({ ...rest, files: files.map((file) => file.name) })),
    [
      { userId: "U0ADA", name: "Ada", isBot: false, text: "first <@U0GRACE>", files: ["a.png"] },
      { userId: "", name: "CI", isBot: true, text: "build failed", files: ["gone"] },
      { userId: "U0GRACE", name: "Grace", isBot: false, text: "if a < b && c > d", files: [] },
    ],
  );
  assert.strictEqual(earlier[0]!.files[0]!.mimeType, "image/png");
  await earlier[0]!.files[0]!.fetch!();
  assert.deepStrictEqual(downloads, ["https://files/a"]);
  // A file Slack no longer serves has no download link.
  assert.strictEqual(earlier[1]!.files[0]!.fetch, undefined);
});

it("gives each top-level direct message its own thread", () => {
  assert.strictEqual(chatThreadKeyOf("slack:D0AB:", "300.1"), "slack:D0AB:300.1");
  assert.strictEqual(chatThreadKeyOf("slack:D0AB:300.1", "300.2"), "slack:D0AB:300.1");
  assert.strictEqual(chatThreadKeyOf("slack:C0AB:100.1", "100.2"), "slack:C0AB:100.1");
});

it("splits long markdown at line breaks and keeps code blocks whole", () => {
  assert.deepStrictEqual(splitMarkdown("short"), ["short"]);
  const paragraph = "word ".repeat(30).trim();
  const text = [
    paragraph,
    paragraph,
    "```ts",
    "const a = 1;",
    "const b = 2;",
    "```",
    paragraph,
  ].join("\n");
  const parts = splitMarkdown(text, 300);
  assert.isAbove(parts.length, 1);
  for (const part of parts) {
    assert.isAtMost(part.length, 300);
    // Every part has balanced fences.
    assert.strictEqual((part.match(/```/g) ?? []).length % 2, 0);
  }
  assert.strictEqual(
    parts
      .join("\n")
      .replaceAll(/```(ts)?\n?/g, "")
      .replaceAll(/\s+/g, " "),
    text.replaceAll(/```(ts)?\n?/g, "").replaceAll(/\s+/g, " "),
  );

  const oneLine = "x".repeat(1000);
  // A line too long for one part is cut, so a part may end mid-line.
  assert.strictEqual(splitMarkdown(oneLine, 300).join("").replaceAll("\n", ""), oneLine);
});

it("finds the uploaded files and waits until Slack shows them in the thread", async () => {
  assert.deepStrictEqual(
    uploadedFileIds({ files: [{ files: [{ id: "F1" }] }, { files: [{ id: "F2" }, {}] }] }),
    ["F1", "F2"],
  );
  const inThread = { shares: { public: { C1: [{ ts: "200.1", thread_ts: "100.1" }] } } };
  assert.isTrue(fileShared(inThread, "C1", "100.1"));
  assert.isFalse(fileShared(inThread, "C1", "999.1"));
  assert.isFalse(fileShared({}, "C1", "100.1"));
  assert.isTrue(fileShared({ shares: { private: { D1: [{ ts: "5.1" }] } } }, "D1", undefined));

  let clock = 0;
  let checks = 0;
  const shown = await waitUntil(async () => ++checks === 3, {
    timeoutMs: 60_000,
    intervalMs: 2_000,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  assert.isTrue(shown);
  assert.strictEqual(checks, 3);
  const never = await waitUntil(async () => false, {
    timeoutMs: 6_000,
    intervalMs: 2_000,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  assert.isFalse(never);
});

/** The Slack-only calls, against a fake Slack Web API; none of these need a running `Chat`. */
async function hostOn(
  handlers: Parameters<typeof fakeSlackApi>[0],
  transport: SlackTransport = { kind: "socket", appToken: "xapp-test" },
  chat = {} as Chat,
) {
  const api = await fakeSlackApi(handlers);
  const logs: Array<string> = [];
  const parts = createSlackHost({
    botToken: "xoxb-test",
    transport,
    botUserId: "UBOT",
    deliverBots: ["BJOAN"],
    apiUrl: api.apiUrl,
    onEvent: async () => ({ type: "pending" }),
    log: (level, line) => void logs.push(`${level}: ${line}`),
  });
  return { api, logs, host: parts.connect(chat) };
}

const USERS = {
  "users.info": (args: Record<string, string>) => ({
    ok: true,
    user: { id: args.user, name: "ada", real_name: "Ada" },
  }),
};

/** A `Chat` that records what the SDK would post as markdown. */
function recordingChat() {
  const posted: Array<{ readonly key: string; readonly markdown: string }> = [];
  const chat = {
    thread: (key: string) => ({
      post: async (message: { markdown: string }) => {
        posted.push({ key, markdown: message.markdown });
        return { id: "300.0" };
      },
    }),
  } as unknown as Chat;
  return { chat, posted };
}

it("posts a reply with a table as Slack blocks, and one without as markdown, files last", async () => {
  const { chat, posted } = recordingChat();
  let apiUrl = "";
  const { api, host } = await hostOn(
    {
      "chat.postMessage": () => ({ ok: true, channel: "C1", ts: "300.1" }),
      "files.getUploadURLExternal": () => ({
        ok: true,
        upload_url: `${apiUrl}upload`,
        file_id: "F1",
      }),
      upload: () => ({ ok: true }),
      "files.completeUploadExternal": () => ({ ok: true, files: [{ id: "F1" }] }),
      "files.info": () => ({
        ok: true,
        file: { id: "F1", shares: { public: { C1: [{ ts: "300.2", thread_ts: "100.1" }] } } },
      }),
    },
    undefined,
    chat,
  );
  apiUrl = api.apiUrl;
  try {
    const receipt = await host.post({ chatThreadKey: "slack:C1:100.1", text: "No *table* here." });
    assert.strictEqual(receipt.messageTs, "300.0");
    assert.deepStrictEqual(posted, [{ key: "slack:C1:100.1", markdown: "No *table* here." }]);
    assert.isEmpty(api.calls);

    await host.post({
      chatThreadKey: "slack:C1:100.1",
      text: "Results:\n\n| check | state |\n|---|---|\n| lint | **pass** |",
      files: [{ filename: "log.txt", data: Buffer.from("ok") }],
    });
    assert.lengthOf(posted, 1);
    const [message, ...rest] = api.calls;
    assert.strictEqual(message!.method, "chat.postMessage");
    assert.strictEqual(message!.args.channel, "C1");
    assert.strictEqual(message!.args.thread_ts, "100.1");
    const blocks = JSON.parse(message!.args.blocks!) as Array<Record<string, unknown>>;
    assert.deepStrictEqual(
      blocks.map((block) => block.type),
      ["markdown", "table"],
    );
    assert.deepStrictEqual(blocks[1]!.column_settings, [
      { is_wrapped: true },
      { is_wrapped: true },
    ]);
    assert.include(message!.args.text, "Results:");
    assert.include(message!.args.text, "lint");
    // The table took the text, so the files go after it without a comment.
    const complete = rest.find((call) => call.method === "files.completeUploadExternal");
    assert.ok(complete);
    assert.isUndefined(complete.args.initial_comment);
    assert.strictEqual(complete.args.thread_ts, "100.1");

    // Without a table, the text still rides on the upload as its comment.
    api.calls.length = 0;
    await host.post({
      chatThreadKey: "slack:C1:100.1",
      text: "Here is *the log*.",
      files: [{ filename: "log.txt", data: Buffer.from("ok") }],
    });
    assert.lengthOf(posted, 1);
    assert.notInclude(
      api.calls.map((call) => call.method),
      "chat.postMessage",
    );
    assert.strictEqual(
      api.calls.find((call) => call.method === "files.completeUploadExternal")!.args
        .initial_comment,
      "Here is _the log_.",
    );
  } finally {
    await api.close();
  }
});

it("skips a thread Slack can't read during catch-up, and still reads the rest", async () => {
  const { api, logs, host } = await hostOn({
    ...USERS,
    "conversations.replies": (args) =>
      args.ts === "100.1"
        ? { ok: false, error: "thread_not_found" }
        : {
            ok: true,
            messages: [
              { ts: "200.1", user: "U1", text: "start" },
              { ts: "200.5", thread_ts: "200.1", user: "U1", text: "while you were down" },
            ],
          },
  });
  try {
    const events = await host.missedEvents!({
      since: 150_000,
      threads: ["slack:C1:100.1", "slack:C1:200.1"],
      channels: [],
    });
    assert.deepStrictEqual(
      events.map((event) => [event.chatThreadKey, event.text]),
      [["slack:C1:200.1", "while you were down"]],
    );
    assert.isTrue(logs.some((line) => line.includes("slack:C1:100.1: thread_not_found")));
  } finally {
    await api.close();
  }
});

it("delivers a listed bot's messages as asides, and drops its own and other bots' messages", async () => {
  const { api, host } = await hostOn({
    ...USERS,
    "conversations.replies": () => ({
      ok: true,
      messages: [
        { ts: "200.1", user: "U1", text: "start" },
        { ts: "200.2", thread_ts: "200.1", user: "UBOT", bot_id: "BBOT", text: "own post" },
        { ts: "200.3", thread_ts: "200.1", bot_id: "BOTHER", text: "<@UBOT> other bot" },
        {
          ts: "200.4",
          thread_ts: "200.1",
          bot_id: "BJOAN",
          bot_profile: { name: "Joan" },
          text: "<@UBOT> Crawl and Scrape complete",
        },
      ],
    }),
    "conversations.history": () => ({
      ok: true,
      messages: [{ ts: "300.1", bot_id: "BJOAN", text: "<@UBOT> new job" }],
    }),
  });
  try {
    const events = await host.missedEvents!({
      since: 150_000,
      threads: ["slack:C1:200.1"],
      channels: ["C1"],
    });
    assert.deepStrictEqual(
      events.map((event) => [event.messageId, event.kind, event.addressed, event.author]),
      [
        [
          "200.4",
          "follow_up",
          false,
          { userId: "BJOAN", userName: "unknown", fullName: "Joan", isBot: true },
        ],
        // A mention by a listed bot is still never a request, so it starts nothing.
        [
          "300.1",
          "follow_up",
          false,
          { userId: "BJOAN", userName: "unknown", fullName: "unknown", isBot: true },
        ],
      ],
    );
  } finally {
    await api.close();
  }
});

it("marks a working thread processing, so Slack offers its Stop button, with the status text", async () => {
  const { api, logs, host } = await hostOn({
    "agents.sessions.setStatus": () => ({ ok: true }),
    "assistant.threads.setStatus": () => ({ ok: true }),
  });
  try {
    await host.setState("slack:C1:100.1", "processing", "Running the tests");
    await host.setState("slack:C1:100.1", "active", "");
    assert.deepStrictEqual(
      api.calls.map((call) => [call.method, call.args.status]),
      [
        ["agents.sessions.setStatus", "processing"],
        ["assistant.threads.setStatus", "Running the tests"],
        ["agents.sessions.setStatus", "active"],
      ],
    );
    assert.isEmpty(logs);
  } finally {
    await api.close();
  }
});

it("says once when Slack can't show Stop because the app misses agent_session_stopped", async () => {
  const { api, logs, host } = await hostOn({
    "agents.sessions.setStatus": () => ({
      ok: true,
      response_metadata: { warnings: ["missing_agent_session_stopped_event_subscription"] },
    }),
    "assistant.threads.setStatus": () => ({ ok: true }),
  });
  try {
    await host.setState("slack:C1:100.1", "processing", "Thinking");
    await host.setState("slack:C1:100.1", "processing", "Thinking");
    assert.lengthOf(
      logs.filter((line) => line.includes("agent_session_stopped")),
      1,
    );
  } finally {
    await api.close();
  }
});

it("reads one message back from Slack as the event it arrived as", async () => {
  const { api, host } = await hostOn({
    ...USERS,
    "conversations.replies": () => ({
      ok: true,
      messages: [
        { ts: "100.1", user: "U1", text: "<@UBOT> fix the build" },
        { ts: "100.4", thread_ts: "100.1", user: "U1", text: "and the lint" },
      ],
    }),
  });
  try {
    const reply = await host.messageEvent("C1", "100.4");
    assert.deepInclude(reply!, {
      eventId: "slack:C1:100.4",
      chatThreadKey: "slack:C1:100.1",
      kind: "follow_up",
      addressed: false,
      text: "and the lint",
    });
    const mention = await host.messageEvent("C1", "100.1");
    assert.deepInclude(mention!, {
      eventId: "slack:C1:100.1",
      chatThreadKey: "slack:C1:100.1",
      kind: "mention",
      addressed: true,
      text: "fix the build",
    });
    assert.isUndefined(await host.messageEvent("C1", "999.9"));
  } finally {
    await api.close();
  }
});

it("lets guests and Slack Connect people through the person check, but not bots or deleted users", async () => {
  const people: Record<string, Record<string, unknown>> = {
    UGUEST: { team_id: "T1", is_restricted: true },
    UULTRA: { team_id: "T1", is_ultra_restricted: true },
    UCONNECT: { team_id: "T2" },
    UFULL: { team_id: "T1" },
    UBOT2: { team_id: "T1", is_bot: true },
    UGONE: { team_id: "T1", deleted: true },
  };
  const { api, host } = await hostOn(
    {
      "auth.test": () => ({ ok: true, team_id: "T1", user_id: "UBOT" }),
      "users.info": (args: Record<string, string>) => ({
        ok: true,
        user: { id: args.user, name: "x", ...people[args.user ?? ""] },
      }),
    },
    { kind: "outbound" },
  );
  try {
    const person: Record<string, boolean> = {};
    const member: Record<string, boolean> = {};
    for (const id of Object.keys(people)) {
      person[id] = await host.isPerson(id);
      member[id] = await host.isWorkspaceMember(id);
    }
    assert.deepStrictEqual(person, {
      UGUEST: true,
      UULTRA: true,
      UCONNECT: true,
      UFULL: true,
      UBOT2: false,
      UGONE: false,
    });
    // Full membership is the stricter rule.
    assert.deepStrictEqual(member, {
      UGUEST: false,
      UULTRA: false,
      UCONNECT: false,
      UFULL: true,
      UBOT2: false,
      UGONE: false,
    });
  } finally {
    await api.close();
  }
});

it("admits full members unless the config says any person, whatever the transport", async () => {
  const asked: Array<string> = [];
  const host = {
    isPerson: async (userId: string) => asked.push(`person ${userId}`) > 0,
    isWorkspaceMember: async (userId: string) => asked.push(`member ${userId}`) < 0,
  } as unknown as SlackChatHost;
  const platformWith = (eligibility?: "workspace" | "person") =>
    slackPlatform({
      host: () => host,
      access: { allowedUserIds: [], allowEveryone: true },
      channelRoutes: [],
      ...(eligibility === undefined ? {} : { eligibility }),
    });
  assert.isTrue(await platformWith("person").isEligible!("UGUEST"));
  assert.isFalse(await platformWith("workspace").isEligible!("UGUEST"));
  assert.isFalse(await platformWith().isEligible!("UGUEST"));
  assert.deepStrictEqual(asked, ["person UGUEST", "member UGUEST", "member UGUEST"]);
});

it("tells the agent not to react only when someone who asked for that starts the chat", () => {
  const { firstTurnNote } = slackPlatform({
    host: () => undefined,
    access: { allowedUserIds: [] },
    channelRoutes: [],
    noReactionUserIds: ["UQUIET"],
  });
  const startedBy = (userId: string) =>
    firstTurnNote("key", { author: { userId } } as Parameters<typeof firstTurnNote>[1]);
  assert.include(startedBy("UQUIET"), NO_REACT_TO_STARTER);
  assert.notInclude(startedBy("U1"), NO_REACT_TO_STARTER);
});

it("serves a channel only while the bot is a member and it isn't Slack Connect", async () => {
  const channels: Record<string, Record<string, unknown> | undefined> = {
    CIN: { is_member: true },
    COUT: { is_member: false },
    CCONNECT: { is_member: true, is_ext_shared: true },
    CPENDING: { is_member: true, is_pending_ext_shared: true },
  };
  const { api, host } = await hostOn({
    "conversations.info": (args) => {
      const channel = channels[args.channel ?? ""];
      return channel === undefined
        ? { ok: false, error: "channel_not_found" }
        : { ok: true, channel: { id: args.channel, ...channel } };
    },
  });
  try {
    const served: Record<string, boolean> = {};
    for (const id of ["CIN", "COUT", "CCONNECT", "CPENDING", "CPRIVATE"]) {
      served[id] = await host.isMemberChannel(id);
    }
    assert.deepStrictEqual(served, {
      CIN: true,
      COUT: false,
      CCONNECT: false,
      CPENDING: false,
      CPRIVATE: false,
    });
    // Answers are cached.
    await host.isMemberChannel("CIN");
    assert.lengthOf(
      api.calls.filter((call) => call.method === "conversations.info"),
      5,
    );
  } finally {
    await api.close();
  }
});

it("doesn't count Slackbot as a person", async () => {
  const { api, host } = await hostOn(
    {
      "users.info": (args: Record<string, string>) => ({
        ok: true,
        user: { id: args.user, name: "slackbot", team_id: "T1" },
      }),
    },
    { kind: "outbound" },
  );
  try {
    assert.isFalse(await host.isPerson("USLACKBOT"));
  } finally {
    await api.close();
  }
});

it("puts one Open in T3 Code button below the agent notice for internal threads", async () => {
  const { api, host } = await hostOn({
    "auth.test": () => ({ ok: true, team_id: "T1", user_id: "UBOT" }),
    "users.info": (args) => ({
      ok: true,
      user: { id: args.user, team_id: "T1", is_restricted: args.user === "UGUEST" },
    }),
    "conversations.info": (args) => ({
      ok: true,
      channel: { is_member: true, is_ext_shared: args.channel === "CEXTERNAL" },
    }),
    "chat.postMessage": () => ({ ok: true, channel: "C1", ts: "300.1" }),
  });
  try {
    const launch = slackPlatform({
      localEnvironmentId: "fly",
      host: () => host,
      access: { allowedUserIds: [] },
      channelRoutes: [],
    }).threadStarted!;
    await launch("slack:C1:100.1", "mcp:launch:a%3Ab", "sprite", "U1");
    await launch("slack:C1:100.2", "thread.2", undefined, "U1");
    await launch("slack:CEXTERNAL:100.3", "private", "sprite", "U1");
    await launch("slack:D1:100.4", "dm", "sprite", "U1");
    await launch("slack:D2:100.5", "private", "sprite", "UGUEST");
    await launch("slack:C1:200.1", "web.1", "web", "U1");
    await launch("slack:C1:200.2", "personal", "personal-sprite", "U1");
    const posts = api.calls.filter((call) => call.method === "chat.postMessage");
    const paths = [
      "sprite/mcp%3Alaunch%3Aa%253Ab",
      "fly/thread%2E2",
      "sprite/dm",
      "web/web%2E1",
      "personal-sprite/personal",
    ];
    assert.lengthOf(posts, paths.length);
    for (const [index, post] of posts.entries()) {
      const blocks = JSON.parse(post.args.blocks!);
      assert.equal(post.args.text, "Agent started. Open in T3 Code");
      assert.lengthOf(blocks, 2);
      assert.deepEqual(blocks[0], {
        type: "section",
        text: { type: "mrkdwn", text: "*Agent started*" },
      });
      assert.equal(blocks[1].type, "actions");
      assert.lengthOf(blocks[1].elements, 1);
      assert.deepEqual(blocks[1].elements[0], {
        url: `https://app.t3.codes/threads/${paths[index]}`,
        type: "button",
        action_id: "open_t3_thread",
        text: { type: "plain_text", text: "Open in T3 Code" },
      });
      assert.notInclude(post.args.blocks!, "Via ");
    }
    assert.equal(posts[2]!.args.channel, "D1");
    const first = posts[0]!.args;
    assert.equal(first.channel, "C1");
    assert.equal(first.thread_ts, "100.1");
  } finally {
    await api.close();
  }
});

it("checks an exact reply against its parent even when a bot posted it", async () => {
  const root = "1700000000.000111";
  const reply = "1700000000.000222";
  const { api, host } = await hostOn({
    "conversations.replies": () => ({
      ok: true,
      messages: [{ ts: root }, { ts: reply, thread_ts: root, bot_id: "BTEST" }],
    }),
  });
  try {
    assert.equal(await host.messageRoot("C123", reply, root), root);
    assert.equal(await host.messageRoot("C123", root), root);
    assert.isUndefined(await host.messageRoot("C123", "1700000000.000333", root));
    const call = api.calls.find((x) => x.method === "conversations.replies")!;
    assert.deepInclude(call.args, { channel: "C123", ts: root, oldest: reply, latest: reply });
  } finally {
    await api.close();
  }
});

it("formats links the same way with and without an action button", async () => {
  const { api, host } = await hostOn({
    "chat.postMessage": () => ({ ok: true, channel: "DTEST", ts: "123.456" }),
  });
  try {
    const text = "Open [the guide](https://example.org/guide)";
    await host.startThread("UTEST", text);
    await host.startThread("UTEST", text, undefined, { button: openThreadButton("own", "thread") });
    const posts = api.calls.filter((call) => call.method === "chat.postMessage");
    assert.lengthOf(posts, 2);
    const plain = JSON.parse(posts[0]!.args.blocks!);
    const linked = JSON.parse(posts[1]!.args.blocks!);
    assert.deepEqual(plain, linked.slice(0, 1));
    assert.include(plain[0].text.text, "<https://example.org/guide|the guide>");
  } finally {
    await api.close();
  }
});

it("includes the recipient link in the one initial DM without interpreting mentions", async () => {
  const { api, host } = await hostOn({
    "chat.postMessage": () => ({ ok: true, channel: "DTEST", ts: "123.456" }),
  });
  try {
    const key = await host.startThread(
      "UTEST",
      "Check <!channel> [the PR](https://example.org/pull/42) and [help](https://example.org/help).",
      undefined,
      { button: openThreadButton("own", "mcp:launch:a%3Ab"), allowMentions: false },
    );
    assert.equal(key, "slack:DTEST:123.456");
    const posts = api.calls.filter((call) => call.method === "chat.postMessage");
    assert.lengthOf(posts, 1);
    const blocks = JSON.parse(posts[0]!.args.blocks!);
    assert.equal(blocks[0].text.type, "mrkdwn");
    assert.equal(blocks[0].text.verbatim, true);
    assert.equal(blocks[0].text.text, posts[0]!.args.text);
    assert.include(blocks[0].text.text, "<https://example.org/pull/42|the PR>");
    assert.include(blocks[0].text.text, "<https://example.org/help|help>");
    assert.notInclude(posts[0]!.args.text, "<!channel>");
    assert.equal(
      blocks[1].elements[0].url,
      "https://app.t3.codes/threads/own/mcp%3Alaunch%3Aa%253Ab",
    );
  } finally {
    await api.close();
  }
});
