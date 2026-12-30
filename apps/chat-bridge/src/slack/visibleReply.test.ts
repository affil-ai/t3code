// @effect-diagnostics nodeBuiltinImport:off -- In-memory bridge test.
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "vite-plus/test";
import type { OutboundMessage } from "../platform.ts";
import { BridgeStore, ensureSchema } from "../store.ts";
import { T3Threads } from "../threads.ts";
import { callTool, type ToolDeps } from "../toolServer.ts";
import { displayedReply, postVisibleReply } from "./visibleReply.ts";

const message = "**Slack reply**\n\nThe [preview](https://example.org) is ready.";
const display = (text = message) =>
  JSON.stringify({
    toolName: "t3-code.send_to_user",
    input: { message: text },
    output: { sentMessage: text, message: "Shown to the user. Don't repeat it." },
  });
const binding = {
  threadId: "thread",
  chatThreadKey: "slack:C1:123.456",
  channelId: "C1",
  projectId: "p",
  chatKey: "bound-token",
  createdByUserId: "U1",
};
const row = (type: string, position: number, text: string) => ({
  itemId: "item-" + position,
  runId: "r",
  type,
  position,
  text,
  status: "completed",
  creationSource: "mcp",
});
function fixture() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  ensureSchema(db);
  const store = new BridgeStore(db);
  store.insertBinding(binding);
  store.setThreadEnvironment("thread", "shared");
  store.setMeta("slack_request:r", JSON.stringify([binding.chatThreadKey, "tag"]));
  const state = { run: "r", posts: [] as OutboundMessage[], change: () => {}, fail: false };
  const items = [
    row("user_message", 0, "Slack message\nSlack delivery reference: tag"),
    row("dynamic_tool", 1, display()),
  ];
  const threads = new T3Threads(
    {
      upload: async () => {},
      call: async <T>(
        tool: string,
        args: Record<string, unknown>,
        opts?: { environmentId?: string | undefined },
      ) => {
        assert.equal(tool, "t3_thread_read");
        assert.equal(opts?.environmentId, "shared");
        assert.equal(args.threadId, "thread");
        if (args.itemId) return { items: items.filter((item) => item.itemId === args.itemId) } as T;
        if (args.view === "activity") state.change();
        const selected = items
          .filter((i) => i.position < Number(args.beforePosition ?? Infinity))
          .slice(-1);
        return {
          thread: { activeRunId: state.run },
          items: selected.map((item) => ({
            ...item,
            text: item.text.slice(0, 120),
            textTruncated: item.text.length > 120,
          })),
          hasMore: false,
        } as T;
      },
    },
    {},
    undefined,
    store,
  );
  const post = async (m: OutboundMessage) => {
    state.posts.push(m);
    if (state.fail) throw new Error("disconnected");
  };
  const deps: ToolDeps = {
    bindingByChatKey: (key) => store.bindingByChatKey(key),
    workspaceRoots: async () => [],
    react: async () => undefined,
    acknowledged: new Set(),
    setStatus: () => false,
    post,
    postVisible: (b, id, out) => postVisibleReply(new BridgeStore(db), threads, b, id, out, post),
  };
  const send = (extra: Record<string, unknown> = {}) =>
    callTool(deps, "chat_post", {
      chatKey: binding.chatKey,
      kind: "answer",
      fromItemId: "latest",
      ...extra,
    });
  return { state, store, items, send };
}
it("reads the confirmed visible reply across pages, preserving Markdown and deduping even across store reopens", async () => {
  const { send, state } = fixture();
  const results = await Promise.all([send(), send({ fromItemId: "item-1" })]);
  assert.isTrue(results.some((r) => !r.isError));
  assert.isUndefined((await send()).isError);
  assert.lengthOf(state.posts, 1);
  assert.include(state.posts[0], {
    text: "The [preview](https://example.org) is ready.",
    postKind: "answer",
    chatThreadKey: binding.chatThreadKey,
  });
});
it("refuses private, stale, ambiguous and changed Slack destinations", async () => {
  for (const edit of [
    ({ state }: ReturnType<typeof fixture>) => {
      state.run = "desktop";
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items[0]!.creationSource = "web";
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items[0]!.text = "earlier Slack delivery reference: stale";
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items.push(row("user_message", 2, "Private follow-up"));
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items.push(row("dynamic_tool", 2, display("private draft")));
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items[1]!.status = "failed";
    },
    ({ items }: ReturnType<typeof fixture>) => {
      items[1]!.text = display(message + binding.chatKey);
    },
    ({ state, store }: ReturnType<typeof fixture>) => {
      state.change = () => store.setMuted(binding.chatThreadKey, true);
    },
    ({ state, store }: ReturnType<typeof fixture>) => {
      state.change = () => store.deleteMeta("slack_request:r");
    },
    ({ state }: ReturnType<typeof fixture>) => {
      state.change = () => {
        state.run = "other";
      };
    },
    ({ store }: ReturnType<typeof fixture>) => {
      store.setMeta("slack_request:r", JSON.stringify(["slack:other", "tag"]));
    },
  ]) {
    const f = fixture();
    edit(f);
    assert.isTrue((await f.send()).isError);
    assert.isEmpty(f.state.posts);
  }
});
it("rejects a different item, text overrides and unconfirmed tool results", async () => {
  const { send, state } = fixture();
  for (const args of [{ fromItemId: "item-5" }, { text: "override" }, { fromItemId: "" }])
    assert.isTrue((await send(args)).isError);
  assert.isEmpty(state.posts);
  for (const raw of [
    "not JSON",
    display().replace("t3-code.", "unrelated."),
    display().replace("preview", "wrong"),
    display(message + "x".repeat(4000)),
  ])
    assert.isUndefined(displayedReply(raw));
});
it("does not repeat a send after loss of its acknowledgement", async () => {
  const { state, send } = fixture();
  state.fail = true;
  assert.isTrue((await send()).isError);
  state.fail = false;
  assert.isTrue((await send()).isError);
  assert.lengthOf(state.posts, 1);
});

it("accepts verified native confirmations from Claude and Neon and rejects errors", () => {
  const { output, input } = JSON.parse(display());
  for (const call of [
    { toolName: "mcp__t3-code__send_to_user", input, output: { structuredContent: output } },
    { toolName: "t3-code.send_to_user", input, output: JSON.stringify(output) },
  ]) {
    assert.equal(displayedReply(JSON.stringify(call)), message.split("\n\n")[1]);
    assert.isUndefined(
      displayedReply(JSON.stringify({ ...call, input: { message: message + "different" } })),
    );
  }
  assert.isUndefined(
    displayedReply(
      JSON.stringify({
        toolName: "send_to_user",
        input,
        output: { isError: true, structuredContent: output },
      }),
    ),
  );
});
