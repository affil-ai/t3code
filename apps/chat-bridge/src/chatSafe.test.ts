import { assert, it } from "vite-plus/test";

import { chatSafe } from "./chatSafe.ts";

it("drops local files, images and thread links from a final message and keeps their labels", () => {
  const final = [
    "Autosave is live. ![staff suggestions](/home/sprite/.t3/worktrees/nextcard/t3-c86a/.scratch/mockup-drafts/auto-apply-staff-suggestions.png)",
    "",
    "The change is in [drafts.ts](/home/sprite/.t3/worktrees/nextcard/t3-c86a/apps/affil/src/drafts.ts:42) and the check ran in [E2E check](t3-thread://v2/52b7d0f7/thread:delegated-task:abc).",
    "PR: [#4779](https://github.com/affil-ai/nextcard/pull/4779), preview https://affil-git-x.nextcard.com/a/b.",
  ].join("\n");
  assert.strictEqual(
    chatSafe(final),
    [
      "Autosave is live. staff suggestions",
      "",
      "The change is in drafts.ts and the check ran in E2E check.",
      "PR: [#4779](https://github.com/affil-ai/nextcard/pull/4779), preview https://affil-git-x.nextcard.com/a/b.",
    ].join("\n"),
  );
});

it("cleans links already in Slack's form, bare paths and bare thread links", () => {
  assert.strictEqual(
    chatSafe(
      "See </home/sprite/.t3/worktrees/nextcard/t3-c86a/.scratch/shot.png|the screenshot> and <t3-thread://v2/x/y|the delegate>; log at /home/sprite/work/nextcard/.scratch/run.log, also ~/notes/plan.md (t3-thread://v2/a/b). <https://example.com|docs> stays.",
    ),
    "See the screenshot and the delegate; log at run.log, also plan.md. <https://example.com|docs> stays.",
  );
  assert.strictEqual(chatSafe("![](/tmp/a/chart.png)"), "chart.png");
  assert.strictEqual(chatSafe("<file:///home/t3/x/report.pdf>"), "report.pdf");
  // Nothing to clean: the text is untouched, URLs with paths included.
  const plain =
    "Merged #4779. See https://github.com/affil-ai/nextcard/blob/dev/apps/affil/src/a.ts and `pnpm test`.";
  assert.strictEqual(chatSafe(plain), plain);
  assert.strictEqual(
    chatSafe("Ratio is 3/4 and and/or either/or."),
    "Ratio is 3/4 and and/or either/or.",
  );
});

it("keeps thread links for a chat that can open them, and still drops files", () => {
  assert.strictEqual(
    chatSafe("[thread](t3-thread://v2/a/b) and [file](/home/sprite/x/a.ts)", {
      keepThreadLinks: true,
    }),
    "[thread](t3-thread://v2/a/b) and file",
  );
});
