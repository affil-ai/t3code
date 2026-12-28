/**
 * An agent's question, asked in the chat and answered with typed
 * text, then handed back to T3 in the shape `t3_pending_request` takes: an
 * option's value (or its label), a list for multiple choice, or the text.
 */

/** One question as `t3_pending_request` reads it. */
export interface Question {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
    readonly value?: string | undefined;
  }>;
  readonly multiSelect?: boolean | undefined;
  readonly allowCustomAnswer?: boolean | undefined;
}

export type Answer = string | ReadonlyArray<string>;

/** A pending request and what has been answered so far. */
export interface Asked {
  readonly requestId: string;
  readonly questions: ReadonlyArray<Question>;
  /** By question id. Multiple-choice answers contain the selected values. */
  readonly answers: Readonly<Record<string, Answer>>;
  /** Multiple-choice questions whose picks were submitted. */
  readonly submitted: ReadonlyArray<string>;
  /** The chat user who gave the last answer. */
  readonly answeredBy?: string | undefined;
}

const optionValue = (option: Question["options"][number]) => option.value ?? option.label;

export const allowsText = (question: Question) => question.allowCustomAnswer !== false;

function isAnswered(asked: Asked, question: Question): boolean {
  const answer = asked.answers[question.id];
  if (answer === undefined) return false;
  if (typeof answer === "string") return true;
  return asked.submitted.includes(question.id);
}

/** The first question still open, if any. */
export function openQuestion(asked: Asked): Question | undefined {
  return asked.questions.find((question) => !isAnswered(asked, question));
}

/** The answers to hand back once every question has one; nothing before that. */
export function finalAnswers(asked: Asked): Record<string, Answer> | undefined {
  return openQuestion(asked) === undefined ? { ...asked.answers } : undefined;
}

/**
 * Applies typed text to the first open question that takes text. Returns
 * nothing when no open question takes it, so the text can be refused.
 */
export function applyText(asked: Asked, text: string): Asked | undefined {
  const trimmed = text.trim();
  const question = openQuestion(asked);
  if (trimmed === "" || question === undefined || !allowsText(question)) return undefined;
  return {
    ...asked,
    answers: { ...asked.answers, [question.id]: trimmed },
    submitted: question.multiSelect ? [...asked.submitted, question.id] : asked.submitted,
  };
}

/** True when the description is empty or says no more than the label. */
const sameText = (description: string, label: string) => {
  const plainText = (text: string) =>
    text
      .trim()
      .toLowerCase()
      .replace(/[.!]+$/, "");
  return plainText(description) === "" || plainText(description) === plainText(label);
};

/** Show only the first unanswered question. */
export function numberedQuestion(asked: Asked): string {
  const question = openQuestion(asked);
  if (question === undefined) return "";
  const title = [question.header, question.question].filter(Boolean);
  const lines = [title.length === 2 && title[0] === "Question" ? title[1]! : title.join("\n")];
  question.options.forEach((option, index) => {
    const description = sameText(option.description, option.label)
      ? ""
      : ` – ${option.description}`;
    lines.push(`${index + 1}. ${option.label}${description}`);
  });
  if (question.options.length > 0) {
    const how = question.multiSelect
      ? "Reply with one or more numbers, such as 1, 3"
      : "Reply with a number";
    lines.push("", allowsText(question) ? `${how}, or with your own answer.` : `${how}.`);
  }
  return lines.join("\n").slice(0, 3000);
}

/**
 * The open question and its option labels, for a platform that offers
 * options natively. Nothing for a multiple-choice question or one without
 * options; those stay numbered text. A pick comes back as the label, which
 * `applyReply` takes.
 */
export function questionChoices(
  asked: Asked,
): { readonly question: string; readonly options: ReadonlyArray<string> } | undefined {
  const question = openQuestion(asked);
  if (question === undefined || question.multiSelect === true || question.options.length === 0) {
    return undefined;
  }
  const title = [question.header, question.question].filter(Boolean);
  return {
    question: title.length === 2 && title[0] === "Question" ? title[1]! : title.join("\n"),
    options: question.options.map((option) => option.label),
  };
}

/**
 * Applies a typed reply to the open question: option numbers, an option's
 * label, or, where the question takes it, the text itself.
 */
export function applyReply(asked: Asked, text: string): Asked | undefined {
  const question = openQuestion(asked);
  if (question === undefined) return undefined;
  const trimmed = text.trim();
  const numbers = /^\d+(?:\s*[,\s]\s*\d+)*$/.test(trimmed)
    ? trimmed.split(/[,\s]+/).map((each) => Number(each) - 1)
    : undefined;
  const byLabel = question.options.findIndex(
    (option) => option.label.trim().toLowerCase() === trimmed.toLowerCase(),
  );
  const picked =
    numbers !== undefined && numbers.every((index) => question.options[index] !== undefined)
      ? [...new Set(numbers)]
      : byLabel >= 0
        ? [byLabel]
        : undefined;
  if (picked === undefined || (!question.multiSelect && picked.length > 1)) {
    return applyText(asked, text);
  }
  const values = picked.map((index) => optionValue(question.options[index]!));
  return question.multiSelect
    ? {
        ...asked,
        answers: { ...asked.answers, [question.id]: values },
        submitted: [...asked.submitted, question.id],
      }
    : { ...asked, answers: { ...asked.answers, [question.id]: values[0]! } };
}
