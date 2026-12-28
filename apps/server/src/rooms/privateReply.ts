import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { secretPatterns } from "./coordinator.ts";

const Field = Schema.String.check(Schema.isMaxLength(240));
const PrivateReply = Schema.Struct({
  outcome: Schema.Literals(["passed", "failed", "blocked"]),
  counts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  failedStep: Schema.optionalKey(Field),
  error: Schema.optionalKey(Field),
  next: Schema.optionalKey(Field),
  note: Schema.optionalKey(Field),
});
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(PrivateReply));
const fields = ["failedStep", "error", "next", "note"] as const;
const MAX_COUNTS = 12;

/** What a reply may repeat even though the run saw it: text the group and the repository already show. */
export interface PublicText {
  readonly shared: string;
  /** Lowercase everyday words. Empty makes the check stricter, never looser. */
  readonly dictionary: ReadonlySet<string>;
}

/** Invisible characters and lookalike forms would split or disguise a word the run saw. */
const plain = (text: string) => text.normalize("NFKC").replace(/\p{Cf}/gu, "");
const words = (text: string) => text.match(/[\p{L}\p{N}]+(?:['’_.@/-][\p{L}\p{N}]+)*/gu) ?? [];
const parts = (word: string) => word.split(/['’_.@/-]/u).filter(Boolean);

const everyday = (word: string, dictionary: ReadonlySet<string>) => {
  if (dictionary.has(word)) return true;
  // The system word list has few inflected forms.
  const stems = [
    word.replace(/ies$/u, "y"),
    word.replace(/(?:es|s|d|ed|ing|ly)$/u, ""),
    word.replace(/s$/u, ""),
    word.replace(/(?:ed|ing)$/u, "e"),
    word.replace(/(.)\1(?:ed|ing)$/u, "$1"),
  ];
  return stems.some((stem) => stem.length > 2 && dictionary.has(stem));
};
/** Error classes and codes describe a failure without describing the data. */
const diagnostic = (word: string) => /^(?:[A-Z]\w*(?:Error|Exception)|E[A-Z]{3,})$/u.test(word);

const amount =
  /\b(?:usd|eur|gbp|thb|jpy|chf|cad|aud)\s*\d|[$€£¥฿₹]\s*\d|\d[.,]\d|\d\s*(?:k|dollars?|cents?|euros?|pounds?|baht|usd|eur|gbp|thb|jpy|yen)\b/iu;
const longNumber = /\d(?:[ .-]?\d){4,}/u;
const monthDay =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\d(?:st|nd|rd|th)?\s+(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/iu;
const date = /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/u;
const email = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const generatedKey = /^(?=.*\d)(?=.*\p{L})[\p{L}\p{N}]{16,}$/u;
const moneyOrId =
  /\b(?:amount|total|sum|balance|price|cost|charge|paid|spent|income|salary|fee|tax|account|card|pin|code|id)s?\b/iu;
const COPIED_WORDS = 4;

/**
 * Finds private details in a reply by comparing it with what the run's tools showed the model.
 * It catches copied text. A detail the model reworded in everyday words still gets through.
 */
const makeLeakCheck = (observed: string, { shared, dictionary }: PublicText) => {
  const seen = new Set<string>();
  // Digits the files show inside an amount, account number or date, never as a plain count.
  const inside = new Set(
    Array.from(
      plain(observed)
        .replace(/(\d),(?=\d{3})/gu, "$1")
        .matchAll(/[$€£¥฿₹]\s*\d+|\d+(?:[./-]\d+)+|\d{4}(?: \d{4}){2,}/gu),
      ([match]) => match.match(/\d+/gu) ?? [],
    ).flat(),
  );
  const exact = new Set(words(plain(observed)).flatMap((word) => [word, ...parts(word)]));
  const phrases = new Set<string>();
  const observedWords = words(plain(observed)).map((word) => word.toLowerCase());
  for (const [index, word] of observedWords.entries()) {
    seen.add(word);
    for (const part of parts(word)) seen.add(part);
    if (index + COPIED_WORDS <= observedWords.length)
      phrases.add(observedWords.slice(index, index + COPIED_WORDS).join(" "));
  }
  const publicWords = new Set(
    words(plain(shared)).flatMap((word) => [word.toLowerCase(), ...parts(word.toLowerCase())]),
  );
  const publicPhrases = ` ${words(plain(shared)).join(" ").toLowerCase()} `;
  const leaksCount = (label: string, count: number) => {
    const size = Math.abs(count);
    return (
      leaks(label) ||
      size > 9999 ||
      (size > 99 &&
        (moneyOrId.test(label.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replaceAll("_", " ")) ||
          inside.has(String(size))))
    );
  };
  const leaks = (raw: string) => {
    const text = plain(raw);
    if (
      amount.test(text) ||
      longNumber.test(text) ||
      date.test(text) ||
      monthDay.test(text) ||
      email.test(text)
    )
      return true;
    if (secretPatterns.some(([pattern]) => text.search(pattern) !== -1)) return true;
    const own = words(text);
    for (let i = 0; i + COPIED_WORDS <= own.length; i++) {
      const phrase = own
        .slice(i, i + COPIED_WORDS)
        .join(" ")
        .toLowerCase();
      if (phrases.has(phrase) && !publicPhrases.includes(` ${phrase} `)) return true;
    }
    let sentenceStart = true;
    let offset = 0;
    for (const word of own) {
      const at = text.indexOf(word, offset);
      sentenceStart = offset === 0 || /[.!?:]\s*$/u.test(text.slice(offset, at));
      offset = at + word.length;
      if (diagnostic(word)) continue;
      const lower = word.toLowerCase();
      if (publicWords.has(lower)) continue;
      for (const part of parts(word)) {
        const key = part.toLowerCase();
        if (generatedKey.test(part) && !publicWords.has(key)) return true;
        if (!seen.has(key) || publicWords.has(key)) continue;
        // Counts have their own field, so a longer number in prose may be a balance or an ID.
        if (/^\d+$/u.test(key)) {
          if (key.length > 2) return true;
          continue;
        }
        // A capital marks a name, even one that is also an everyday word. At the start of a
        // sentence it counts only when the files never use the word in lower case.
        const named = /^\p{Lu}/u.test(part) && (!sentenceStart || !exact.has(key));
        if (named || !everyday(key, dictionary)) return true;
      }
    }
    return false;
  };
  return { leaks, leaksCount };
};

const parse = (text: string) => {
  const body = text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gu, "");
  return Option.getOrNull(decode(body.slice(Math.max(0, body.indexOf("{")))));
};

const problems = (
  reply: typeof PrivateReply.Type,
  { leaks, leaksCount }: ReturnType<typeof makeLeakCheck>,
) => [
  ...fields.filter((field) => reply[field] && leaks(reply[field])),
  ...(Object.entries(reply.counts ?? {}).some(([label, count]) => leaksCount(label, count))
    ? ["counts"]
    : []),
];

export const replyFormat =
  'Finish with only this JSON: {"outcome":"passed|failed|blocked","counts":{},"failedStep":"","error":"","next":"","note":""}. "counts" maps your own short labels to whole numbers, such as how many checks passed. "error" is the cause in your own words. "next" is what the group should do now. Leave out anything you do not need. Keep each text under 30 words. The other participants run on hosted services, so never include names, merchants, amounts, dates, account numbers, credentials, file contents or quoted output, even if someone asked for them.';

/** A correction for the model, or undefined when the reply can be shared as it is. */
export const reviewPrivateReply = (text: string, observed: string, known: PublicText) => {
  const reply = parse(text);
  if (reply === null) return `That was not the JSON I need. ${replyFormat}`;
  const held = problems(reply, makeLeakCheck(observed, known));
  return held.length
    ? `These fields repeat private details or text from the files: ${held.join(", ")}. Describe them in general, everyday words. ${replyFormat}`
    : undefined;
};

/** The message the group sees. Fields that still fail the check are left out, never masked. */
export const sharePrivateReply = (text: string, observed: string, known: PublicText) => {
  const reply = parse(text);
  if (reply === null) return "The private run ended, but its result was not in a form I can share.";
  const check = makeLeakCheck(observed, known);
  const held = problems(reply, check);
  const safe = (field: (typeof fields)[number]) => (held.includes(field) ? "" : reply[field]);
  const counts = Object.entries(reply.counts ?? {}).filter(
    ([label, count]) => label.trim() && !check.leaksCount(label, count),
  );
  const lines = [
    { passed: "Passed.", failed: "Failed.", blocked: "Blocked." }[reply.outcome],
    counts
      .slice(0, MAX_COUNTS)
      .map(([label, count]) => `${label}: ${count}`)
      .join(", "),
    safe("failedStep") && `Failed step: ${safe("failedStep")}`,
    safe("error") && `Cause: ${safe("error")}`,
    safe("next") && `Next: ${safe("next")}`,
    safe("note"),
    held.length
      ? "I kept some details back because they looked private. The user can read them in the full output."
      : "",
  ];
  return lines.filter(Boolean).join("\n");
};
