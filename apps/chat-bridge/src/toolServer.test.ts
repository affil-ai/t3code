// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import type { OutboundMessage, Reaction } from "./platform.ts";
import { startSlackThread } from "./slack/start.ts";
import { callerAllowed, callTool, slackStartRefusal, type ToolDeps } from "./toolServer.ts";

function harness() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "chat-bridge-"));
  const workspace = NodePath.join(root, "workspace");
  NodeFS.mkdirSync(workspace);
  NodeFS.writeFileSync(NodePath.join(workspace, "report.txt"), "hello");
  NodeFS.writeFileSync(NodePath.join(root, "secret.txt"), "nope");
  const posts: Array<OutboundMessage> = [];
  const reactions: Array<Reaction> = [];
  const deps: ToolDeps = {
    bindingByChatKey: (chatKey) =>
      chatKey === "key-1"
        ? {
            chatThreadKey: "slack:C1:100.1",
            channelId: "C1",
            projectId: "p",
            threadId: "t",
            chatKey,
            createdByUserId: "U1",
          }
        : undefined,
    workspaceRoots: async () => [workspace],
    post: async (message) => void posts.push(message),
    react: async (reaction) => {
      reactions.push(reaction);
      return reaction.chatThreadKey.startsWith("linear:")
        ? "Reactions don't show here."
        : undefined;
    },
    acknowledged: new Set(),
    setStatus: (_chatThreadKey, status) => status !== "idle thread",
  };
  return { deps, posts, reactions, root };
}

const textOf = (result: Awaited<ReturnType<typeof callTool>>) =>
  result.content.map((part) => ("text" in part ? part.text : "")).join("");

it("posts text and workspace files to the chat key's thread", async () => {
  const { deps, posts } = harness();
  const result = await callTool(deps, "chat_post", {
    chatKey: "key-1",
    kind: "done",
    text: "here you go",
    files: [{ path: "report.txt" }],
  });
  assert.isUndefined(result.isError);
  assert.strictEqual(posts[0]?.chatThreadKey, "slack:C1:100.1");
  assert.strictEqual(posts[0]?.text, "here you go");
  assert.deepStrictEqual(
    posts[0]?.files?.map((file) => [file.filename, file.data.toString()]),
    [["report.txt", "hello"]],
  );
});

it("refuses an unknown chat key and files outside the workspace", async () => {
  const { deps, posts, root } = harness();
  const unknown = await callTool(deps, "chat_post", { chatKey: "nope", text: "hi" });
  assert.isTrue(unknown.isError);
  for (const filePath of ["../secret.txt", NodePath.join(root, "secret.txt"), "missing.txt"]) {
    const result = await callTool(deps, "chat_post", {
      chatKey: "key-1",
      kind: "done",
      files: [{ path: filePath }],
    });
    assert.isTrue(result.isError, filePath);
  }
  assert.include(
    textOf(
      await callTool(deps, "chat_post", {
        chatKey: "key-1",
        kind: "done",
        files: [{ path: "../secret.txt" }],
      }),
    ),
    "outside the workspace",
  );
  assert.deepStrictEqual(posts, []);
});

it("requires a post's kind: question, blocked, done or answer", async () => {
  const { deps, posts } = harness();
  for (const kind of [undefined, "update", "progress", 3]) {
    const result = await callTool(deps, "chat_post", { chatKey: "key-1", kind, text: "hi" });
    assert.isTrue(result.isError, String(kind));
    assert.include(textOf(result), "question, blocked, done, answer");
  }
  assert.deepStrictEqual(posts, []);
  for (const kind of ["question", "blocked", "done", "answer"])
    assert.isUndefined(
      (await callTool(deps, "chat_post", { chatKey: "key-1", kind, text: kind })).isError,
    );
  // Every kind posts as before, so Linear and Office treat it as they always have.
  assert.deepStrictEqual(
    posts.map((post) => [post.text, post.kind]),
    [
      ["question", "update"],
      ["blocked", "update"],
      ["done", "update"],
      ["answer", "update"],
    ],
  );
  // The core still learns the agent's kind, to tell when a post answered the person.
  assert.deepStrictEqual(
    posts.map((post) => post.postKind),
    ["question", "blocked", "done", "answer"],
  );
});

