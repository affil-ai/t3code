import { assert, it } from "vite-plus/test";

import { NotSentError, provenUnsent, UncertainSendError } from "./delivery.ts";

const slack = { id: "slack" };
const text = { text: "hello" };
const coded = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(code), { code, ...extra });
const refusal = (error: string) => coded("slack_webapi_platform_error", { data: { error } });

it("sends to Slack again only when nothing can have been posted", () => {
  assert.isTrue(provenUnsent(slack, text, refusal("not_in_channel")));
  assert.isTrue(provenUnsent(slack, text, coded("slack_webapi_rate_limited_error")));
  assert.isTrue(provenUnsent(slack, text, new NotSentError("not connected")));
  const offline = coded("slack_webapi_request_error", { original: coded("ECONNREFUSED") });
  assert.isTrue(provenUnsent(slack, text, offline));

  assert.isFalse(provenUnsent(slack, text, refusal("fatal_error")));
  assert.isFalse(provenUnsent(slack, text, coded("slack_webapi_http_error")));
  assert.isFalse(provenUnsent(slack, text, coded("ECONNRESET")));
  assert.isFalse(provenUnsent(slack, text, new Error("something else")));
  assert.isFalse(provenUnsent(slack, text, undefined));
});

it("holds a Slack post that takes several calls whenever one of them fails", () => {
  const file = { text: "", files: [{ data: Buffer.from("x"), filename: "a.txt" }] };
  assert.isFalse(provenUnsent(slack, file, refusal("not_in_channel")));
  const long = { text: "a line of text\n".repeat(3000) };
  assert.isFalse(provenUnsent(slack, long, refusal("not_in_channel")));
  assert.isTrue(provenUnsent(slack, long, new NotSentError("not connected")));
});

it("always repeats to a peer, and elsewhere unless the connection was lost", () => {
  const peer = { id: "peer", isPeer: true };
  assert.isTrue(provenUnsent(peer, text, coded("ECONNRESET")));
  const linear = { id: "linear" };
  assert.isTrue(provenUnsent(linear, text, new Error("Issue not found")));
  assert.isFalse(provenUnsent(linear, text, coded("ETIMEDOUT")));
  assert.isFalse(provenUnsent(linear, text, new UncertainSendError("maybe")));
});
