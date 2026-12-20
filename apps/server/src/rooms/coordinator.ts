import type { ConversationRoom as Room } from "@t3tools/contracts";
export const running = (room: Room) => room.phase === "answer";
export const stop = (room: Room, reason: string, phase: Room["phase"] = "paused"): Room => ({
  ...room,
  phase,
  reason,
});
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
    !/(?:@|:\/\/|\/Users\/|\/home\/|\b(?:API key|subscription|provider|instance id|model id)\b)/iu.test(
      text,
    ) &&
    !labels.some(mentions) &&
    !/(?:glm|zai|opencode|claude|anthropic|openai|gpt[- .]?\d*|codex|gemini|antigravity|deepseek|qwen|haiku|sonnet|opus|grok|openrouter|modelselection|providerinstance|t3thread|devreplay|mistral|moonshot|minimax|kimi|llama|astra|vertexai|bedrock)/iu.test(
      canonical,
    ) &&
    !room.seats.some((r) => [r.instanceId, r.model].some(mentions))
  );
};