it("reacts with a bare emoji name and checks the message id", async () => {
  const { deps, reactions } = harness();
  const result = await callTool(deps, "chat_react", {
    chatKey: "key-1",
    messageId: "100.2",
    emoji: ":white_check_mark:",
  });
  assert.isUndefined(result.isError);
  assert.deepStrictEqual(reactions, [
    { chatThreadKey: "slack:C1:100.1", messageId: "100.2", emoji: "white_check_mark" },
  ]);
  const bad = await callTool(deps, "chat_react", {
    chatKey: "key-1",
    messageId: "../abc",
    emoji: "eyes",
  });
  assert.isTrue(bad.isError);
});

it("accepts one eyes reaction per request, until a done or answer post", async () => {
  const { deps, reactions } = harness();
  const react = (messageId: string, emoji = "eyes") =>
    callTool(deps, "chat_react", { chatKey: "key-1", messageId, emoji });
  assert.strictEqual(textOf(await react("100.2")), "Reacted with :eyes:.");
  const second = await react("100.3", ":eyes:");
  assert.isUndefined(second.isError);
  assert.include(textOf(second), "Not reacted");
  // Other emoji are deliberate and not limited.
  await react("100.3", "thumbsup");
  // A question keeps the request open; done ends it.
  await callTool(deps, "chat_post", { chatKey: "key-1", kind: "question", text: "which one?" });
  assert.include(textOf(await react("100.4")), "Not reacted");
  await callTool(deps, "chat_post", { chatKey: "key-1", kind: "done", text: "finished" });
  assert.strictEqual(textOf(await react("100.5")), "Reacted with :eyes:.");
  assert.deepStrictEqual(
    reactions.map((reaction) => [reaction.messageId, reaction.emoji]),
    [
      ["100.2", "eyes"],
      ["100.3", "thumbsup"],
      ["100.5", "eyes"],
    ],
  );
});

it("passes on what the platform says instead of reacting, such as on Linear", async () => {
  const { deps } = harness();
  const linear = {
    ...deps,
    bindingByChatKey: (chatKey: string) => {
      const binding = deps.bindingByChatKey(chatKey);
      return binding && { ...binding, chatThreadKey: "linear:issue-1" };
    },
  };
  const result = await callTool(linear, "chat_react", {
    chatKey: "key-1",
    messageId: "c-1",
    emoji: "eyes",
  });
  assert.isUndefined(result.isError);
  assert.strictEqual(textOf(result), "Reactions don't show here.");
});

it("connects a thread to Linear only with a valid thread id and one issue", async () => {
  const { deps } = harness();
  const requests: Array<unknown> = [];
  const linear = {
    ...deps,
    startLinear: async (request: unknown) => {
      requests.push(request);
      return "ENG-9 now shows the work.";
    },
  };
  // No chat key: an orchestrator isn't a chat's thread.
  const started = await callTool(linear, "linear_start", {
    threadId: "mcp:launch:abc",
    newIssue: { team: "ENG", title: "Fix it" },
  });
  // Earlier callers name it childThreadId.
  await callTool(linear, "linear_start", { childThreadId: "mcp:launch:def", issue: "ENG-1" });
  assert.isUndefined(started.isError);
  assert.strictEqual(textOf(started), "ENG-9 now shows the work.");
  assert.deepStrictEqual(requests, [
    {
      threadId: "mcp:launch:abc",
      issue: undefined,
      newIssue: { team: "ENG", title: "Fix it", description: undefined },
      replace: false,
    },
    { threadId: "mcp:launch:def", issue: "ENG-1", newIssue: undefined, replace: false },
  ]);
  for (const bad of [
    { childThreadId: "mcp:launch:abc" },
    { childThreadId: "mcp:launch:abc", issue: "ENG-1", newIssue: { team: "ENG", title: "x" } },
    { childThreadId: "mcp:launch:abc", issue: "not an issue" },
    { childThreadId: "../x y", issue: "ENG-1" },
    { childThreadId: "mcp:launch:abc", newIssue: { team: "ENG", title: "" } },
  ]) {
    assert.isTrue((await callTool(linear, "linear_start", bad)).isError, JSON.stringify(bad));
  }
  assert.lengthOf(requests, 2);
  // Without Linear the tool refuses.
  const off = await callTool(deps, "linear_start", { childThreadId: "t", issue: "ENG-1" });
  assert.isTrue(off.isError);
});

