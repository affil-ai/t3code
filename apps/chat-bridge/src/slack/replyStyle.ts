/**
 * How a reply that reaches a Slack thread reads. Keyed on where the turn's replies land,
 * not where it entered: a Linear turn, or one from a linked chat, in a chat synced with a Slack thread posts
 * there too, through `chat_post` and the idle fallback.
 */

import { parseMarkdown } from "chat";

const TABLE_GUIDANCE =
  "For tables, use a standard Markdown pipe table with a header, a | --- | --- | separator and one line per row. Leave a blank line around the table. The bridge creates native Slack tables and wraps cells. Never pad columns, draw ASCII borders or put tables in code blocks.";

/**
 * The Slack style rule. People skim a thread, so it asks for the answer first; the answer
 * stays in the message rather than behind a link, and it sets no fixed length.
 */
export const SLACK_REPLY_STYLE = [
  "Write for Slack, where people skim.",
  "Put the answer in the first line, then only what the reader needs to act or decide; length follows the content, not a fixed limit.",
  "Prefer short lines and bullets to paragraphs, and avoid long code blocks.",
  TABLE_GUIDANCE,
  "Leave out commit SHAs, run or deployment IDs, file paths, test counts and tool narration unless the reader needs them to act; give a link instead of an ID.",
].join(" ");

/** Told to a turn that entered elsewhere when its replies also go to a Slack thread. */
const LINKED_SLACK =
  "This chat is linked to a Slack thread: what you send with chat_post appears there too, and your final message can be posted there as well, so write both for Slack.";

const isSlack = (chatThreadKey: string) => chatThreadKey.startsWith("slack:");

/**
 * What one turn is told about Slack, or undefined when nothing it says reaches Slack.
 * `destinations` are every conversation the turn's posts and answer go to, the one it
 * entered through included. A Slack thread's first turn gets nothing here: its first-turn
 * note carries `SLACK_REPLY_STYLE` with the rest of how Slack works.
 */
export function slackReplyNote(turn: {
  readonly enteredThrough: string;
  readonly first: boolean;
  readonly destinations: ReadonlyArray<string>;
}): string | undefined {
  if (isSlack(turn.enteredThrough)) return turn.first ? undefined : SLACK_REPLY_STYLE;
  if (!turn.destinations.some(isSlack)) return undefined;
  return `${LINKED_SLACK} ${SLACK_REPLY_STYLE}`;
}

/** A tool caller can correct a fenced table before any linked conversation sees it.
 * Keep labelled code samples literal. Guessing how to rejoin a hand-wrapped
 * comparison can put text in the wrong row. */
export function checkSlackTable(text: string, destinations: ReadonlyArray<string>): void {
  if (!destinations.some(isSlack) || !text.includes("|") || !/`{3}|~{3}/.test(text)) return;
  for (const node of parseMarkdown(text).children) {
    if (node.type !== "code" || node.lang) continue;
    const [header, divider, first] = node.value.split("\n", 3);
    if (!header?.includes("|") || !first?.includes("|") || !divider) continue;
    const cells = divider
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/[|+]/);
    if (cells.length >= 2 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()))) {
      throw new Error(
        `Nothing posted. Retry chat_post with the table outside the code block. ${TABLE_GUIDANCE} To show literal source or output, label the fence with its language or text.`,
      );
    }
  }
}
