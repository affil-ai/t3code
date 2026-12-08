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
/** Folders an absolute path on the thread's machine starts in. */
const ROOTS = "home|Users|root|tmp|var|private|opt|mnt|workspace";
/** A Markdown link target only the thread's own machine or T3 Code can open. */
const LOCAL_TARGET = /^(?:file:\/\/|t3-thread:\/\/|t3:\/\/|\/|~\/|\.\.?\/|[A-Za-z]:[\\/])/;
/** The same for a target in angle brackets, where `</main>` and the like must stay. */
const LOCAL_ANGLE = new RegExp(
  `^(?:file://|t3-thread://|t3://|~/|/(?:${ROOTS})/|[A-Za-z]:[\\\\/])`,
);
const BARE_T3 = / ?\(?\bt3(?:-thread)?:\/\/[^\s)>|\]]+?\)?(?=[.,;:!?]*(?:[\s)>|\]]|$))/g;
const BARE_PATH = new RegExp(
  `(^|[\\s("'])((?:/(?:${ROOTS})|~)/[^\\s)"'<>|]+|[A-Za-z]:\\\\(?:Users|Temp|Windows)\\\\[^\\s)"'<>|]+)`,
  "g",
);
/** Fenced code, then inline code: kept verbatim. */
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;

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

/** Replaces Markdown links and images whose target is local, reading brackets by balance. */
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
    // The destination: in angle brackets, or up to the parenthesis that balances.
    let end = -1;
    let target = "";
    const start = close + 2;
    if (text[start] === "<") {
      const angle = text.indexOf(">", start);
      const paren = angle === -1 ? -1 : text.indexOf(")", angle);
      if (angle !== -1 && paren !== -1 && !text.slice(start, angle).includes("\n")) {
        target = text.slice(start + 1, angle);
        end = paren;
      }
    } else {
      for (let index = start, depth = 0; index < text.length; index += 1) {
        const char = text[index];
        if (char === "\n") break;
        if (char === "(") depth += 1;
        else if (char === ")") {
          if (depth === 0) {
            end = index;
            break;
          }
          depth -= 1;
        }
      }
      // A title after the target is not part of it.
      if (end !== -1)
        target = text
          .slice(start, end)
          .replace(/\s+"[^"]*"\s*$/, "")
          .trim();
    }
    if (open === -1 || end === -1 || !unsafe(target)) {
      out += text.slice(at, close + 2);
      at = close + 2;
      continue;
    }
    const image = open > at && text[open - 1] === "!";
    const label = text.slice(open + 1, close).trim();
    out += text.slice(at, image ? open - 1 : open) + (label || fileName(target));
    at = end + 1;
  }
  return out + text.slice(at);
}

function clean(text: string, options: ChatSafeOptions): string {
  const keep = (target: string) => options.keepThreadLinks === true && T3_TARGET.test(target);
  let out = markdownLinks(text, (target) => !keep(target) && LOCAL_TARGET.test(target));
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
  if (options.keepThreadLinks !== true) out = out.replace(BARE_T3, "");
  // A path left in the prose keeps only its file name.
  return out.replace(BARE_PATH, (_whole, before: string, path: string) => before + fileName(path));
}

export function chatSafe(text: string, options: ChatSafeOptions = {}): string {
  return text
    .split(CODE)
    .map((part, index) => (index % 2 === 1 ? part : clean(part, options)))
    .join("");
}
