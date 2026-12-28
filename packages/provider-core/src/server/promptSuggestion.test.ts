import { assert, describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { repeatsAttachmentPrompt } from "./promptSuggestion.ts";

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });

  it("compares an echo with the user's words, not with text T3 added around them", () => {
    const note = "\n\n[Group conversation.]";
    const turn = {
      message: {
        messageId: MessageId.make("message:with-file"),
        text: `History.\n\nLook at this${note}`,
        attachments: [{ id: "file" }],
        createdBy: "user",
        creationSource: "web",
      },
      inlineContextLength: "History.\n\n".length,
      appendedContextLength: note.length,
    } as never;
    assert.isTrue(repeatsAttachmentPrompt(turn, "Look at this"));
  });
});