it("starts a Slack thread in a channel or a DM only with valid ids and an opening message", async () => {
  const { deps } = harness();
  const requests: Array<unknown> = [];
  const slack = {
    ...deps,
    startSlack: async (request: unknown) => {
      requests.push(request);
      return "Started a Slack thread.";
    },
  };
  for (const channel of ["C0CHANNEL01", "U0123ABCD", "D0123ABCD"]) {
    const started = await callTool(slack, "slack_start", {
      threadId: "mcp:launch:abc",
      channel,
      text: " Picking this up here. ",
    });
    assert.isUndefined(started.isError, channel);
  }
  assert.deepStrictEqual(requests[1], {
    threadId: "mcp:launch:abc",
    channel: "U0123ABCD",
    text: "Picking this up here.",
  });
  const reply = await callTool(slack, "slack_start", {
    threadId: "mcp:launch:abc",
    channel: "C0CHANNEL01",
    text: "On it.",
    replyTo: "1794278854.319499",
  });
  assert.isUndefined(reply.isError);
  assert.deepStrictEqual(requests[3], {
    threadId: "mcp:launch:abc",
    channel: "C0CHANNEL01",
    text: "On it.",
    replyTo: "1794278854.319499",
  });
  for (const bad of [
    {
      threadId: "mcp:launch:abc",
      channel: "C0CHANNEL01",
      text: "hi",
      replyTo: "p1794278854319499",
    },
    { threadId: "mcp:launch:abc", channel: "D0123ABCD", text: "hi", replyTo: "1794278854.319499" },
    { threadId: "mcp:launch:abc", channel: "#general", text: "hi" },
    { threadId: "mcp:launch:abc", channel: "C0CHANNEL01", text: "  " },
    { threadId: "mcp:launch:abc", channel: "C0CHANNEL01", text: "x".repeat(4_001) },
    { threadId: "../x y", channel: "C0CHANNEL01", text: "hi" },
  ]) {
    assert.isTrue((await callTool(slack, "slack_start", bad)).isError, JSON.stringify(bad));
  }
  assert.lengthOf(requests, 4);
  // `replace` moves an existing Slack thread; `environmentId` names the thread's machine.
  const moved = {
    threadId: "mcp:launch:abc",
    channel: "C0CHANNEL01",
    text: "Picking this up.",
    replyTo: "1794278854.319499",
    replace: true,
    environmentId: "010e34e6-fa07-42a6-b4dc-7ed6c9baabff",
  };
  assert.isUndefined((await callTool(slack, "slack_start", moved)).isError);
  assert.deepStrictEqual(requests[4], moved);
  // A thread in a person's DM with the bot is named by their member id.
  const dm = {
    threadId: "mcp:launch:abc",
    channel: "U0123ABCD",
    text: "Picking this up here.",
    replyTo: "1794278854.319499",
    replace: true,
  };
  assert.isUndefined((await callTool(slack, "slack_start", dm)).isError);
  assert.deepStrictEqual(requests.at(-1), dm);
  requests.pop();
  for (const bad of [
    { ...moved, replace: "yes" },
    { threadId: "mcp:launch:abc", channel: "C0CHANNEL01", text: "hi", replace: true },
    { ...moved, environmentId: "not an id" },
  ]) {
    assert.isTrue((await callTool(slack, "slack_start", bad)).isError, JSON.stringify(bad));
  }
  assert.lengthOf(requests, 5);
  assert.isTrue((await callTool(deps, "slack_start", requests[0] as never)).isError);
});

