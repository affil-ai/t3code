import { assert, it } from "vite-plus/test";

import { slackPosts, type SlackBlock, type SlackPost } from "./tables.ts";
import { splitMarkdown } from "./text.ts";

type Cell = Record<string, unknown>;
type TableBlock = {
  type: "table";
  rows: Array<Array<Cell>>;
  column_settings: Array<Record<string, unknown>>;
};

const blocksOf = (post: SlackPost): Array<SlackBlock> => ("blocks" in post ? post.blocks : []);
const tablesOf = (posts: Array<SlackPost>) =>
  posts.flatMap(blocksOf).filter((block): block is TableBlock => block.type === "table");

/** The text a reader sees in a cell, whatever its type. */
function cellText(cell: Cell): string {
  if (cell.type === "raw_text") return String(cell.text);
  const walk = (value: unknown): string => {
    if (typeof value !== "object" || value === null) return "";
    const node = value as Record<string, unknown>;
    if (node.type === "user") return `<@${String(node.user_id)}>`;
    if (typeof node.text === "string") return node.text;
    return Array.isArray(node.elements) ? node.elements.map(walk).join("") : "";
  };
  return walk(cell);
}
const textRows = (table: TableBlock) => table.rows.map((row) => row.map(cellText));
const cellsSize = (table: TableBlock) =>
  table.rows.flat().reduce((total, cell) => total + cellText(cell).length, 0);

function gfmTable(headers: Array<string>, rows: Array<Array<string>>): string {
  const line = (cells: Array<string>) => `| ${cells.join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

it("leaves a message without a table to the markdown path, split as before", () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} | not a table`).join("\n");
  for (const text of ["plain *words*", long, "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```"]) {
    assert.deepStrictEqual(
      slackPosts(text),
      splitMarkdown(text).map((markdown) => ({ markdown })),
    );
  }
});

it("posts a table as a native table that wraps every column, keeping the prose around it", () => {
  const before = "Here are the **results**, see [the run](https://example.com/run):";
  const after = "- next: ship it\n- then: watch";
  const table = [
    "| Name | Status | Notes |",
    "| :--- | :----: | ----: |",
    "| `build` | **pass** | took [12 s](https://example.com/b) |",
    "| lint | ~~fail~~ | <@U123ABC> owns *this* |",
    "| test | | a \\| pipe |",
  ].join("\n");
  const posts = slackPosts(`${before}\n\n${table}\n\n${after}`);

  assert.lengthOf(posts, 1);
  const [post] = posts;
  assert.deepStrictEqual(
    blocksOf(post!).map((block) => block.type),
    ["markdown", "table", "markdown"],
  );
  const [first, tableBlock, last] = blocksOf(post!) as [SlackBlock, TableBlock, SlackBlock];
  assert.strictEqual(first.text, before);
  assert.strictEqual(last.text, after);
  assert.deepStrictEqual(tableBlock.column_settings, [
    { is_wrapped: true, align: "left" },
    { is_wrapped: true, align: "center" },
    { is_wrapped: true, align: "right" },
  ]);
  assert.deepStrictEqual(textRows(tableBlock), [
    ["Name", "Status", "Notes"],
    ["build", "pass", "took 12 s"],
    ["lint", "fail", "<@U123ABC> owns this"],
    ["test", " ", "a | pipe"],
  ]);
  // Header cells are bold, so the header reads as one and Slack's reader knows it.
  assert.include(JSON.stringify(tableBlock.rows[0]![0]), '"bold":true');
  const notes = JSON.stringify(tableBlock.rows[1]![2]);
  assert.include(notes, '{"type":"link","url":"https://example.com/b","text":"12 s"}');
  assert.include(JSON.stringify(tableBlock.rows[1]![0]), '"code":true');
  assert.include(JSON.stringify(tableBlock.rows[2]![1]), '"strike":true');
  assert.include(JSON.stringify(tableBlock.rows[2]![2]), '{"type":"user","user_id":"U123ABC"}');
  assert.include(JSON.stringify(tableBlock.rows[2]![2]), '"italic":true');
  // A plain cell stays plain text.
  assert.deepStrictEqual(tableBlock.rows[2]![0], { type: "raw_text", text: "lint" });

  // The notification and screen-reader text carries the prose and every cell.
  assert.ok("fallback" in post!);
  const fallback = "fallback" in post! ? post.fallback : "";
  assert.include(fallback, before);
  assert.include(fallback, after);
  for (const cell of ["Name", "build", "took 12 s", "a | pipe", "<@U123ABC>"])
    assert.include(fallback, cell.replace("|", "\\|"));
});

