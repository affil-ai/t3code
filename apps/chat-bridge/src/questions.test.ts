import { assert, it } from "vite-plus/test";

import {
  applyReply,
  applyText,
  type Asked,
  finalAnswers,
  numberedQuestion,
  type Question,
  questionChoices,
} from "./questions.ts";

const pick: Question = {
  id: "env",
  header: "Deploy",
  question: "Which environment?",
  options: [
    { label: "Staging", description: "Safe" },
    { label: "Production", description: "Live", value: "prod" },
  ],
};
const many: Question = {
  id: "checks",
  header: "Checks",
  question: "Which checks?",
  options: [
    { label: "Lint", description: "" },
    { label: "Tests", description: "" },
  ],
  multiSelect: true,
  allowCustomAnswer: false,
};
const asked = (questions: ReadonlyArray<Question>): Asked => ({
  requestId: "req-1",
  questions,
  answers: {},
  submitted: [],
});

it("takes typed text for the first open question that allows it", () => {
  const state = asked([pick, many]);
  const typed = applyText(state, "  Preview  ");
  assert.deepStrictEqual(typed?.answers, { env: "Preview" });
  // The next question requires an option.
  assert.isUndefined(applyText(typed!, "everything"));
  assert.isUndefined(applyText(state, "   "));
});

it("returns all answers only after the last question and omits repeated labels", () => {
  const state = asked([
    pick,
    {
      ...many,
      options: [
        { label: "Tests", description: "tests." },
        { label: "Lint", description: "Quick" },
      ],
    },
  ]);
  const first = applyReply(state, "2")!;
  assert.isUndefined(finalAnswers(first));
  assert.include(numberedQuestion(first), "1. Tests\n2. Lint – Quick");
  assert.deepStrictEqual(finalAnswers(applyReply(first, "2, 1")!), {
    env: "prod",
    checks: ["Lint", "Tests"],
  });
});

it("asks without buttons as numbered text, and takes a number, a label or own words", () => {
  const asked: Asked = {
    requestId: "r",
    questions: [
      {
        id: "q",
        header: "Color",
        question: "Which color?",
        options: [
          { label: "Red", description: "" },
          { label: "Blue", description: "Calm" },
        ],
      },
    ],
    answers: {},
    submitted: [],
  };
  assert.strictEqual(
    numberedQuestion(asked),
    "Color\nWhich color?\n1. Red\n2. Blue – Calm\n\nReply with a number, or with your own answer.",
  );
  assert.deepStrictEqual(applyReply(asked, "2")?.answers, { q: "Blue" });
  assert.deepStrictEqual(applyReply(asked, " red ")?.answers, { q: "Red" });
  assert.deepStrictEqual(applyReply(asked, "green")?.answers, { q: "green" });
  assert.deepStrictEqual(applyReply(asked, "1, 2")?.answers, { q: "1, 2" });
});

it("offers a single-choice question's labels to pick, and takes a picked label back as the answer", () => {
  const state = asked([pick, many]);
  // Linear sends a pick back as the option's label; Production's answer is its value.
  assert.deepStrictEqual(questionChoices(state), {
    question: "Deploy\nWhich environment?",
    options: ["Staging", "Production"],
  });
  assert.deepStrictEqual(applyReply(state, "Production")?.answers, { env: "prod" });
  // Multiple choice, and questions without options, stay numbered text.
  const next = applyReply(state, "Staging")!;
  assert.isUndefined(questionChoices(next));
  assert.isUndefined(
    questionChoices(asked([{ id: "free", header: "Question", question: "Why?", options: [] }])),
  );
});
