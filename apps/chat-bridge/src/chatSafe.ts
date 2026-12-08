/**
 * Makes an agent's T3 final message safe to post to a chat on the bridge's own initiative.
 * A final message is written for T3 Code: it links files on the machine the thread runs on,
 * embeds local images and names other threads by `t3-thread://` link. None of that opens for
 * someone reading a chat, and a path tells them where the agent's checkout is. What the
 * agent writes with `chat_post` is its own business; this is only for text the bridge posts
 * for it (a run's final answer, and the fallback for a request nothing answered).
 *
 * Only link targets and bare paths change. Code spans and fenced code are left exactly as
 * written, and so is every character that is not part of a removed link.
 */

const T3_TARGET = /^(?:t3-thread|t3):\/\//;
/** Folders a link target on the thread's machine starts in. */
const ROOTS = "home|Users|root|tmp|var|private|opt|mnt|workspace";
/** A Markdown link target only the thread's own machine or T3 Code can open. `//host` is a web address. */
const LOCAL_TARGET = /^(?:file:\/\/|t3-thread:\/\/|t3:\/\/|\/(?!\/)|~\/|\.\.?\/|[A-Za-z]:[\\/])/;
/** The same for a target in angle brackets, where `</main>` and the like must stay. */
const LOCAL_ANGLE = new RegExp(
  `^(?:file://|t3-thread://|t3://|~/|/(?:${ROOTS})/|[A-Za-z]:[\\\\/])`,
);
const BARE_T3 = / ?\(?\bt3(?:-thread)?:\/\/[^\s)>|\]]+?\)?(?=[.,;:!?]*(?:[\s)>|\]]|$))/g;
/**
 * A path under someone's home folder, standing alone in prose. Other absolute paths
 * (`/tmp`, `/var`, a drive letter) are left alone: they are as likely part of a command the
 * reader may copy, and say nothing about where the agent's checkout is.
 */
const BARE_PATH = /(^|[\s("'])((?:\/(?:home|Users)\/[^\s/)"'<>|]+|\/root|~)\/[^\s)"'<>|]+)/g;
/** A line of quoted or indented text, which may be a command: bare paths in it stay. */
const VERBATIM_LINE = /^(?:[ \t]*>|(?: {4}|\t))/;
/**
 * Code, kept verbatim: a fence closed by one of at least its own length, or a span closed by
 * a run of backticks of exactly its own length.
 */
const CODE =
  /(?:^|(?<=\n))[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|$)|$)|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)/g;
/** A web address, kept whole. */
const URL_TOKEN = /\bhttps?:\/\/[^\s<>|]+/g;
/** How far a link's destination is read before it is taken to be no link at all. */
const MAX_DESTINATION = 2048;

export interface ChatSafeOptions {
  /** Keep `t3-thread://` links, for a chat whose readers use T3 Code. */
  readonly keepThreadLinks?: boolean | undefined;
}

const fileName = (path: string): string =>
  path
    .replace(/[/\\]+$/, "")
    .replace(/:\d+(?::\d+)?$/, "")
    .split(/[/\\]/)
    .at(-1) ?? "";

/** Reads `(destination "title")` from `start`, just past the `(`; the index of the `)` and the destination. */
function destination(text: string, start: number): { end: number; target: string } | undefined {
  const limit = Math.min(text.length, start + MAX_DESTINATION);
  let index = start;
  let target: string;
  if (text[index] === "<") {
    const angle = text.indexOf(">", index);
    if (angle === -1 || angle >= limit || text.slice(index, angle).includes("\n")) return undefined;
    target = text.slice(index + 1, angle);
    index = angle + 1;
  } else {
    let depth = 0;
    for (; index < limit; index += 1) {
      const char = text[index]!;
      if (char === "\n" || char === " " || char === "\t") break;
      if (char === "(") depth += 1;
      else if (char === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
    }
    target = text.slice(start, index);
  }
  while (index < limit && (text[index] === " " || text[index] === "\t")) index += 1;
  // An optional title in quotes; parentheses inside it are text.
  const quote = text[index];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, index + 1);
    if (close === -1 || close >= limit || text.slice(index, close).includes("\n")) return undefined;
    index = close + 1;
    while (index < limit && (text[index] === " " || text[index] === "\t")) index += 1;
  }
  return text[index] === ")" ? { end: index, target } : undefined;
}

/** Replaces Markdown links and images whose target is local with their label. */
function markdownLinks(text: string, unsafe: (target: string) => boolean): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const close = text.indexOf("](", at);
    if (close === -1) break;
    // The label's opening bracket, matching nested ones.
    let open = -1;
    for (let index = close - 1, depth = 0; index >= at; index -= 1) {
      const char = text[index];
      if (char === "]") depth += 1;
      else if (char === "[") {
        if (depth === 0) {
          open = index;
          break;
        }
        depth -= 1;
      }
    }
    const read = open === -1 ? undefined : destination(text, close + 2);
    if (open === -1 || read === undefined || !unsafe(read.target)) {
      out += text.slice(at, close + 2);
      at = close + 2;
      continue;
    }
    const image = open > at && text[open - 1] === "!";
    const label = text.slice(open + 1, close).trim();
    out += text.slice(at, image ? open - 1 : open) + (label || fileName(read.target));
    at = read.end + 1;
  }
  return out + text.slice(at);
}

export function chatSafe(text: string, options: ChatSafeOptions = {}): string {
  // Code and, later, web addresses are set aside as placeholders and put back untouched.
  const kept: Array<string> = [];
  const aside = (match: string): string => `\u0000${kept.push(match) - 1}\u0000`;
  const keep = (target: string) => options.keepThreadLinks === true && T3_TARGET.test(target);
  let out = text.replaceAll("\u0000", "").replace(CODE, aside);
  out = markdownLinks(out, (target) => !keep(target) && LOCAL_TARGET.test(target));
  // Links already in Slack's form.
  out = out.replace(/<([^<>|\n]+)\|([^<>\n]*)>/g, (whole, target: string, label: string) =>
    !keep(target) && LOCAL_ANGLE.test(target) ? label.trim() || fileName(target) : whole,
  );
  out = out.replace(/<([^<>|\n]+)>/g, (whole, target: string) =>
    !keep(target) && LOCAL_ANGLE.test(target)
      ? T3_TARGET.test(target)
        ? ""
        : fileName(target)
      : whole,
  );
  out = out.replace(URL_TOKEN, aside);
  if (options.keepThreadLinks !== true) out = out.replace(BARE_T3, "");
  // A home path left in the prose keeps only its file name.
  out = out
    .split("\n")
    .map((line) =>
      VERBATIM_LINE.test(line)
        ? line
        : line.replace(
            BARE_PATH,
            (_whole, before: string, path: string) => before + fileName(path),
          ),
    )
    .join("\n");
  // Placeholders can sit inside one another (a web address inside a kept label); undo in turn.
  for (let pass = 0; pass < 3 && out.includes("\u0000"); pass += 1)
    out = out.replace(/\u0000(\d+)\u0000/g, (_whole, index: string) => kept[Number(index)] ?? "");
  return out;
}
