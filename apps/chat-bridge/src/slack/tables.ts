/**
 * Markdown tables as Slack's native table block. Slack renders a markdown
 * table in `markdown_text` with fixed-width columns that cut long cells off;
 * a table block whose columns set `is_wrapped` wraps them instead.
 * https://docs.slack.dev/reference/block-kit/blocks/table-block
 * https://docs.slack.dev/reference/block-kit/blocks/markdown-block
 */
import { type Content, type MdastTable as Table, parseMarkdown, type Root } from "chat";

import { splitMarkdown } from "./text.ts";

export interface SlackBlock {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

/** A Slack message: markdown for the SDK, or blocks with the text Slack shows in notifications and to screen readers. */
export type SlackPost =
  | { readonly markdown: string }
  | { readonly blocks: Array<SlackBlock>; readonly fallback: string };

// Slack's table block limits. Slack counts the cell characters of all tables
// in a message together, and the Slack adapter sends one table per message,
// so each message here holds one table.
const MAX_ROWS = 100;
const MAX_COLUMNS = 20;
const MAX_TABLE_CHARS = 10_000;
/** The cumulative limit for all markdown blocks in one message. */
const MAX_MARKDOWN_CHARS = 12_000;
const MAX_BLOCKS = 50;

type Style = { bold?: true; italic?: true; strike?: true; code?: true };
type Element = Readonly<Record<string, unknown>>;

interface Cell {
  readonly block: Element;
  readonly text: string;
}

interface TableTile {
  readonly block: SlackBlock;
  readonly fallback: string;
}

type Piece = { readonly prose: string } | { readonly tile: TableTile };

const MENTION =
  /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>|<#(C[A-Z0-9]+)(?:\|[^>]*)?>|<!(here|channel|everyone)>/g;

function styled(style: Style): { style?: Style } {
  return Object.keys(style).length === 0 ? {} : { style: { ...style } };
}

/** Text with Slack mentions, which markdown reads as plain text, as mention elements. */
function textElements(value: string, style: Style): Array<Element> {
  const elements: Array<Element> = [];
  let at = 0;
  for (const match of value.matchAll(MENTION)) {
    if (match.index > at)
      elements.push({ type: "text", text: value.slice(at, match.index), ...styled(style) });
    if (match[1]) elements.push({ type: "user", user_id: match[1] });
    else if (match[2]) elements.push({ type: "channel", channel_id: match[2] });
    else elements.push({ type: "broadcast", range: match[3] });
    at = match.index + match[0].length;
  }
  if (at < value.length) elements.push({ type: "text", text: value.slice(at), ...styled(style) });
  return elements;
}

function plainText(node: Content): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if (node.type === "image") return node.alt || node.url;
  if (node.type === "break") return "\n";
  return "children" in node ? (node.children as Array<Content>).map(plainText).join("") : "";
}