it("lets slack_start post only to the bridge's channels and to people allowed to use the bot", () => {
  const access = {
    channelProjects: [{ channelId: "C0CHANNEL01" }],
    allowedUserIds: ["U0123ABCD"],
    allowEveryone: false,
  };
  assert.isUndefined(slackStartRefusal(access, "C0CHANNEL01"));
  assert.isUndefined(slackStartRefusal(access, "U0123ABCD"));
  assert.match(
    slackStartRefusal(access, "C0OTHER0001") ?? "",
    /isn't one of the bridge's channels/,
  );
  assert.match(slackStartRefusal(access, "U0STRANGER1") ?? "", /isn't allowed/);
  assert.match(slackStartRefusal(access, "D0123ABCD") ?? "", /isn't one of the bridge's channels/);
  assert.isUndefined(slackStartRefusal({ ...access, allowEveryone: true }, "U0STRANGER1"));
});

it("lets slack_start post to a channel the bot is a member of, when the bridge serves those", async () => {
  const access = {
    channelProjects: [{ channelId: "C0CHANNEL01" }],
    allowedUserIds: [],
    allowEveryone: false,
  };
  assert.isUndefined(slackStartRefusal(access, "C0MEMBER001", true));
  assert.match(slackStartRefusal(access, "C0OTHER0001", false) ?? "", /bot isn't a member of it/);
  const asked: Array<string> = [];
  const start = (channel: string) =>
    startSlackThread(
      {
        access,
        isMemberChannel: async (id) => {
          asked.push(id);
          return id === "C0MEMBER001";
        },
        platform: undefined,
        core: {
          attachRefusal: async () => undefined,
          attach: async () => {},
          replyRefusal: async () => undefined,
        },
      },
      { threadId: "mcp:launch:abc", channel, text: "hi" },
    ).then(
      () => "started",
      (error: Error) => error.message,
    );
  // Past the channel check, this test's bridge has no Slack to post with.
  assert.strictEqual(await start("C0MEMBER001"), "Slack isn't connected.");
  assert.match(await start("C0OTHER0001"), /isn't a channel the bridge serves/);
  assert.strictEqual(await start("C0CHANNEL01"), "Slack isn't connected.");
  // Listed channels and people need no membership lookup.
  assert.deepStrictEqual(asked, ["C0MEMBER001", "C0OTHER0001"]);
});

it("tells slack_start where a thread on a linked machine runs, and says how when it isn't told", async () => {
  const access = {
    channelProjects: [{ channelId: "C0CHANNEL01" }],
    allowedUserIds: [],
    allowEveryone: false,
  };
  const located: Array<string> = [];
  const kept: Array<boolean> = [];
  const refusals: Array<boolean> = [];
  const start = (
    request: { environmentId?: string; replace?: boolean; replyTo?: string },
    known: boolean,
    locate = true,
  ) =>
    startSlackThread(
      {
        access,
        platform: { startConversation: async () => "slack:C0CHANNEL01:100.1" } as never,
        core: {
          attachRefusal: async (input) => {
            if (!known && located.length === 0)
              throw new Error('t3_thread_read: {"code":"thread_not_found"}');
            refusals.push(input.replace);
            return undefined;
          },
          attach: async () => {},
          replyRefusal: async () => undefined,
        },
        ...(locate
          ? {
              locate: async (threadId: string, environmentId: string) => {
                if (environmentId !== "env-sprite")
                  throw new Error("not one of the bridge's machines");
                located.push(`${threadId} ${environmentId}`);
                return (keep: boolean) => void kept.push(keep);
              },
            }
          : {}),
      },
      { threadId: "mcp:launch:abc", channel: "C0CHANNEL01", text: "hi", ...request },
    ).then(
      (result) => result,
      (error: Error) => error.message,
    );
  assert.match(await start({}, false), /pass environmentId/);
  assert.match(
    await start({ environmentId: "env-other" }, false),
    /not one of the bridge's machines/,
  );
  assert.match(await start({ environmentId: "env-sprite" }, false, false), /no linked machines/);
  assert.match(await start({ environmentId: "env-sprite" }, false), /Started a Slack thread/);
  assert.deepStrictEqual(located, ["mcp:launch:abc env-sprite"]);
  assert.deepStrictEqual(kept, [true], "the machine is remembered once the thread is bound");
  // `replace` reaches both checks: before the post and after it.
  refusals.length = 0;
  await start({ replace: true, replyTo: "100.1" }, true);
  assert.deepStrictEqual(refusals, [true, true]);
  // In a person's DM the thread is found by its ts among the bound ones, so a thread that
  // already goes elsewhere is refused before anything is posted.
  const keys: Array<string | undefined> = [];
  let posts = 0;
  const inDm = (bound: boolean, refuse: boolean) =>
    startSlackThread(
      {
        access: { ...access, allowedUserIds: ["U0123ABCD"] },
        platform: {
          startConversation: async () => {
            posts += 1;
            return "slack:D0DM000001:100.1";
          },
        } as never,
        core: {
          slackDmThread: (ts) => (bound && ts === "100.1" ? "slack:D0DM000001:100.1" : undefined),
          attachRefusal: async (input) => {
            keys.push(input.chatThreadKey);
            return refuse ? "slack:D0DM000001:100.1 already goes to thread other." : undefined;
          },
          attach: async () => {},
          replyRefusal: async () => undefined,
        },
      },
      { threadId: "mcp:launch:abc", channel: "U0123ABCD", text: "hi", replyTo: "100.1" },
    ).then(
      () => "started",
      (error: Error) => error.message,
    );
  assert.match(await inDm(true, true), /already goes to thread other/);
  assert.strictEqual(posts, 0, "a conflict posts nothing");
  assert.strictEqual(await inDm(true, false), "started");
  assert.strictEqual(await inDm(false, false), "started");
  assert.deepStrictEqual(keys, [
    "slack:D0DM000001:100.1",
    "slack:D0DM000001:100.1",
    "slack:D0DM000001:100.1",
    undefined,
    "slack:D0DM000001:100.1",
  ]);
});

it("sets a status only while the thread has a run in flight", async () => {
  const { deps } = harness();
  const set = await callTool(deps, "chat_status", { chatKey: "key-1", status: "is testing…" });
  assert.isUndefined(set.isError);
  const idle = await callTool(deps, "chat_status", { chatKey: "key-1", status: "idle thread" });
  assert.isTrue(idle.isError);
});

it("lets in callers on this machine, and others only with the token", () => {
  assert.strictEqual(callerAllowed("127.0.0.1", undefined, undefined), true);
  assert.strictEqual(callerAllowed("::1", undefined, "secret"), true);
  assert.strictEqual(callerAllowed("fdaa::3", undefined, "secret"), false);
  assert.strictEqual(callerAllowed("fdaa::3", "Bearer wrong!", "secret"), false);
  assert.strictEqual(callerAllowed("fdaa::3", "Bearer secret", "secret"), true);
  assert.strictEqual(callerAllowed("fdaa::3", "Bearer ", ""), false);
  assert.strictEqual(callerAllowed("fdaa::3", "Bearer secret", undefined), false);
});

it("sends a chat's request to the orchestrator once", async () => {
  const { deps } = harness();
  const asked: Array<{ threadId: string; text: string; environmentId?: string }> = [];
  const withOrchestrator: ToolDeps = {
    ...deps,
    askOrchestrator: async ({ threadId, environmentId, text }) => {
      asked.push({ threadId, text, ...(environmentId === undefined ? {} : { environmentId }) });
      return "Sent to the orchestrator.";
    },
  };
  const sent = await callTool(withOrchestrator, "orchestrator_ask", {
    chatKey: "key-1",
    text: " Merge PR 12? ",
  });
  assert.isUndefined(sent.isError);
  assert.deepStrictEqual(asked, [{ threadId: "t", text: "Merge PR 12?" }]);
  const unknownKey = await callTool(withOrchestrator, "orchestrator_ask", {
    chatKey: "nope",
    text: "x",
  });
  assert.isTrue(unknownKey.isError);
  const empty = await callTool(withOrchestrator, "orchestrator_ask", {
    chatKey: "key-1",
    text: " ",
  });
  assert.isTrue(empty.isError);
  const noOrchestrator = await callTool(deps, "orchestrator_ask", { chatKey: "key-1", text: "x" });
  assert.isTrue(noOrchestrator.isError);
  assert.lengthOf(asked, 1);
  // A thread no chat started names itself and its machine.
  const own = await callTool(withOrchestrator, "orchestrator_ask", {
    threadId: "mcp:abc",
    environmentId: "env-1",
    text: "Deploy?",
  });
  assert.isUndefined(own.isError);
  assert.deepStrictEqual(asked[1], {
    threadId: "mcp:abc",
    text: "Deploy?",
    environmentId: "env-1",
  });
  const neither = await callTool(withOrchestrator, "orchestrator_ask", { text: "x" });
  assert.isTrue(neither.isError);
  assert.lengthOf(asked, 2);
});

const parent = "https://affilai.slack.com/archives/C123/p1700000000000001";
const reply =
  "https://affilai.slack.com/archives/C123/p1700000000000002?thread_ts=1700000000.000001&cid=C123";
const key = "slack:C123:1700000000.000001";
function lookupHarness() {
  const { deps, posts } = harness();
  const binding = {
    ...deps.bindingByChatKey("key-1")!,
    channelId: "C123",
    chatThreadKey: key,
    threadId: "mcp:launch:a%3Ab",
  };
  const reads: Array<string | undefined> = [];
  const lookup: NonNullable<ToolDeps["slackLookup"]> = {
    host: {
      isMemberChannel: async (channel) => channel === "C123",
      messageRoot: async () => "1700000000.000001",
    },
    store: {
      binding: (address) => (address === key ? binding : undefined),
      threadEnvironment: () => "web",
      recipients: () => [key],
    },
    t3: {
      async call<T>(
        tool: string,
        args: Record<string, unknown>,
        options?: { environmentId?: string | undefined },
      ) {
        assert.equal(tool, "t3_thread_read");
        reads.push(options?.environmentId);
        return { thread: { threadId: args.threadId, archived: false } } as T;
      },
    },
    localEnvironmentId: "fly",
  };
  const tools = {
    ...deps,
    slackLookup: lookup,
    bindingByChatKey: (chat: string) => (chat === "key-1" ? binding : undefined),
  };
  return { tools, lookup, reads, posts, binding };
}

it("resolves parents and replies to the same exact T3 thread without sharing chat keys", async () => {
  const { tools, lookup, reads, posts, binding } = lookupHarness();
  for (const permalink of [parent, reply, reply.split("?")[0]]) {
    const result = await callTool(tools, "slack_resolve_thread", { permalink });
    assert.isUndefined(result.isError);
    assert.deepEqual(JSON.parse(textOf(result)), {
      channelId: "C123",
      threadTs: "1700000000.000001",
      threadId: binding.threadId,
      environmentId: "web",
      link: "t3-thread://v2/web/mcp:launch:a%3Ab",
    });
  }
  const local = {
    ...tools,
    slackLookup: { ...lookup, store: { ...lookup.store, threadEnvironment: () => undefined } },
  };
  assert.isUndefined(
    (
      await callTool(local, "slack_resolve_thread", {
        permalink: parent,
        expectedThread: "t3-thread://v2/fly/mcp:launch:a%3Ab",
      })
    ).isError,
  );
  assert.deepEqual(reads, ["web", "web", "web", undefined]);
  assert.lengthOf(posts, 0);
});

it("rejects mismatched recipients, ambiguous links, external channels and invalid Slack roots", async () => {
  const { tools, reads, posts } = lookupHarness();
  for (const permalink of [
    reply.replace("affilai.", "another."),
    reply.replace("C123", "D123"),
    reply + "&thread_ts=1700000000.000001",
    reply.replace("cid=C123", "cid=C456"),
    reply.replace("000001", "000099"),
    reply + "&message_ts=123",
    parent.replace("C123", "C456"),
    "Yahoo Finance",
  ]) {
    assert.isTrue((await callTool(tools, "slack_resolve_thread", { permalink })).isError);
  }
  for (const expectedThread of [
    "t3-thread://v2/shared/mcp:launch:a%3Ab",
    "t3-thread://v2/web/another",
    null,
    "",
  ]) {
    assert.isTrue(
      (await callTool(tools, "slack_resolve_thread", { permalink: reply, expectedThread })).isError,
    );
  }
  assert.lengthOf(reads, 0);
  assert.lengthOf(posts, 0);
});

it("stops on an unbound, muted, stale, unreachable, archived or concurrently moved route", async () => {
  const { tools, lookup, binding } = lookupHarness();
  let remote = "web";
  const failures = [
    { ...lookup, host: { ...lookup.host, messageRoot: async () => undefined } },
    { ...lookup, store: { ...lookup.store, binding: () => undefined } },
    { ...lookup, store: { ...lookup.store, binding: () => ({ ...binding, muted: true }) } },
    {
      ...lookup,
      t3: {
        call: async () => {
          throw Error("unreachable");
        },
      },
    },
    {
      ...lookup,
      t3: {
        call: async <T>() => ({ thread: { threadId: binding.threadId, archived: true } }) as T,
      },
    },
    {
      ...lookup,
      t3: { call: async <T>() => ({ thread: { threadId: "elsewhere", archived: false } }) as T },
    },
    {
      ...lookup,
      store: { ...lookup.store, threadEnvironment: () => remote },
      t3: {
        call: async <T>() => {
          remote = "shared";
          return { thread: { threadId: binding.threadId, archived: false } } as T;
        },
      },
    },
  ];
  for (const slackLookup of failures) {
    const result = await callTool({ ...tools, slackLookup }, "slack_resolve_thread", {
      permalink: parent,
    });
    assert.isTrue(result.isError);
    assert.notInclude(textOf(result), binding.chatKey);
  }
});

it("checks the actual Slack destination before a handoff post and refuses cross-posts", async () => {
  const { tools, lookup, binding, posts } = lookupHarness();
  const args = { chatKey: binding.chatKey, kind: "answer", text: "result", slackPermalink: reply };
  for (const targets of [
    [],
    ["slack:C123:1700000000.000003"],
    [key, "slack:C999:1700000000.000003"],
  ]) {
    const slackLookup = { ...lookup, store: { ...lookup.store, recipients: () => targets } };
    assert.isTrue((await callTool({ ...tools, slackLookup }, "chat_post", args)).isError);
  }
  const wrong = { ...tools, bindingByChatKey: () => ({ ...binding, threadId: "different" }) };
  assert.isTrue((await callTool(wrong, "chat_post", args)).isError);
  assert.lengthOf(posts, 0);
  assert.isUndefined((await callTool(tools, "chat_post", args)).isError);
  assert.lengthOf(posts, 1);
});
