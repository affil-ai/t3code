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
    "See the screenshot and the delegate; log at /home/sprite/work/nextcard/.scratch/run.log, also ~/notes/plan.md. <https://example.com|docs> stays.",
  );
  assert.strictEqual(chatSafe("![](/tmp/a/chart.png)"), "chart.png");
  assert.strictEqual(chatSafe("<file:///home/t3/x/report.pdf>"), "report.pdf");
});

it("reads link targets in angle brackets, with parentheses, and labels with brackets", () => {
  assert.strictEqual(chatSafe("[screenshot](</home/t3/My Project/a.png>) done"), "screenshot done");
  assert.strictEqual(chatSafe("[shots [today]](/home/t3/x/a.png)"), "shots [today]");
  assert.strictEqual(chatSafe("[shot (today)](/home/t3/a(1).png)."), "shot (today).");
  assert.strictEqual(chatSafe('[doc](/home/t3/a.md "the title") end'), "doc end");
});

it("leaves ordinary text and all code exactly as written", () => {
  for (const plain of [
    "Merged #4779. See https://github.com/affil-ai/nextcard/blob/dev/apps/affil/src/a.ts and `pnpm test`.",
    "Ratio is 3/4 and and/or either/or, due 12/08/2026; mail a@b.co; edit apps/affil/src/a.ts.",
    "Call `publish()` then  wait ( ) for <@U123>, <#C123|general>, <!here> and </main>.",
    "See https://example.com/a() and [docs](https://example.com/x_(y)).",
    "```python\nif ready():\n    publish()\n    open('/home/sprite/x.txt')\n```\nDone.",
    "Run `cat /home/sprite/work/nextcard/.env.example` or `[a](/tmp/b)`.",
    "Spacing  kept ,  as written .\n\n\n\nFour newlines kept.",
  ]) {
    assert.strictEqual(chatSafe(plain), plain);
  }
  // Code is kept while the prose around it is cleaned.
  assert.strictEqual(
    chatSafe("Open [a.ts](/home/sprite/a.ts) and run `ls /home/sprite`."),
    "Open a.ts and run `ls /home/sprite`.",
  );
});

it("keeps thread links for a chat that can open them, and still drops files", () => {
  assert.strictEqual(
    chatSafe("[thread](t3-thread://v2/a/b) and [file](/home/sprite/x/a.ts)", {
      keepThreadLinks: true,
    }),
    "[thread](t3-thread://v2/a/b) and file",
  );
  assert.strictEqual(chatSafe("t3-thread://v2/a/b"), "");
});

it("keeps code by its own delimiters, web addresses whole, and reads titles and code labels", () => {
  for (const plain of [
    "Run ``cat /tmp/foo/bar `x` `` now.",
    "````md\n```sh\ncat /home/sprite/a\n```\n[a](/tmp/b)\n````\nafter",
    "[docs](//docs.example.com/api) and https://example.org/?dest=t3-thread://v2/a/b and https://x.io/home/sprite/a.",
    "Unclosed:\n```\ncat /home/sprite/x",
  ]) {
    assert.strictEqual(chatSafe(plain), plain);
  }
  assert.strictEqual(chatSafe('[shot](</tmp/chart.png> "Trend (weekly)") ok'), "shot ok");
  assert.strictEqual(
    chatSafe("[`config.ts`](/home/t3/app/config.ts) changed"),
    "`config.ts` changed",
  );
  // A long line of broken links is read once, not once per link.
  const broken = "[a](/home/x ".repeat(20_000);
  const started = performance.now();
  assert.strictEqual(chatSafe(broken).length > 0, true);
  assert.isBelow(performance.now() - started, 2_000);
});

it("leaves commands and bare paths alone", () => {
  for (const plain of [
    "> Run this:\n> cp /home/sprite/app.log /tmp/debug.log",
    "Steps:\n\n    cp /home/sprite/app.log /tmp/debug.log\n\ndone",
    "To use the project config, run:\ncp ~/project/config.json /tmp/config.json",
    '    echo "[guide](/docs/setup)" >> README.md',
    '> echo "[guide](/docs/setup)" >> README.md',
    "Then cp /var/log/app.log /tmp/debug.log and check C:\\Users\\Alice\\out.csv.",
    '[guide](https://site.test/docs "Files in /tmp/build")',
    "Wrote /home/sprite/.t3/worktrees/nextcard/t3-c86a/.scratch/out.csv.",
  ]) {
    assert.strictEqual(chatSafe(plain), plain);
  }
});