/** Agent DMs may link to web pages, but untrusted prose must never become a Slack mention. */
export function agentNoticeBlock(text: string) {
  const elements: Array<Element> = [];
  let at = 0;
  function visit(node: Content | Root): void {
    if (node.type === "link") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined || !/^https?:\/\//i.test(node.url)) return;
      if (!URL.canParse(node.url)) return;
      if (start > at) elements.push({ type: "text", text: text.slice(at, start) });
      elements.push({ type: "link", url: node.url, text: plainText(node) || node.url });
      at = end;
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(parseMarkdown(text));
  if (!elements.length) return { type: "section", text: { type: "plain_text", text } };
  if (at < text.length) elements.push({ type: "text", text: text.slice(at) });
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
}

function inlineElements(
  nodes: ReadonlyArray<Content>,
  style: Style,
  definitions: ReadonlyMap<string, string>,
): Array<Element> {
  return nodes.flatMap((node): Array<Element> => {
    switch (node.type) {
      case "text":
      case "html":
        return textElements(node.value, style);
      case "inlineCode":
        return [{ type: "text", text: node.value, style: { ...style, code: true } }];
      case "break":
        return [{ type: "text", text: "\n", ...styled(style) }];
      case "strong":
        return inlineElements(node.children, { ...style, bold: true }, definitions);
      case "emphasis":
        return inlineElements(node.children, { ...style, italic: true }, definitions);
      case "delete":
        return inlineElements(node.children, { ...style, strike: true }, definitions);
      case "link":
        return [
          { type: "link", url: node.url, text: plainText(node) || node.url, ...styled(style) },
        ];
      case "linkReference": {
        const url = definitions.get(node.identifier);
        const label = plainText(node);
        return url
          ? [{ type: "link", url, text: label || url, ...styled(style) }]
          : textElements(label, style);
      }
      case "image":
        return [{ type: "link", url: node.url, text: node.alt || node.url, ...styled(style) }];
      default:
        return textElements(plainText(node), style);
    }
  });
}

const elementText = (element: Element): string =>
  element.type === "user"
    ? `<@${String(element.user_id)}>`
    : element.type === "channel"
      ? `<#${String(element.channel_id)}>`
      : element.type === "broadcast"
        ? `<!${String(element.range)}>`
        : String(element.text ?? "");

/** A plain cell as `raw_text`; one with formatting, links or mentions as `rich_text`. */
function toCell(
  nodes: ReadonlyArray<Content>,
  header: boolean,
  definitions: ReadonlyMap<string, string>,
): Cell {
  const elements = inlineElements(nodes, header ? { bold: true } : {}, definitions);
  const text = elements.map(elementText).join("");
  if (text.trim() === "") return { block: { type: "raw_text", text: " " }, text: " " };
  const plain = elements.every((element) => element.type === "text" && element.style === undefined);
  if (plain) return { block: { type: "raw_text", text }, text };
  return {
    block: { type: "rich_text", elements: [{ type: "rich_text_section", elements }] },
    text,
  };
}

/** Characters Slack counts against a table: the cell text, and each link's URL too, to stay safe. */
function cellSize(cell: Cell): number {
  const elements =
    (cell.block.elements as Array<{ elements: Array<Element> }> | undefined)?.[0]?.elements ?? [];
  return (
    cell.text.length +
    elements.reduce(
      (total, element) => total + (element.type === "link" ? String(element.url).length : 0),
      0,
    )
  );
}

const rowSize = (row: ReadonlyArray<Cell>) =>
  row.reduce((total, cell) => total + cellSize(cell), 0);

const escapeCell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
function tableMarkdown(rows: ReadonlyArray<ReadonlyArray<Cell>>): string {
  const line = (row: ReadonlyArray<Cell>) =>
    `| ${row.map((cell) => escapeCell(cell.text)).join(" | ")} |`;
  const [header = [], ...body] = rows;
  return [line(header), `|${header.map(() => " --- ").join("|")}|`, ...body.map(line)].join("\n");
}

/** Column groups of at most 20; past the first, each group repeats the first column so its rows stay identifiable. */
function columnGroups(width: number): Array<Array<number>> {
  if (width <= MAX_COLUMNS) return [Array.from({ length: width }, (_, i) => i)];
  const groups: Array<Array<number>> = [];
  for (let start = 1; start < width; start += MAX_COLUMNS - 1) {
    const end = Math.min(width, start + MAX_COLUMNS - 1);
    groups.push([0, ...Array.from({ length: end - start }, (_, i) => start + i)]);
  }
  return groups;
}

/** The table in tiles Slack accepts, or `undefined` when a single row is too big for any. */
function tableTiles(
  table: Table,
  definitions: ReadonlyMap<string, string>,
): Array<TableTile> | undefined {
  const width = Math.max(...table.children.map((row) => row.children.length));
  const rows = table.children.map((row, index) =>
    Array.from({ length: width }, (_, column) =>
      toCell(row.children[column]?.children ?? [], index === 0, definitions),
    ),
  );
  const tiles: Array<TableTile> = [];
  for (const columns of columnGroups(width)) {
    const [header, ...body] = rows.map((row) => columns.map((column) => row[column]!));
    const settings = columns.map((column) => {
      const align = table.align?.[column];
      return align ? { is_wrapped: true, align } : { is_wrapped: true };
    });
    const tile = (tileRows: Array<Array<Cell>>): TableTile => ({
      block: {
        type: "table",
        column_settings: settings,
        rows: tileRows.map((row) => row.map((cell) => cell.block)),
      },
      fallback: tableMarkdown(tileRows),
    });
    let current = [header!];
    let size = rowSize(header!);
    for (const row of body) {
      const extra = rowSize(row);
      if (rowSize(header!) + extra > MAX_TABLE_CHARS) return undefined;
      if (current.length >= MAX_ROWS || size + extra > MAX_TABLE_CHARS) {
        tiles.push(tile(current));
        current = [header!];
        size = rowSize(header!);
      }
      current.push(row);
      size += extra;
    }
    if (size > MAX_TABLE_CHARS) return undefined;
    tiles.push(tile(current));
  }
  return tiles;
}

function definitionsOf(root: Root): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const node of root.children)
    if (node.type === "definition") definitions.set(node.identifier, node.url);
  return definitions;
}

