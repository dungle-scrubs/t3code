import type { RoomBrief, RoomSources } from "@t3tools/contracts/conversationRoom";
import { sanitizeGuestText } from "./coordinator.ts";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { replaceThreadLinks } from "@t3tools/shared/threadLinks";

export const cleanContext = (text: string, labels: readonly string[]) =>
  text.trim()
    ? sanitizeGuestText(
        replaceThreadLinks(
          replaceComposerContextReferences(text, () => "an earlier reference"),
          () => "an earlier thread",
        ),
        labels,
      )
    : "";

export function cleanBrief(b: RoomBrief, labels: readonly string[]): RoomBrief {
  const clean = (value: string) => cleanContext(value, labels).slice(0, 2000);
  return {
    objective: clean(b.objective),
    constraints: clean(b.constraints),
    decisions: clean(b.decisions),
    rejected: clean(b.rejected),
    progress: clean(b.progress),
    questions: clean(b.questions),
  };
}

// Carry the user's words forward. A participant's recommendation is never a user decision.
export function evolveBrief(
  prior: RoomBrief | undefined,
  question: string,
  answer: string,
  pinned: readonly string[],
): RoomBrief {
  const b = {
    ...(prior ?? {
      objective: question.slice(0, 500),
      constraints: "",
      decisions: "",
      rejected: "",
      progress: "",
      questions: "",
    }),
  };
  const questionIn = (text: string) =>
    text
      .split("\n")
      .findLast((line) => line.trim().endsWith("?"))
      ?.slice(0, 500) ?? "";
  if (!b.objective) b.objective = question.slice(0, 500);
  if (!pinned.includes("progress")) b.progress = answer.slice(0, 500);
  if (!pinned.includes("questions")) b.questions = questionIn(answer);
  for (const line of question.split(/\n+/u)) {
    const value = line.trim().replace(/^(?:okay|ok|yes|yeah)[, ]+|^[-*] /iu, "");
    if (!value || value.endsWith("?")) continue;
    const field =
      /^(?:rejected:|rule out |we ruled out |let['’]s skip |don['’]t use |do not use |i don['’]t want |we won['’]t use )/iu.test(
        value,
      )
        ? "rejected"
        : /^(?:decision:|we decided |i chose |let['’]s (?:go with|use|stick with) |i['’]ve decided |we agreed |i prefer )/iu.test(
              value,
            )
          ? "decisions"
          : /^(?:constraints?:|requirements?:|we must |always |never )/iu.test(value)
            ? "constraints"
            : null;
    if (!field || b[field].split("\n").includes(value)) continue;
    const next = [b[field], value].filter(Boolean).join("\n");
    if (next.length <= 2000) b[field] = next;
  }
  return b;
}

export function passage(files: typeof RoomSources.Type, query: string, labels: readonly string[]) {
  const term = query.trim().toLowerCase();
  for (const file of files) {
    const index = file.text.toLowerCase().indexOf(term);
    if (index < 0) continue;
    const start = Math.max(0, index - 500);
    return cleanContext(file.name + "\n" + file.text.slice(start, start + 1600), labels);
  }
  return "No matching passage. Flag the missing evidence or pass.";
}
