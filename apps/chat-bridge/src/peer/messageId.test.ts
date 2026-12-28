import { expect, it } from "vite-plus/test";
import { parseSubmission } from "./protocol.ts";

it("preserves prefixed message IDs without truncating the end of the request ID", () => {
  const request = {
    kind: "turn",
    id: "event:one",
    conversation: "chat",
    actor: { id: "actor", name: "Member" },
    text: "Test",
    expiresAt: 1800000000000,
  };
  const prefix = "automation:" + "a".repeat(199);
  for (const messageId of [prefix + "1", prefix + "2"]) {
    expect(parseSubmission({ ...request, messageId })).toMatchObject({ messageId });
  }
  for (const messageId of ["id\nnew-line", "", "a".repeat(513)]) {
    expect(() => parseSubmission({ ...request, messageId })).toThrow();
  }
});