/** Top-level tables become tiles; everything between them stays its source markdown. */
function pieces(markdown: string, root: Root): Array<Piece> {
  const definitions = definitionsOf(root);
  const output: Array<Piece> = [];
  let prose = 0;
  const flushProse = (end: number) => {
    const text = markdown.slice(prose, end).trim();
    if (text !== "") output.push({ prose: text });
  };
  for (const node of root.children) {
    if (node.type !== "table") continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const tiles = tableTiles(node, definitions);
    // A table no tile can hold stays markdown, which Slack still shows, unwrapped.
    if (tiles === undefined) continue;
    flushProse(start);
    output.push(...tiles.map((tile) => ({ tile })));
    prose = end;
  }
  flushProse(markdown.length);
  return output;
}

/**
 * The messages for a reply. Without a table it is `splitMarkdown`'s parts, as
 * before; with one, each message holds at most one table and the prose around it.
 */
export function slackPosts(markdown: string): Array<SlackPost> {
  const root = parseMarkdown(markdown);
  if (!root.children.some((node) => node.type === "table")) {
    return splitMarkdown(markdown).map((part) => ({ markdown: part }));
  }
  const all = pieces(markdown, root);
  const lastTile = all.findLastIndex((piece) => "tile" in piece);
  if (lastTile === -1) return splitMarkdown(markdown).map((part) => ({ markdown: part }));
  const posts: Array<SlackPost> = [];
  let blocks: Array<SlackBlock> = [];
  let fallback: Array<string> = [];
  let markdownSize = 0;
  let hasTable = false;
  const flush = () => {
    if (blocks.length === 0) return;
    posts.push(
      hasTable
        ? { blocks, fallback: fallback.join("\n\n") }
        : { markdown: blocks.map((block) => block.text).join("\n\n") },
    );
    blocks = [];
    fallback = [];
    markdownSize = 0;
    hasTable = false;
  };
  for (const [index, piece] of all.entries()) {
    if ("tile" in piece) {
      if (hasTable || blocks.length >= MAX_BLOCKS) flush();
      blocks.push(piece.tile.block);
      fallback.push(piece.tile.fallback);
      hasTable = true;
      continue;
    }
    // Prose between two tables introduces the next one, so it starts that table's message.
    if (hasTable && index < lastTile) flush();
    for (const part of splitMarkdown(piece.prose, MAX_MARKDOWN_CHARS)) {
      // Joined prose-only messages gain "\n\n" between parts.
      if (markdownSize + part.length + 2 > MAX_MARKDOWN_CHARS || blocks.length >= MAX_BLOCKS)
        flush();
      blocks.push({ type: "markdown", text: part });
      fallback.push(part);
      markdownSize += part.length + 2;
    }
  }
  flush();
  return posts;
}
