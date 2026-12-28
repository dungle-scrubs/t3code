import type { ConversationRoom as Room } from "@t3tools/contracts/conversationRoom";

export const running = (room: Room) => room.phase === "answer";
export const stop = (room: Room, reason: string, phase: Room["phase"] = "paused"): Room => ({
  ...room,
  phase,
  reason,
});

// Match model names and adjacent versions without swallowing paths or sentence punctuation.
const version = String.raw`\d+(?:o)?`;
const name = String.raw`(?:openai|anthropic|codex|chatgpt|gpt|claude(?:[ -]code)?|opus|sonnet|haiku|fable|gemini|antigravity|astra|neon|sol|grok(?:[ -]build)?|glm|zai|opencode|openrouter|deepseek|qwen|mistral|moonshot|minimax|kimi|llama|vertexai|bedrock|ollama|xai|muse(?:[ -]code)?|cursor[ -]agent|kiro|pi)`;
const model = String.raw`${name}(?:${version})?`;
const modelPattern = new RegExp(
  String.raw`\b(?:${version}(?:\.\d+)?[ -])?${model}(?:(?:[ \t._-]+|/)(?:${model}|${version}))*(?:[_-][A-Za-z][A-Za-z0-9_]*)*\b`,
  "giu",
);
// "cursor" on its own is a mouse pointer, so only the spelled-out product names count.
const cursorPattern = /\b(?:Cursor|CURSOR)\b(?![ -](?:[Aa]gent|AGENT)\b)/g;

export const secretPatterns: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:api[\s_-]?key|secret[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|password|token)["']?\s*(?:[:=]|\bis\b)\s*(?:"[^"]*"|'[^']*'|[^\s&]+)/gi,
    "credential is [redacted]",
  ],
  [/(?:https?|ssh):\/\/[^\s/]+@/gi, "[redacted]@"],
  [/\b(?:sk|pk|rk|key)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}\b/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{12,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[redacted]"],
];

export const maskSet = (room: Room, labels: readonly string[]) => [
  ...new Set([...labels, ...room.seats.flatMap((seat) => [seat.instanceId, seat.model])]),
];

const compact = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]/gu, "");
const aliases = [
  "sol",
  "astra",
  "neon",
  "opus",
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "openai",
  "anthropic",
  "gpt",
  "haiku",
  "sonnet",
  "minimax",
  "deepseek",
  "qwen",
  "grok",
  "glm",
  "opencode",
  "openrouter",
  "mistral",
  "moonshot",
  "kimi",
  "llama",
  "vertexai",
  "bedrock",
];

// Collect overlapping names before replacing any of them. A model name may be
// part of a longer account label, and masking it first would leave the suffix.
export const sanitizeGuestText = (text: string, labels: readonly string[] = []): string => {
  let out = text.replaceAll(/\p{Cf}/gu, "");
  for (const [pattern, replacement] of secretPatterns) out = out.replace(pattern, replacement);
  const spans: { start: number; end: number; replacement: string }[] = [];
  let folded = "";
  let key = "";
  const offsets: number[] = [];
  const positions: number[] = [];
  let offset = 0;
  for (const ch of out) {
    const normalized = ch.normalize("NFKD").replaceAll(/\p{M}/gu, "");
    const part = normalized.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "");
    for (let i = 0; i < normalized.length; i++) offsets.push(offset);
    for (let i = 0; i < part.length; i++) positions.push(offset);
    folded += normalized;
    key += part;
    offset += ch.length;
  }
  offsets.push(out.length);
  for (const pattern of [modelPattern, cursorPattern]) {
    for (const match of folded.matchAll(pattern)) {
      spans.push({
        start: offsets[match.index]!,
        end: offsets[match.index + match[0].length]!,
        replacement: "the assistant",
      });
    }
  }
  for (const label of [...aliases, ...labels]) {
    const target = compact(label);
    if (!target) continue;
    for (let i = key.indexOf(target); i !== -1; i = key.indexOf(target, i + 1)) {
      const start = positions[i]!;
      const last = positions[i + target.length - 1]!;
      const end = last + (out.codePointAt(last)! > 0xffff ? 2 : 1);
      if (/[\p{L}\p{N}]/u.test(out[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(out[end] ?? ""))
        continue;
      spans.push({ start, end, replacement: "provider" });
    }
  }
  let result = "";
  let cursor = 0;
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start >= cursor) result += out.slice(cursor, span.start) + span.replacement;
    cursor = Math.max(cursor, span.end);
  }
  return (result + out.slice(cursor)).trim().slice(0, 12000) || "[redacted]";
};