it("puts one table in each message, in order, with the prose where it was", () => {
  const posts = slackPosts(
    ["Intro", gfmTable(["a"], [["1"]]), "Between", gfmTable(["b"], [["2"]]), "End"].join("\n\n"),
  );
  assert.deepStrictEqual(
    posts.map((post) => blocksOf(post).map((block) => block.type)),
    [
      ["markdown", "table"],
      ["markdown", "table", "markdown"],
    ],
  );
  assert.deepStrictEqual(
    tablesOf(posts).map((table) => textRows(table)),
    [
      [["a"], ["1"]],
      [["b"], ["2"]],
    ],
  );
  assert.deepStrictEqual(
    posts.flatMap(blocksOf).flatMap((block) => (block.type === "markdown" ? [block.text] : [])),
    ["Intro", "Between", "End"],
  );
});

it("splits a long table into messages of at most 100 rows, repeating the header", () => {
  const rows = Array.from({ length: 250 }, (_, i) => [`r${i}`, `v${i}`]);
  const tables = tablesOf(slackPosts(gfmTable(["id", "value"], rows)));
  assert.deepStrictEqual(
    tables.map((table) => table.rows.length),
    [100, 100, 53],
  );
  for (const table of tables) assert.deepStrictEqual(textRows(table)[0], ["id", "value"]);
  assert.deepStrictEqual(
    tables.flatMap((table) => textRows(table).slice(1)),
    rows,
  );
});

it("splits a wide table into column groups of at most 20, each keeping the first column", () => {
  const headers = Array.from({ length: 45 }, (_, i) => `h${i}`);
  const rows = [headers.map((_, i) => `a${i}`), headers.map((_, i) => `b${i}`)];
  const tables = tablesOf(slackPosts(gfmTable(headers, rows)));
  for (const table of tables) {
    assert.isAtMost(table.rows[0]!.length, 20);
    assert.lengthOf(table.column_settings, table.rows[0]!.length);
    assert.strictEqual(cellText(table.rows[0]![0]!), "h0");
  }
  const seen = tables.flatMap((table) => textRows(table)[0]!.slice(1));
  assert.deepStrictEqual(["h0", ...seen], headers);
  assert.deepStrictEqual(textRows(tables.at(-1)!)[2], [
    "b0",
    ...rows[1]!.slice(1 + 19 * (tables.length - 1)),
  ]);
});

it("keeps each message's table cells within 10,000 characters", () => {
  const rows = Array.from({ length: 60 }, (_, i) => [`r${i}`, "x".repeat(400)]);
  const tables = tablesOf(slackPosts(gfmTable(["id", "body"], rows)));
  assert.isAbove(tables.length, 1);
  for (const table of tables) assert.isAtMost(cellsSize(table), 10_000);
  assert.deepStrictEqual(
    tables.flatMap((table) => textRows(table).slice(1)),
    rows,
  );
});

it("pads short rows so every row has a cell per column", () => {
  const [table] = tablesOf(slackPosts("| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 |"));
  assert.deepStrictEqual(textRows(table!), [
    ["a", "b", "c"],
    ["1", " ", " "],
    ["1", "2", "3"],
  ]);
});

it("sends a table Slack can't hold as its markdown, losing nothing", () => {
  const huge = gfmTable(["id", "body"], [["1", "y".repeat(10_500)]]);
  const text = `Before\n\n${huge}\n\nAfter`;
  const posts = slackPosts(text);
  assert.isEmpty(tablesOf(posts));
  const sent = posts
    .flatMap((post) =>
      "markdown" in post
        ? [post.markdown]
        : blocksOf(post).flatMap((block) => (block.type === "markdown" ? [block.text] : [])),
    )
    .join("\n");
  assert.strictEqual(sent.replaceAll("\n", ""), text.replaceAll("\n", ""));
});

it("keeps every markdown block of a message within Slack's 12,000 characters", () => {
  const prose = Array.from({ length: 900 }, (_, i) => `sentence number ${i} of the intro.`).join(
    "\n",
  );
  const posts = slackPosts(`${prose}\n\n${gfmTable(["a"], [["1"]])}`);
  for (const post of posts) {
    const size =
      "markdown" in post
        ? post.markdown.length
        : blocksOf(post).reduce((total, block) => total + (block.text?.length ?? 0), 0);
    assert.isAtMost(size, 12_000);
  }
  assert.lengthOf(tablesOf(posts), 1);
});
