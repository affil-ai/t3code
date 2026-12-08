/**
 * Makes an agent's T3 final message safe to post to a chat on the bridge's own initiative.
 * A final message is written for T3 Code: it links files on the machine the thread runs on,
 * embeds local images and names other threads by `t3-thread://` link. None of that opens for
 * someone reading a chat, and a path tells them where the agent's checkout is. What the
 * agent writes with `chat_post` is its own business; this is only for text the bridge posts
 * for it (a run's final answer, and the fallback for a request nothing answered).
 */

/** A link target only the thread's own machine or T3 Code can open. */
const LOCAL_TARGET = /^(?:file:\/\/|t3-thread:\/\/|t3:\/\/|\/|~\/|\.\.?\/|[A-Za-z]:[\\/])/;
const T3_TARGET = /^(?:t3-thread|t3):\/\//;
/** An absolute path under a home or temporary folder, where it stands alone in the text. */
const BARE_PATH =
  /(^|[\s("'`])((?:\/(?:home|Users|root|tmp|var|private|opt|mnt|workspace)|~)\/[^\s)"'`<>|]+)/g;
const BARE_T3 = /\bt3(?:-thread)?:\/\/[^\s)>|\]]+?(?=[.,;:!?]*(?:[\s)>|\]]|$))/g;

export interface ChatSafeOptions {
  /** Keep `t3-thread://` links, for a chat whose readers use T3 Code. */
  readonly keepThreadLinks?: boolean | undefined;
}

const unsafe = (target: string, options: ChatSafeOptions): boolean => {
  const trimmed = target.trim();
  if (options.keepThreadLinks === true && T3_TARGET.test(trimmed)) return false;
  return LOCAL_TARGET.test(trimmed);
};

const fileName = (path: string): string => {
  const name =
    path
      .replace(/[/\\]+$/, "")
      .split(/[/\\]/)
      .at(-1) ?? "";
  return name === "" ? "" : name;
};

export function chatSafe(text: string, options: ChatSafeOptions = {}): string {
  let out = text;
  // Markdown images: a chat can't load a local file, and an image link reads as noise there.
  out = out.replace(
    /!\[([^\]]*)\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g,
    (whole, alt: string, target: string) =>
      unsafe(target, options) ? alt.trim() || fileName(target) : whole,
  );
  // Markdown links: the label stays.
  out = out.replace(
    /\[([^\]]+)\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g,
    (whole, label: string, target: string) => (unsafe(target, options) ? label : whole),
  );
  // Links already in Slack's form.
  out = out.replace(/<([^<>|\s]+)\|([^<>]*)>/g, (whole, target: string, label: string) =>
    unsafe(target, options) ? label.trim() || fileName(target) : whole,
  );
  out = out.replace(/<([^<>|\s]+)>/g, (whole, target: string) =>
    unsafe(target, options) ? (T3_TARGET.test(target) ? "" : fileName(target)) : whole,
  );
  if (options.keepThreadLinks !== true) out = out.replace(BARE_T3, "");
  // A path left in the prose keeps only its file name.
  out = out.replace(
    BARE_PATH,
    (_whole, before: string, path: string) => `${before}${fileName(path)}`,
  );
  // Tidy what the removals left: empty brackets, doubled spaces, spaces before punctuation.
  return out
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
