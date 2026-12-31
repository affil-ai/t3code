/**
 * Readable text from a raw Slack message. Apps often put the real body in
 * Block Kit or legacy attachments and leave only a summary in `text`, and a
 * link's label can hide its URL. This adds those parts to the text the Chat
 * SDK gives.
 */
import { SlackFormatConverter } from "@chat-adapter/slack";

interface Link {
  readonly url: string;
  readonly label?: string | undefined;
}

type UnknownRecord = Readonly<Record<string, unknown>>;

const converter = new SlackFormatConverter();
/** Convert already labeled Slack web links before the Markdown parser can autolink the label. */
export function slackMarkdown(text: string): string {
  return text.replace(
    /(`+)[\s\S]*?\1|<(https?:\/\/[^\s<>|]+)\|([^<>|\r\n]+)>/gi,
    (original, _code, url?: string, label?: string) => {
      if (!url || !label || !URL.canParse(url)) return original;
      const escaped = label.replace(/[\\[\]`*_]/g, "\\$&");
      return `[${escaped}](<${url}>)`;
    },
  );
}

/** Shared by Slack thread starts, notification fallbacks and attachment comments. */
export function slackText(markdown: string, allowMentions = true): string {
  const text = converter.toResponseUrlText({ markdown });
  // Escape after conversion because the Markdown parser decodes HTML entities.
  return allowMentions ? text : text.replace(/<(?=[@#!])/g, "&lt;");
}

export function slackOpening(input: string, allowMentions = true) {
  const markdown = slackMarkdown(input);
  const text = slackText(markdown, allowMentions);
  // One receipt per opener. Slack sections have a lower limit than Markdown blocks.
  const body =
    text.length <= 3000
      ? { type: "section", text: { type: "mrkdwn", text, verbatim: !allowMentions } }
      : { type: "markdown", text: allowMentions ? markdown : markdown.replace(/<(?=[@#!])/g, "&lt;") };
  return { text, body };
}

const toPlainText = (text: string) => converter.extractPlainText(text);

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** Letters and digits only, so the same words in different markup compare equal. */
const comparable = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function contains(existing: string, candidate: string): boolean {
  const inner = comparable(candidate);
  return inner !== "" && comparable(existing).includes(inner);
}

function pushString(record: UnknownRecord, key: string, output: Array<string>): void {
  const text = record[key];
  if (typeof text === "string" && text.trim()) output.push(text);
}

function pushTextValue(value: unknown, output: Array<string>): void {
  if (typeof value === "string") output.push(value);
  else if (isRecord(value)) pushString(value, "text", output);
}

function pushTextElement(value: unknown, output: Array<string>): void {
  if (!isRecord(value)) return;
  pushString(value, "text", output);
  for (const element of list(value.elements)) pushTextElement(element, output);
}

/** Text in blocks, skipping button rows, whose links are read separately. */
function pushBlocks(value: unknown, output: Array<string>): void {
  for (const block of list(value)) {
    if (!isRecord(block) || block.type === "actions" || block.type === "context_actions") continue;
    pushTextValue(block.text, output);
    for (const field of list(block.fields)) pushTextValue(field, output);
    for (const element of list(block.elements)) pushTextElement(element, output);
  }
}

/** Block and attachment text, as plain text, without repeats. */
function readableParts(raw: UnknownRecord): Array<string> {
  const fragments: Array<string> = [];
  pushBlocks(raw.blocks, fragments);
  for (const attachment of list(raw.attachments)) {
    if (!isRecord(attachment)) continue;
    // Slack's fallback is often the most complete; keeping it first lets the fragments it contains go.
    for (const key of ["fallback", "pretext", "title", "text"])
      pushString(attachment, key, fragments);
    for (const field of list(attachment.fields)) {
      if (!isRecord(field)) continue;
      pushString(field, "title", fragments);
      pushString(field, "value", fragments);
    }
    pushBlocks(attachment.blocks, fragments);
  }
  const output: Array<string> = [];
  const seen = new Set<string>();
  for (const fragment of fragments) {
    const text = toPlainText(fragment).trim();
    const key = comparable(text);
    if (!key || seen.has(key) || output.some((existing) => contains(existing, text))) continue;
    seen.add(key);
    output.push(text);
  }
  return output;
}

/** Links in rich text and shared work objects, such as a Google Doc, whose label may hide the URL. */
function richTextLinks(raw: UnknownRecord): Array<Link> {
  const links: Array<Link> = [];
  for (const block of list(raw.blocks)) {
    if (!isRecord(block)) continue;
    for (const section of list(block.elements)) {
      if (!isRecord(section)) continue;
      for (const element of list(section.elements)) {
        if (!isRecord(element) || !isHttpUrl(element.url)) continue;
        const label = typeof element.text === "string" ? element.text.trim() : "";
        if (element.type === "link") {
          links.push({
            url: element.url,
            label: label && label !== element.url ? label : undefined,
          });
        } else if (element.type === "attachment_mention") {
          links.push({ url: element.url, label: label || undefined });
        }
      }
    }
  }
  return links;
}

/** Button links, such as "Open PR". */
function actionLinks(raw: UnknownRecord): Array<Link> {
  const links: Array<Link> = [];
  const blocks = [
    ...list(raw.blocks),
    ...list(raw.attachments).flatMap((attachment) =>
      isRecord(attachment) ? list(attachment.blocks) : [],
    ),
  ];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "actions") continue;
    for (const element of list(block.elements)) {
      if (!isRecord(element) || !isHttpUrl(element.url)) continue;
      const text = element.text;
      const label =
        typeof text === "string"
          ? text
          : isRecord(text) && typeof text.text === "string"
            ? text.text
            : "";
      links.push({ url: element.url, label: label.trim() || undefined });
    }
  }
  return links;
}

/** `<https://…|label>` links in Slack markup, whose plain text keeps only the label. */
function markupLinks(raw: UnknownRecord): Array<Link> {
  const fragments: Array<string> = [];
  pushString(raw, "text", fragments);
  pushBlocks(raw.blocks, fragments);
  for (const attachment of list(raw.attachments)) {
    if (!isRecord(attachment)) continue;
    for (const key of ["fallback", "pretext", "text"]) pushString(attachment, key, fragments);
    for (const field of list(attachment.fields)) {
      if (isRecord(field)) pushString(field, "value", fragments);
    }
    pushBlocks(attachment.blocks, fragments);
  }
  return fragments.flatMap((fragment) =>
    [...fragment.matchAll(/<(https?:\/\/[^>|]+)(?:\|([^>]+))?>/g)].flatMap((match) => {
      const url = match[1]
        ?.replaceAll("&amp;", "&")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">");
      if (!isHttpUrl(url)) return [];
      return [{ url, label: match[2]?.trim() || undefined }];
    }),
  );
}

/**
 * `text` with the message's block and attachment text added below it, then
 * each link whose URL the reader would not otherwise see, as `label: url`.
 */
export function withRichContent(text: string, raw: unknown): string {
  if (!isRecord(raw)) return text;
  const parts = readableParts(raw).filter((part) => !contains(text, part));
  const readable = [text, ...parts].join("\n");
  const links = new Map<string, Link>();
  for (const link of [...richTextLinks(raw), ...actionLinks(raw), ...markupLinks(raw)]) {
    if (!links.has(link.url) && !readable.includes(link.url)) links.set(link.url, link);
  }
  if (parts.length === 0 && links.size === 0) return text;
  return [
    text.trim(),
    ...parts,
    ...[...links.values()].map(({ url, label }) => `${label || "Link"}: ${url}`),
  ]
    .filter(Boolean)
    .join("\n");
}

/** The footer apps such as ChatGPT add to a message they post for someone: `Sent using @ChatGPT`. */
const ATTRIBUTION =
  /[ \t]*\*?Sent using\*?[ \t]+(?:<@[UW][A-Z0-9]+(?:\|[^>]*)?>|@[\w.-]+)[ \t]*$/gim;

/**
 * Removes that footer. Its mention of the posting app is not a request to
 * that app, and the agent would otherwise copy the footer into its replies.
 */
export function withoutAttribution(text: string): string {
  return text
    .replace(ATTRIBUTION, "")
    .replace(/\n{2,}$/, "")
    .trim();
}

/** Slack refuses `markdown_text` over 12,000 characters, so a longer message goes out in parts. */
const SLACK_MARKDOWN_LIMIT = 12_000;
/** Room in a part for a code fence closed at its end and reopened in the next. */
const FENCE_ROOM = 100;
const FENCE = /^\s*```/;

/**
 * Splits markdown into parts Slack accepts, at line breaks. A code block cut
 * in two is closed at the end of one part and reopened in the next.
 */
export function splitMarkdown(text: string, limit = SLACK_MARKDOWN_LIMIT): Array<string> {
  if (text.length <= limit) return [text];
  const lineLimit = limit - 2 * FENCE_ROOM;
  const lines = text.split("\n").flatMap((line) => {
    if (line.length <= lineLimit) return [line];
    const pieces: Array<string> = [];
    for (let at = 0; at < line.length; at += lineLimit) pieces.push(line.slice(at, at + lineLimit));
    return pieces;
  });
  const parts: Array<string> = [];
  let current: Array<string> = [];
  let size = 0;
  let fence: string | undefined;
  for (const line of lines) {
    const closing = fence === undefined ? 0 : 4;
    if (current.length > 0 && size + 1 + line.length + closing > limit) {
      parts.push([...current, ...(fence === undefined ? [] : ["```"])].join("\n"));
      current = fence === undefined ? [] : [fence];
      size = fence?.length ?? 0;
    }
    size += (current.length > 0 ? 1 : 0) + line.length;
    current.push(line);
    if (FENCE.test(line))
      fence = fence === undefined ? line.trim().slice(0, FENCE_ROOM - 10) : undefined;
  }
  parts.push(current.join("\n"));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

export const slackErrorCode = (error: unknown): string | undefined =>
  (error as { data?: { error?: string } } | undefined)?.data?.error;

/**
 * A title Slack takes. Slack refuses some characters in session titles with
 * `invalid_name`, such as square brackets and colons (checked 2026-11-04), so
 * a colon becomes a dash; `strict` keeps only plain characters.
 */
export function slackTitle(title: string, strict = false): string {
  const cleaned = strict
    ? title.replace(/[^\p{L}\p{N} .,?!'’()&+-]/gu, " ")
    : title.replace(/[[\]{}<>#|\\`*~]/g, " ").replace(/\s*[:;/]\s*/g, " - ");
  return cleaned.replace(/\s+/g, " ").trim().slice(0, 200);
}
