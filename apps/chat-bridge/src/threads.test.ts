import { assert, it } from "vite-plus/test";

import type { T3Tools } from "./t3Client.ts";
import { T3Threads } from "./threads.ts";

interface Item {
  readonly itemId: string;
  readonly type: string;
  readonly runId: string;
  readonly text: string;
}

/**
 * `t3_thread_read` paged as T3 0.1.13 and later page it: with no position it
 * returns only the newest page, and with `afterPosition` it reads forward.
 */
function pagedT3(all: ReadonlyArray<Item>): T3Tools {
  const rows = all.map((item, position) => ({ position, ...item }));
  return {
    upload: async () => {},
    call: async <T>(tool: string, args: Record<string, unknown>): Promise<T> => {
      assert.strictEqual(tool, "t3_thread_read");
      const thread = { projectId: "p", worktreePath: null, title: "t", itemCount: rows.length };
      if (args.itemId !== undefined) {
        return { thread, items: rows.filter((row) => row.itemId === args.itemId) } as T;
      }
      const limit = Number(args.limit);
      if (typeof args.afterPosition !== "number") {
        return { thread, items: rows.slice(-limit), nextPosition: null, hasMore: false } as T;
      }
      const after = args.afterPosition;
      const items = rows.filter((row) => row.position > after).slice(0, limit);
      const last = items.at(-1)?.position ?? null;
      return {
        thread,
        items,
        nextPosition: last,
        hasMore: last !== null && last < rows.length - 1,
      } as T;
    },
  };
}

const message = (index: number, runId: string): Item => ({
  itemId: `item-${index}`,
  type: "assistant_message",
  runId,
  text: `text ${index}`,
});

it("finds a run's answer that is more than one page before the thread's end", async () => {
  const items = [
    message(0, "run-1"),
    ...Array.from({ length: 150 }, (_, i) => message(i + 1, "run-2")),
  ];
  const threads = new T3Threads(pagedT3(items));

  assert.strictEqual(await threads.finalAnswer("thread", "run-1"), "text 0");
  assert.strictEqual(await threads.finalAnswer("thread", "run-2"), "text 150");
});

it("reads a short thread's activity from its first item", async () => {
  const items = Array.from({ length: 5 }, (_, i) => message(i, "run-1"));
  const threads = new T3Threads(pagedT3(items));

  const read = await threads.activity("thread", undefined);

  assert.deepStrictEqual(
    read.items.map((item) => item.position),
    [0, 1, 2, 3, 4],
  );
  assert.strictEqual(read.lastPosition, 4);
});
