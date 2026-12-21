import type { ConversationRoom as Room } from "@t3tools/contracts";
export const running = (room: Room) => room.phase === "answer";
export const stop = (room: Room, reason: string, phase: Room["phase"] = "paused"): Room => ({
  ...room,
  phase,
  reason,
});

export const blockedExchange =
  "Guests couldn't join because this exchange may reveal a participant, account, link or path. Send a new message without those details.";

// Match model names and adjacent versions without swallowing paths or sentence punctuation.
const name = String.raw`(?:openai|anthropic|codex|chatgpt|gpt|claude(?:[ -]code)?|opus|sonnet|haiku|fable|gemini|antigravity|astra|neon|sol|grok(?:[ -]build)?|glm|zai|opencode|openrouter|deepseek|qwen|mistral|moonshot|minimax|kimi|llama|vertexai|bedrock|ollama|xai|muse(?:[ -]code)?|cursor[ -]agent|kiro|pi)`;
const version = String.raw`\d+(?:o)?`;
const model = String.raw`${name}(?:${version})?`;
const mention = new RegExp(
  String.raw`\b(?:${version}(?:\.\d+)?[ -])?${model}(?:(?:[ \t._-]+|/)(?:${model}|${version}))*\b`,
  "giu",
);
export const anonymizeModels = (text: string) =>
  text
    .replace(/\b(?:Cursor|CURSOR)\b(?![ -](?:agent|Agent|AGENT)\b)/gu, "the assistant")
    .replace(mention, "the assistant");

const compact = (s: string) =>
  s
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]/gu, "");
export const publicText = (s: string, room: Room, labels: readonly string[] = []) => {
  const text = s
    .normalize("NFKC")
    .replaceAll(/\p{Cf}/gu, "")
    .toLowerCase();
  const canonical = compact(text);
  const mentions = (label: string) => {
    const value = compact(label);
    if (value === "pi") return /(?<![a-z])p[^\p{L}\p{N}]*i(?![a-z])/iu.test(text);
    if (!value) return !!label && text.includes(label.toLowerCase());
    return canonical.includes(value);
  };
  return (
    !/(?:@|:\/\/|\/Users\/|\/home\/|\b(?:API key|subscription|instance id|model id)\b)/iu.test(
      text,
    ) &&
    !labels.some(mentions) &&
    !/(?:glm|zai|opencode|claude|anthropic|openai|gpt[- .]?\d*|codex|gemini|antigravity|deepseek|qwen|haiku|sonnet|opus|grok|openrouter|modelselection|providerinstance|t3thread|devreplay|mistral|moonshot|minimax|kimi|llama|astra|vertexai|bedrock)/iu.test(
      canonical,
    ) &&
    anonymizeModels(s) === s &&
    !room.seats.some((r) => [r.instanceId, r.model].some(mentions))
  );
};
