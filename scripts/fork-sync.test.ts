import { describe, expect, it } from "vite-plus/test";
import {
  buildResolverPrompt,
  conflictsTooBreaking,
  decideRehandoff,
  decideStaleLock,
  hasConflictMarkers,
  MAX_CONFLICT_FILES,
  parseRenotifyDays,
  resolverFailure,
  STALE_LOCK_MS,
} from "./fork-sync.ts";

const rehandoff = (input: {
  sameKey: boolean;
  lastHandoffAtMs?: number | undefined;
  nowMs?: number;
  renotifyDays?: number;
}) =>
  decideRehandoff({
    sameKey: input.sameKey,
    lastHandoffAtMs: input.lastHandoffAtMs,
    nowMs: input.nowMs ?? 0,
    renotifyDays: input.renotifyDays ?? 3,
  });

describe("decideStaleLock", () => {
  it("fails on a fresh lock even with no git running", () => {
    const decision = decideStaleLock(5 * 60_000, false);
    expect(decision.action).toBe("fail");
    if (decision.action === "fail") expect(decision.reason).toContain("5 minutes old");
  });

  it("fails on a stale lock while git is running in the repo", () => {
    const decision = decideStaleLock(STALE_LOCK_MS + 1, true);
    expect(decision.action).toBe("fail");
    if (decision.action === "fail") expect(decision.reason).toContain("git process is running");
  });

  it("fails at exactly the age limit, and removes one minute older", () => {
    expect(decideStaleLock(STALE_LOCK_MS, false).action).toBe("fail");
    expect(decideStaleLock(STALE_LOCK_MS + 60_000, false)).toEqual({
      action: "remove",
      ageMinutes: 11,
    });
  });
});

describe("decideRehandoff", () => {
  it("hands off a new failure immediately", () => {
    expect(rehandoff({ sameKey: false, lastHandoffAtMs: 0, nowMs: 0 })).toEqual({
      handoff: true,
      nightsSinceLast: undefined,
    });
  });

  it("stays quiet while the same failure is younger than the renotify window", () => {
    for (const nights of [0, 1, 2]) {
      expect(
        rehandoff({ sameKey: true, lastHandoffAtMs: 0, nowMs: nights * 24 * 60 * 60_000 }),
      ).toEqual({ handoff: false, nightsSinceLast: undefined });
    }
  });

  it("re-handoffs after three nights and reports the count", () => {
    expect(rehandoff({ sameKey: true, lastHandoffAtMs: 0, nowMs: 3 * 24 * 60 * 60_000 })).toEqual({
      handoff: true,
      nightsSinceLast: 3,
    });
  });

  it("floors partial nights and honors a custom window", () => {
    const day = 24 * 60 * 60_000;
    expect(rehandoff({ sameKey: true, lastHandoffAtMs: 0, nowMs: 7.5 * day })).toEqual({
      handoff: true,
      nightsSinceLast: 7,
    });
    expect(
      rehandoff({ sameKey: true, lastHandoffAtMs: 0, nowMs: 1.5 * day, renotifyDays: 1 }),
    ).toEqual({ handoff: true, nightsSinceLast: 1 });
  });

  it("re-handoffs an old state file that has no timestamp", () => {
    expect(rehandoff({ sameKey: true, lastHandoffAtMs: undefined, nowMs: 0 })).toEqual({
      handoff: true,
      nightsSinceLast: undefined,
    });
  });
});

describe("parseRenotifyDays", () => {
  it("defaults to 3 when unset or invalid", () => {
    expect(parseRenotifyDays(undefined)).toBe(3);
    expect(parseRenotifyDays("not a number")).toBe(3);
    expect(parseRenotifyDays("-1")).toBe(3);
    expect(parseRenotifyDays("Infinity")).toBe(3);
  });

  it("accepts a positive override", () => {
    expect(parseRenotifyDays("5")).toBe(5);
  });
});

describe("conflictsTooBreaking", () => {
  it("draws the line above the file limit", () => {
    expect(conflictsTooBreaking(0)).toBe(false);
    expect(conflictsTooBreaking(MAX_CONFLICT_FILES)).toBe(false);
    expect(conflictsTooBreaking(MAX_CONFLICT_FILES + 1)).toBe(true);
  });
});

describe("hasConflictMarkers", () => {
  it("detects leftover git markers", () => {
    expect(hasConflictMarkers("<<<<<<< HEAD\nkeep\n=======\ntake\n>>>>>>> upstream/main\n")).toBe(
      true,
    );
    expect(hasConflictMarkers("||||||| base\n")).toBe(true);
    expect(hasConflictMarkers("<<<<<<<<<<<<<<<< HEAD\n")).toBe(true);
    expect(hasConflictMarkers("x\n>>>>>>> upstream/main\n")).toBe(true);
  });

  it("accepts ordinary content, including a setext underline and indented markers", () => {
    expect(hasConflictMarkers("Heading\n=======\n")).toBe(false);
    expect(hasConflictMarkers("  <<<<<<< indented is content\n")).toBe(false);
    expect(hasConflictMarkers("const answer = 42;\n")).toBe(false);
  });
});

describe("buildResolverPrompt", () => {
  const prompt = buildResolverPrompt({
    repo: "/repos/t3code",
    originMain: "abc123",
    upstreamMain: "def456",
    conflictFiles: ["src/a.ts", "src/b.ts"],
    forkCommits: ["1111111 fork one", "2222222 fork two"],
  });

  it("carries the conflict list, the fork commits and the resolution rule", () => {
    expect(prompt).toContain("- src/a.ts");
    expect(prompt).toContain("- src/b.ts");
    expect(prompt).toContain("1111111 fork one");
    expect(prompt).toContain(
      "Resolve every conflict, keeping each fork commit's behavior; upstream wins only where the fork has no intent of its own",
    );
    expect(prompt).toContain("/repos/t3code");
    expect(prompt).toContain("abc123");
    expect(prompt).toContain("def456");
  });

  it("states the decline contract and what the job verifies", () => {
    expect(prompt).toContain("RESOLVER-DECLINED:");
    expect(prompt).toContain("vp run typecheck");
    expect(prompt).toContain("git add");
  });
});

describe("resolverFailure", () => {
  const output = (text: string, cause = "clean") =>
    [
      JSON.stringify({ kind: "message", role: "assistant", text }),
      JSON.stringify({ kind: "done", cause, exitCode: 0 }),
    ].join("\n");
  it("requires an explicit preserved-behavior attestation and a clean terminal event", () => {
    expect(resolverFailure(output("RESOLVER-RESOLVED: kept fork behavior"))).toBeUndefined();
    for (const text of ["", "done", "RESOLVER-DECLINED: must drop shortcut hints"]) {
      expect(resolverFailure(output(text))).toBeDefined();
    }
    expect(resolverFailure(output("RESOLVER-RESOLVED: done", "awaiting-input"))).toBeDefined();
    expect(resolverFailure(output("RESOLVER-RESOLVED: done", "killed"))).toBeDefined();
    expect(resolverFailure("not JSON")).toBeDefined();
    expect(
      resolverFailure(
        JSON.stringify({ kind: "message", role: "assistant", text: "RESOLVER-RESOLVED: done" }),
      ),
    ).toBeDefined();
  });
});
