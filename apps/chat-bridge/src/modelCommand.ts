/**
 * An inline model switch (`!opus`, `!sol-high`, `!high`), anywhere in a message.
 * Each name selects a provider as well as a model.
 */

/** A T3 model selection, as `t3_thread_launch` and `t3_thread_configure` take it. */
export interface ModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

interface ModelEntry {
  readonly instanceId: string;
  readonly model: string;
  readonly label: string;
  /** The effort it starts at; absent for a model without an effort setting. */
  readonly effort?: string;
}

/** The names people type, and the effort each starts at. */
export const MODELS: Readonly<Record<string, ModelEntry>> = {
  neon: {
    instanceId: "antigravity",
    model: "gemini-4-neon",
    label: "Gemini 4 Neon",
    effort: "high",
  },
  opus: {
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    effort: "medium",
  },
  fable: {
    instanceId: "claudeAgent",
    model: "claude-fable-5-2",
    label: "Claude Fable 5.2",
    effort: "medium",
  },
  astra: { instanceId: "codex", model: "gpt-6.3-astra", label: "GPT-6.3 Astra", effort: "medium" },
  sol: { instanceId: "codex", model: "gpt-6.1-sol", label: "GPT-6.1 Sol", effort: "high" },
  terra: { instanceId: "codex", model: "gpt-6.1-terra", label: "GPT-6.1 Terra", effort: "high" },
  glm: { instanceId: "claudeAgent", model: "z-ai/glm-5.3", label: "GLM 5.3" },
};

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Each provider names its effort option differently. */
const EFFORT_OPTION: Readonly<Record<string, string>> = {
  claudeAgent: "effort",
  codex: "reasoningEffort",
  antigravity: "thought_level",
};

export interface ModelCommand {
  /** A key of `MODELS`; absent when only the effort changes. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** As typed, for messages. */
  readonly typed: string;
}

const COMMAND = /(?<!\S)!([A-Za-z]+)(?:-([A-Za-z]+))?(?=\s|$)/g;

const isEffort = (word: string) => (EFFORTS as ReadonlyArray<string>).includes(word);

/** True when `index` falls inside inline or fenced code. */
function insideCode(text: string, index: number): boolean {
  const before = text.slice(0, index);
  const fences = before.split("```").length - 1;
  if (fences % 2 === 1) return true;
  const lastLine = before.slice(before.lastIndexOf("\n") + 1);
  return (lastLine.split("`").length - 1) % 2 === 1;
}

/** Takes the first model switch out of the text. Unknown `!words` stay as written. */
export function parseModelCommand(text: string): {
  readonly text: string;
  readonly command?: ModelCommand;
} {
  for (const match of text.matchAll(COMMAND)) {
    const word = match[1]!.toLowerCase();
    const suffix = match[2]?.toLowerCase();
    const known = Object.hasOwn(MODELS, word)
      ? suffix === undefined || isEffort(suffix)
      : !suffix && isEffort(word);
    if (!known || insideCode(text, match.index)) continue;
    const before = text.slice(0, match.index).replace(/[^\S\r\n]+$/, "");
    const after = text.slice(match.index + match[0].length).replace(/^[^\S\r\n]+/, "");
    const joined = before && after && !/\n$/.test(before) && !/^\n/.test(after) ? " " : "";
    return {
      text: (before + joined + after).trim(),
      command: Object.hasOwn(MODELS, word)
        ? { model: word, effort: suffix, typed: match[0] }
        : { effort: word, typed: match[0] },
    };
  }
  return { text };
}

/** True when both name the same provider, model and options, in any option order. */
export function sameModel(a: ModelSelection, b: ModelSelection): boolean {
  const options = (selection: ModelSelection) =>
    JSON.stringify(
      (selection.options ?? [])
        .map((option) => [option.id, option.value] as const)
        .toSorted(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
    );
  return a.instanceId === b.instanceId && a.model === b.model && options(a) === options(b);
}

/** The effort a selection runs at, if it names one. */
export function effortOf(selection: ModelSelection): string | undefined {
  const id = EFFORT_OPTION[selection.instanceId];
  const value = selection.options?.find((option) => option.id === id)?.value;
  return typeof value === "string" ? value : undefined;
}

const entryFor = (selection: ModelSelection) =>
  Object.values(MODELS).find(
    (entry) => entry.instanceId === selection.instanceId && entry.model === selection.model,
  );

/** How a selection reads in a message, such as "Claude Opus 5.5, medium effort". */
export function describeModel(selection: ModelSelection): string {
  const name = entryFor(selection)?.label ?? selection.model;
  const effort = effortOf(selection);
  return effort === undefined ? name : `${name}, ${effort} effort`;
}

/** The selection a switch asks for, from the thread's current one. */
export function resolveModelCommand(
  command: ModelCommand,
  current: ModelSelection,
): { readonly selection: ModelSelection } | { readonly error: string } {
  const entry = command.model === undefined ? entryFor(current) : MODELS[command.model]!;
  const instanceId = entry?.instanceId ?? current.instanceId;
  const model = entry?.model ?? current.model;
  if (command.effort !== undefined && entry !== undefined && entry.effort === undefined) {
    return { error: `${entry.label} has no effort setting.` };
  }
  const id = EFFORT_OPTION[instanceId];
  const effort = command.effort ?? entry?.effort;
  if (instanceId === "antigravity" && effort === "max") {
    return { error: "Gemini 4 Neon supports low, medium, high or xhigh." };
  }
  const options =
    command.model === undefined ? (current.options ?? []).filter((option) => option.id !== id) : [];
  if (id && effort) options.push({ id, value: effort });
  if (command.model === "astra") options.push({ id: "serviceTier", value: "default" });
  return { selection: { instanceId, model, ...(options.length ? { options } : {}) } };
}
