import type { Chat } from "chat";
import { assert, it } from "vite-plus/test";

import { fakeSlackApi } from "./fakeSlackApi.ts";
import { slackEligibility, slackPlatform } from "./platform.ts";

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
  feedbackTargetFromMessages,
  createSlackHost,
  type SlackChatHost,
  type SlackTransport,
} from "./host.ts";

it("selects the newest tagged Office bot post, including custom authors, but never another bot", () => {
  const tagged = (ts: string, threadId: string) => ({
    ts,
    bot_id: "BOFFICE",
    metadata: { event_type: "office_feedback_thread", event_payload: { t3_thread_id: threadId } },
  });
  const messages = [
    tagged("1.1", "root-owner"),
    tagged("2.1", "new-owner"),
    { ...tagged("3.1", "forged-owner"), bot_id: "BOTHER", user: "UHUMAN" },
    { ts: "4.1", bot_id: "BOFFICE", text: "ordinary Office reply" },
    tagged("6.1", "future-owner"),
  ];
  const identity = { userId: "UOFFICE", botId: "BOFFICE" };
  assert.deepEqual(feedbackTargetFromMessages(messages, identity, "5.1"), {
    threadId: "new-owner",
    threadTs: "2.1",
  });
  assert.isUndefined(feedbackTargetFromMessages(messages, identity, "5.1", true));
  assert.deepEqual(feedbackTargetFromMessages(messages, identity, "2.2", true), {
    threadId: "new-owner",
    threadTs: "2.1",
  });
  assert.isUndefined(
    feedbackTargetFromMessages([tagged("1.1", "old")], identity, "172802.1", true),
  );
  assert.isUndefined(
    feedbackTargetFromMessages([{ ...tagged("1.1", "forged"), bot_id: "BOTHER" }], identity, "2.1"),
  );
});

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
      post: async (message: { markdown: string }) =>
        void posted.push({ key, markdown: message.markdown }),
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
    await host.post({ chatThreadKey: "slack:C1:100.1", text: "No *table* here." });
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
          bot_profile: { name: "Joan of Affil" },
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
          { userId: "BJOAN", userName: "unknown", fullName: "Joan of Affil", isBot: true },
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

it("lets guests and Slack Connect people through the relay's person check, but not bots or deleted users", async () => {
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
    { kind: "office-relay" },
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
    // Socket Mode keeps its stricter rule.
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

it("asks the person check behind Office's relay and the member check in Socket Mode", async () => {
  const asked: Array<string> = [];
  const host = {
    isPerson: async (userId: string) => {
      asked.push(`person ${userId}`);
      return true;
    },
    isWorkspaceMember: async (userId: string) => {
      asked.push(`member ${userId}`);
      return false;
    },
  } as unknown as SlackChatHost;
  const platformOn = (transport: SlackTransport) =>
    slackPlatform({
      host: () => host,
      access: { allowedUserIds: [], allowEveryone: true },
      channelRoutes: [],
      eligibility: slackEligibility(transport),
    });
  assert.isTrue(await platformOn({ kind: "office-relay" }).isEligible!("UGUEST"));
  assert.isFalse(await platformOn({ kind: "socket", appToken: "xapp-test" }).isEligible!("UGUEST"));
  assert.deepStrictEqual(asked, ["person UGUEST", "member UGUEST"]);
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
    { kind: "office-relay" },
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
      assert.equal(post.args.text, "Office agent started. Open in T3 Code");
      assert.lengthOf(blocks, 2);
      assert.deepEqual(blocks[0], {
        type: "section",
        text: { type: "mrkdwn", text: "*Office agent started*" },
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

it("sends a teammate DM in one attempt, and tells a refusal from an unknown outcome", async () => {
  let answer: Record<string, unknown> = { ok: true, channel: "DJEN", ts: "500.1" };
  const { api, host } = await hostOn({ "chat.postMessage": () => answer });
  const send = () => host.sendDirect({ userId: "UJEN", text: "**Final?**", tag: "tag-1" });
  try {
    assert.deepStrictEqual(await send(), { kind: "sent", chatThreadKey: "slack:DJEN:500.1" });
    assert.deepStrictEqual(api.calls[0]!.args as unknown, {
      channel: "UJEN",
      text: "*Final?*",
      metadata: { event_type: "office_teammate_dm", event_payload: { id: "tag-1" } },
    });
    answer = { ok: false, error: "messages_tab_disabled" };
    assert.deepStrictEqual(await send(), { kind: "refused", code: "messages_tab_disabled" });
    for (answer of [
      { ok: false, error: "internal_error" },
      { ok: true, channel: "C1", ts: "500.1" },
      { ok: true, channel: "DJEN" },
      {},
    ])
      assert.deepStrictEqual(await send(), { kind: "unknown" });
    assert.lengthOf(api.calls, 6);
  } finally {
    await api.close();
  }
  // Nothing answers now: the message may or may not have left.
  assert.deepStrictEqual(await send(), { kind: "unknown" });
});

it("reads a teammate DM's tag only from the bot's own message", async () => {
  let root: Record<string, unknown> = {};
  const { api, host } = await hostOn({
    "auth.test": () => ({ ok: true, user_id: "UBOT", bot_id: "BBOT" }),
    "conversations.replies": () => ({ ok: true, messages: [root] }),
  });
  const metadata = { event_type: "office_teammate_dm", event_payload: { id: "tag-1" } };
  try {
    root = { ts: "500.1", bot_id: "BBOT", metadata };
    assert.strictEqual(await host.directTag("slack:DJEN:500.1"), "tag-1");
    root = { ts: "500.1", bot_id: "BOTHER", user: "UOTHER", metadata };
    assert.isUndefined(await host.directTag("slack:DJEN:500.1"));
    root = { ts: "500.1", bot_id: "BBOT" };
    assert.isUndefined(await host.directTag("slack:DJEN:500.1"));
  } finally {
    await api.close();
  }
});

it("counts a teammate only when listed as staff and a full member of the workspace", async () => {
  const host = {
    isWorkspaceMember: async (userId: string) => userId !== "UGUEST",
  } as unknown as SlackChatHost;
  let teammates: ReadonlyArray<string> | undefined = ["UJEN", "UGUEST"];
  const { teammateDms } = slackPlatform({
    host: () => host,
    access: { allowedUserIds: ["UBO"], allowEveryone: true },
    channelRoutes: [],
    teammates: () => teammates ?? [],
  });
  assert.isTrue(await teammateDms!.isTeammate("UJEN"));
  assert.isFalse(await teammateDms!.isTeammate("UGUEST"));
  assert.isFalse(await teammateDms!.isTeammate("UBO"));
  teammates = undefined;
  assert.isFalse(await teammateDms!.isTeammate("UJEN"));
});
