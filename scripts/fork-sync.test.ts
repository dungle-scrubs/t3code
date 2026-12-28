// oxlint-disable effecttsgo/node-builtin-import -- The staged-changes test drives real git in a temporary repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  DATABASE_PREFLIGHT_SCRIPT,
  handoffArgs,
  canHandOffMerge,
  rollout,
  INSTALL_SCRIPT,
  handoffKey,
  handoffTaken,
  buildPath,
  buildRepairPrompt,
  buildResolverPrompt,
  checkFailureExcerpt,
  conflictsTooBreaking,
  decideRehandoff,
  decideRepair,
  decideStaleLock,
  hasConflictMarkers,
  MAX_CONFLICT_FILES,
  MAX_REPAIR_FILES,
  parseRenotifyDays,
  repairRejection,
  resolverFailure,
  runResolver,
  removeUntracked,
  restoreTracked,
  STALE_LOCK_MS,
  stagedChanges,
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

  it("asks for the whole-repository typecheck, not one package's", () => {
    // 2026-12-09: the resolver typechecked apps/web only and missed an
    // apps/server literal that lacked a field the fork made required.
    expect(prompt).toContain("from the repository root");
    expect(prompt).toContain("fix every error the merge caused");
  });
});

describe("resolverFailure", () => {
  it("names an hcn failure by its class, whatever its message says", () => {
    const failure = (message: string) =>
      resolverFailure(JSON.stringify({ kind: "failure", class: "budget", message }))?.cause;
    expect(failure("usage limit; resets 9:15 am")).toBe("hcn-budget");
    expect(failure("usage limit; resets 9:42 am")).toBe("hcn-budget");
  });

  it("takes hcn's final verdict over an earlier failure event", () => {
    const output = [
      JSON.stringify({ kind: "failure", class: "task", message: "cancelled" }),
      JSON.stringify({
        kind: "done",
        cause: "timeout",
        failure: { class: "timeout", message: "run exceeded its wall-clock budget" },
      }),
    ].join("\n");
    expect(resolverFailure(output)?.cause).toBe("hcn-timeout");
    const declinedThenTimeout = [
      JSON.stringify({ kind: "failure", class: "task", message: "cancelled" }),
      JSON.stringify({ kind: "message", role: "assistant", text: "RESOLVER-DECLINED: no" }),
      JSON.stringify({
        kind: "done",
        cause: "timeout",
        failure: { class: "timeout", message: "x" },
      }),
    ].join("\n");
    expect(resolverFailure(declinedThenTimeout)?.cause).toBe("hcn-timeout");
  });

  const output = (text: string, cause = "clean") =>
    [
      JSON.stringify({ kind: "message", role: "assistant", text }),
      JSON.stringify({ kind: "done", cause, exitCode: 0 }),
    ].join("\n");
  const limited = {
    status: 1,
    stdout: JSON.stringify({
      kind: "done",
      cause: "limit",
      exitCode: 1,
      failure: { class: "rate-limit", message: "limit hit" },
    }),
  };

  it("falls back once to Astra within the original resolver budget", () => {
    const calls: string[] = [];
    runResolver("merge", "resolve", 3600, (step, prompt, seconds, route) => {
      expect([step, prompt]).toEqual(["merge", "resolve"]);
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(3600);
      calls.push(route.harness + "/" + route.model + "/" + route.effort);
      return calls.length === 1
        ? limited
        : { status: 0, stdout: output("RESOLVER-RESOLVED: kept fork behavior") };
    });
    expect(calls).toEqual(["claude/claude-opus-5-5/high", "codex/gpt-6.3-astra/medium"]);
  });

  it("propagates a second limit and never retries a decline", () => {
    let calls = 0;
    expect(() =>
      runResolver("typecheck", "repair", 300, () => {
        calls++;
        return limited;
      }),
    ).toThrow("limit hit");
    expect(calls).toBe(2);
    const decline = JSON.stringify({
      kind: "message",
      role: "assistant",
      text: "RESOLVER-DECLINED: unsafe",
    });
    expect(() =>
      runResolver("merge", "resolve", 300, () => {
        calls++;
        return { status: 1, stdout: decline + "\n" + limited.stdout };
      }),
    ).toThrow("RESOLVER-DECLINED");
    expect(calls).toBe(3);
  });

  it("requires an explicit preserved-behavior attestation and a clean terminal event", () => {
    expect(resolverFailure(output("RESOLVER-RESOLVED: kept fork behavior"))).toBeUndefined();
    for (const text of ["", "done", "RESOLVER-DECLINED: must drop shortcut hints"]) {
      expect(resolverFailure(output(text))).toBeDefined();
    }
    expect(resolverFailure(output("RESOLVER-RESOLVED: done", "awaiting-input"))).toBeDefined();
    expect(resolverFailure(output("RESOLVER-RESOLVED: done", "killed"))).toBeDefined();
    expect(resolverFailure("not JSON")).toBeDefined();
    expect(resolverFailure(output("RESOLVER-DECLINED: must drop shortcut hints"))?.cause).toBe(
      "declined",
    );
    expect(
      resolverFailure(
        JSON.stringify({ kind: "message", role: "assistant", text: "RESOLVER-RESOLVED: done" }),
      ),
    ).toBeDefined();
  });
});

describe("decideRepair", () => {
  const none: ReadonlySet<string> = new Set();

  it("repairs a typecheck or build that fails after tonight's merge", () => {
    expect(decideRepair({ step: "typecheck", merged: true, repaired: none })).toEqual({
      repair: true,
    });
    expect(decideRepair({ step: "build", merged: true, repaired: none })).toEqual({ repair: true });
  });

  it("repairs each step once, and a different step after it", () => {
    const repaired = new Set(["typecheck"]);
    const again = decideRepair({ step: "typecheck", merged: true, repaired });
    expect(again.repair).toBe(false);
    if (!again.repair) expect(again.reason).toContain("failed again after its repair");
    expect(decideRepair({ step: "build", merged: true, repaired })).toEqual({ repair: true });
  });

  it("leaves a failure alone when tonight's run merged nothing", () => {
    const decision = decideRepair({ step: "typecheck", merged: false, repaired: none });
    expect(decision.repair).toBe(false);
    if (!decision.repair) expect(decision.reason).toContain("did not cause the failure");
  });

  it("never repairs the steps a code change cannot fix", () => {
    for (const step of [
      "fetch",
      "checkout",
      "merge",
      "deps",
      "sign",
      "push",
      "install",
      "internal",
    ]) {
      expect(decideRepair({ step, merged: true, repaired: none }).repair).toBe(false);
    }
  });
});

describe("checkFailureExcerpt", () => {
  const suggestion =
    "src/errors.ts:123:66 - suggestion TS377141: Add `{ readonly brand: unique symbol }` as the second type argument.";

  it("keeps the error lines that thousands of suggestion lines would bury", () => {
    const output = [
      "src/ws.test.ts:2350:9 - error TS2322: Type 'string' is not assignable to type 'number'.",
      ...Array.from({ length: 2_000 }, () => suggestion),
      "Found 1 error in src/ws.test.ts:2350",
      "",
    ].join("\n");
    const excerpt = checkFailureExcerpt(output);
    expect(excerpt).toContain("Error lines:");
    expect(excerpt).toContain("error TS2322");
    expect(excerpt).toContain("Found 1 error in src/ws.test.ts:2350");
    expect(excerpt.length).toBeLessThanOrEqual(6_100);
  });

  it("does not take a suggestion or a class named for an error as an error line", () => {
    const excerpt = checkFailureExcerpt(
      [
        suggestion,
        "60 class GeneratorError extends Schema.TaggedError<GeneratorError>()(",
        "exit 2",
      ].join("\n"),
    );
    expect(excerpt.startsWith("Last lines:")).toBe(true);
    expect(excerpt).toContain("exit 2");
  });

  it("keeps a build's last lines within the limit", () => {
    const output = Array.from({ length: 500 }, (_, index) => `build line ${index}`).join("\n");
    const excerpt = checkFailureExcerpt(output, 400);
    expect(excerpt).toContain("build line 499");
    expect(excerpt).not.toContain("build line 100\n");
    expect(excerpt.length).toBeLessThanOrEqual(420);
  });
});

describe("repairRejection", () => {
  it("accepts a small change to code", () => {
    expect(
      repairRejection({
        files: ["apps/server/src/ws.test.ts"],
        addedLines: ["+            scopes: [],", "+            environmentId: undefined,"],
        binaryFiles: [],
      }),
    ).toBeUndefined();
  });

  it("rejects a repair that changed nothing or too much", () => {
    expect(repairRejection({ files: [], addedLines: [], binaryFiles: [] })).toContain(
      "changed nothing",
    );
    const atLimit = Array.from({ length: MAX_REPAIR_FILES }, (_, index) => `src/${index}.ts`);
    expect(repairRejection({ files: atLimit, addedLines: [], binaryFiles: [] })).toBeUndefined();
    expect(
      repairRejection({ files: [...atLimit, "src/more.ts"], addedLines: [], binaryFiles: [] }),
    ).toContain("too broad");
  });

  it("rejects a repair that silences the check instead of fixing the code", () => {
    for (const line of [
      "+    // @ts-expect-error upstream changed the layer's input",
      "+// @ts-ignore",
      "+// @ts-nocheck",
      "+  // eslint-disable-next-line @typescript-eslint/no-explicit-any",
      "+  // oxlint-disable-next-line no-explicit-any",
      "+// @effect-diagnostics missingReturnYieldStar:off",
      // Escape @ so the type checker does not read the fixture as a directive.
      "+// \x40effect-diagnostics-next-line nodeBuiltinImport:off",
    ]) {
      expect(
        repairRejection({ files: ["src/a.ts"], addedLines: [line], binaryFiles: [] }),
      ).toContain("silences a check");
    }
  });

  it("rejects a repair that edits the type checker's configuration", () => {
    for (const file of ["tsconfig.json", "apps/server/tsconfig.json", "tsconfig.base.json"]) {
      expect(
        repairRejection({ files: ["src/a.ts", file], addedLines: [], binaryFiles: [] }),
      ).toContain("type checker's configuration");
    }
    expect(
      repairRejection({ files: ["src/tsconfigReader.ts"], addedLines: [], binaryFiles: [] }),
    ).toBeUndefined();
  });

  it("rejects a repair that changes a file git cannot show as text", () => {
    expect(
      repairRejection({ files: ["src/a.ts"], addedLines: [], binaryFiles: ["src/a.ts"] }),
    ).toContain("cannot show as text");
  });
});

describe("stagedChanges", () => {
  const sh = (cwd: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };

  it("lists a renamed file's old path, binary files, new files and added lines", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-staged-"));
    try {
      sh(repo, "init", "--quiet", "--initial-branch=production");
      sh(repo, "config", "diff.renames", "copies");
      NodeFS.writeFileSync(
        NodePath.join(repo, "tsconfig.base.json"),
        '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n',
      );
      NodeFS.writeFileSync(NodePath.join(repo, "a.ts"), "export const a = 1;\n");
      sh(repo, "add", "--all");
      sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");

      sh(repo, "mv", "tsconfig.base.json", "compiler-options.json");
      NodeFS.writeFileSync(NodePath.join(repo, "a.ts"), "// @ts-nocheck\nexport const a = 1;\n");
      NodeFS.writeFileSync(NodePath.join(repo, "blob.ts"), Buffer.from([0, 1, 2, 0, 255]));
      NodeFS.writeFileSync(NodePath.join(repo, "new.ts"), "export const b = 2;\n");
      sh(repo, "add", "--all");

      const staged = stagedChanges(repo);
      expect([...staged.files].toSorted()).toEqual([
        "a.ts",
        "blob.ts",
        "compiler-options.json",
        "new.ts",
        "tsconfig.base.json",
      ]);
      expect(staged.binaryFiles).toEqual(["blob.ts"]);
      expect(staged.addedLines).toContain("+// @ts-nocheck");
      expect(staged.addedLines).toContain("+export const b = 2;");
      expect(repairRejection(staged)).toContain("tsconfig.base.json");
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("restoreTracked", () => {
  const sh = (cwd: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };

  it("puts back a rewritten tracked file, names it, and leaves untracked files", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-restore-"));
    try {
      sh(repo, "init", "--quiet", "--initial-branch=production");
      NodeFS.mkdirSync(NodePath.join(repo, "src"));
      NodeFS.writeFileSync(NodePath.join(repo, "src/styles.generated.ts"), "old\n");
      NodeFS.writeFileSync(NodePath.join(repo, "a.ts"), "export const a = 1;\n");
      sh(repo, "add", "--all");
      sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");

      expect(restoreTracked(repo)).toEqual([]);

      NodeFS.writeFileSync(NodePath.join(repo, "src/styles.generated.ts"), "rebuilt\n");
      NodeFS.writeFileSync(NodePath.join(repo, "notes.txt"), "kept\n");
      expect(restoreTracked(repo)).toEqual(["src/styles.generated.ts"]);
      expect(NodeFS.readFileSync(NodePath.join(repo, "src/styles.generated.ts"), "utf8")).toBe(
        "old\n",
      );
      expect(NodeFS.existsSync(NodePath.join(repo, "notes.txt"))).toBe(true);
      expect(sh(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");

      // A file the build staged is not in HEAD: it leaves the index and the folder.
      NodeFS.writeFileSync(NodePath.join(repo, "src/new.generated.ts"), "new\n");
      sh(repo, "add", "src/new.generated.ts");
      NodeFS.rmSync(NodePath.join(repo, "a.ts"));
      expect(restoreTracked(repo)).toEqual(["a.ts", "src/new.generated.ts"]);
      expect(NodeFS.existsSync(NodePath.join(repo, "src/new.generated.ts"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(repo, "a.ts"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(repo, "notes.txt"))).toBe(true);
      expect(sh(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");

      // A folder in a tracked file's place goes, with what it holds.
      NodeFS.rmSync(NodePath.join(repo, "a.ts"));
      NodeFS.mkdirSync(NodePath.join(repo, "a.ts"));
      NodeFS.writeFileSync(NodePath.join(repo, "a.ts/output.json"), "{}\n");
      expect(restoreTracked(repo)).toEqual(["a.ts"]);
      expect(NodeFS.statSync(NodePath.join(repo, "a.ts")).isFile()).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(repo, "notes.txt"))).toBe(true);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("removeUntracked", () => {
  const sh = (cwd: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };

  it("removes new files and nested repositories and keeps ignored and tracked files", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-untracked-"));
    const exists = (path: string) => NodeFS.existsSync(NodePath.join(repo, path));
    try {
      sh(repo, "init", "--quiet", "--initial-branch=production");
      sh(repo, "config", "status.showUntrackedFiles", "no");
      NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), "node_modules/\ndist/\n");
      NodeFS.writeFileSync(NodePath.join(repo, "a.ts"), "export const a = 1;\n");
      sh(repo, "add", "--all");
      sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "base");

      NodeFS.mkdirSync(NodePath.join(repo, "node_modules/pkg"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, "node_modules/pkg/index.js"), "");
      NodeFS.writeFileSync(NodePath.join(repo, "repair-notes.txt"), "notes\n");
      NodeFS.mkdirSync(NodePath.join(repo, "scratch/repro"), { recursive: true });
      sh(NodePath.join(repo, "scratch/repro"), "init", "--quiet");
      NodeFS.mkdirSync(NodePath.join(repo, "moved/dist"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, "moved/dist/out.js"), "");
      NodeFS.writeFileSync(NodePath.join(repo, "moved/repro.ts"), "");
      NodeFS.mkdirSync(NodePath.join(repo, "repro"));
      NodeFS.writeFileSync(NodePath.join(repo, "repro/.gitignore"), "/generated.txt\n");
      NodeFS.writeFileSync(NodePath.join(repo, "repro/generated.txt"), "");

      const removed = removeUntracked(repo);
      for (const path of ["moved/repro.ts", "repair-notes.txt", "scratch/"])
        expect(removed).toContain(path);
      expect(exists("repro")).toBe(false);
      expect(exists("scratch")).toBe(false);
      expect(exists("repair-notes.txt")).toBe(false);
      expect(exists("moved/repro.ts")).toBe(false);
      expect(exists("moved/dist/out.js")).toBe(true);
      expect(exists("node_modules/pkg/index.js")).toBe(true);
      expect(exists("a.ts")).toBe(true);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("buildRepairPrompt", () => {
  const prompt = buildRepairPrompt({
    repo: "/repos/t3code",
    step: "typecheck",
    command: "node_modules/.bin/vp run typecheck",
    mergeCommit: "merge789",
    originMain: "abc123",
    upstreamMain: "def456",
    forkCommits: ["1111111 fork one", "2222222 fork two"],
    failure: "Found 1 error in src/ws.test.ts:2350",
  });

  it("carries the failed step, the commits and what the step printed", () => {
    expect(prompt).toContain("The typecheck step then failed");
    expect(prompt).toContain("node_modules/.bin/vp run typecheck");
    expect(prompt).toContain("merge789");
    expect(prompt).toContain("abc123");
    expect(prompt).toContain("def456");
    expect(prompt).toContain("1111111 fork one");
    expect(prompt).toContain("Found 1 error in src/ws.test.ts:2350");
  });

  it("forbids silencing the check and states the decline contract", () => {
    expect(prompt).toContain("Do not silence the check");
    expect(prompt).toContain("@ts-expect-error");
    expect(prompt).toContain("keeping each fork commit's behavior");
    expect(prompt).toContain("RESOLVER-DECLINED:");
    expect(prompt).toContain("RESOLVER-RESOLVED:");
    expect(prompt).toContain(`more than ${MAX_REPAIR_FILES} files`);
  });
});

describe("handoffKey", () => {
  it("keeps a failure without a resolver cause on its step and commit", () => {
    expect(handoffKey("merge", "abc", undefined)).toBe("merge:abc");
  });

  it("tells a different kind of resolver failure at the same commit apart", () => {
    expect(handoffKey("merge", "abc", "hcn-auth")).toBe("merge:abc:hcn-auth");
    expect(handoffKey("merge", "abc", "hcn-timeout")).not.toBe(
      handoffKey("merge", "abc", "hcn-auth"),
    );
  });
});

describe("the handoff to graybox", () => {
  it("passes no subcommand, since the wrapper supplies it, and keys the failure itself", () => {
    expect(
      handoffArgs({ project: "/repo", step: "merge", key: "merge:abc", contains: "def" }),
    ).toEqual([
      "--project",
      "/repo",
      "--title",
      "Fork sync stopped: merge",
      "--key",
      "merge:abc",
      "--push",
      "origin/main",
      "--contains",
      "def",
    ]);
    expect(
      handoffArgs({
        project: "/repo",
        step: "install",
        key: "install:abc:pro",
        contains: undefined,
      }),
    ).toEqual([
      "--project",
      "/repo",
      "--title",
      "Fork sync stopped: install",
      "--key",
      "install:abc:pro",
    ]);
  });

  it("counts exit 0 as recorded, 3 as covered by the same open handoff, anything else as not taken", () => {
    expect(handoffTaken(0)).toBe("recorded");
    expect(handoffTaken(3)).toBe("covered");
    expect(handoffTaken(1)).toBe("failed");
    expect(handoffTaken(2)).toBe("failed");
    expect(handoffTaken(null)).toBe("failed");
  });
});

describe("desktop database preflight", () => {
  it.each([
    ['{"status":"ready","version":"0.1.17","launcherProtocol":4}', 0, ""],
    [
      '{"status":"blocked","version":"0.1.17","launcherProtocol":4,"reason":"fork migration collision"}',
      0,
      "database-incompatible",
    ],
    ['{"status":"ready","launcherProtocol":4}', 0, "database-incompatible"],
    ['{"status":"ready","version":"0.1.17","launcherProtocol":3}', 0, "database-incompatible"],
    ["not-json", 0, "database-incompatible"],
    ["", 7, "database-preflight-failed"],
    ["", 0, "database-missing"],
  ])("checks the staged backend before touching the installed app: %s", (output, code, failure) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-preflight-"));
    try {
      const home = NodePath.join(root, "custom home");
      NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
      if (failure !== "database-missing")
        NodeFS.writeFileSync(NodePath.join(home, "userdata/statev2.sqlite"), "");
      const newApp = NodePath.join(root, "new.app");
      const executable = NodePath.join(newApp, "Contents/MacOS/T3 Code (Beta)");
      NodeFS.mkdirSync(NodePath.dirname(executable), { recursive: true });
      NodeFS.writeFileSync(
        executable,
        `#!/bin/bash
if [[ "$1" = "-e" ]]; then exec "${process.execPath}" "$@"; fi
[[ "$ELECTRON_RUN_AS_NODE" = 1 && "$1" = "$new/Contents/Resources/app.asar/apps/server/dist/bin.mjs" &&
   "$2" = __service-preflight && "$3" = --database-path && "$4" = "$T3CODE_HOME/userdata/statev2.sqlite" &&
   "$5" = --launcher-protocol && "$6" = 4 ]] || exit 2
printf '%s\\n' '${output}'
exit ${code}
`,
        { mode: 0o755 },
      );
      // Run only the signed-candidate checks. Never execute the real install or quit commands.
      const start = INSTALL_SCRIPT.indexOf("codesign --verify");
      const end = INSTALL_SCRIPT.indexOf("stop_app() {");
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      expect(INSTALL_SCRIPT.indexOf("osascript")).toBeGreaterThan(end);
      const check =
        INSTALL_SCRIPT.slice(
          INSTALL_SCRIPT.indexOf('profile="'),
          INSTALL_SCRIPT.indexOf("healthy() {"),
        ) + INSTALL_SCRIPT.slice(start, end);
      const result = NodeChildProcess.spawnSync(
        "/bin/bash",
        [
          "-c",
          'codesign() { echo "Authority=test" >&2; }\nidentity=test\n' +
            check +
            "\necho PREFLIGHT_PASSED",
        ],
        {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: root, new: newApp, staged: root, T3CODE_HOME: home },
          timeout: 5_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(failure ? 1 : 0);
      expect(result.stdout.trim()).toBe(failure ? `INSTALL_RESULT ${failure}` : "PREFLIGHT_PASSED");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("signed fork rollout", () => {
  it("falls back to Mini, retries skipped Macs and stops if the first reachable Mac fails", () => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollout-"));
    try {
      const attempt = (air: string, pro: string) =>
        rollout(
          "fallback",
          state,
          () => {},
          (machine) => (machine === "air" ? air : machine === "pro" ? pro : "installed"),
        );
      expect(attempt("unreachable", "unreachable")).toEqual({
        air: "unreachable",
        pro: "unreachable",
        mini: "installed",
      });
      expect(attempt("installed", "unreachable")).toEqual({
        air: "installed",
        pro: "unreachable",
        mini: "installed",
      });
      for (const pro of [
        "no-result (exit 255)",
        "prepare-failed",
        "copy-failed",
        "busy",
        "rolled-back",
      ]) {
        expect(attempt("unreachable", pro)).toEqual({ air: "unreachable", pro });
      }
      expect(() => attempt("installed", "installed")).toThrow("previously rejected");
    } finally {
      NodeFS.rmSync(state, { recursive: true, force: true });
    }
  });

  it("verifies reachable Macs in order and stops on failed upgrades", () => {
    const state = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollout-"));
    try {
      const calls: string[] = [];
      const trial = () => {
        calls.push("trial");
      };
      const attempt = (air: string) =>
        rollout("a", state, trial, (machine) => {
          calls.push(machine);
          return machine === "air" ? air : "installed";
        });
      for (const condition of ["missing-installation", "already-unhealthy", "no-result (exit 1)"]) {
        expect(
          rollout(
            "transient",
            state,
            () => {},
            () => condition,
          ),
        ).toEqual({ air: condition });
      }
      const stages: string[] = [];
      rollout(
        "safe",
        state,
        () => {
          stages.push("trial");
        },
        (machine) => {
          stages.push(machine);
          return "installed";
        },
        () => {
          stages.push("publish");
          return true;
        },
      );
      expect(stages).toEqual(["trial", "publish", "air", "pro", "mini"]);
      const targeted: string[] = [];
      const pro = rollout(
        "targeted",
        state,
        () => targeted.push("trial"),
        (machine) => {
          targeted.push(machine);
          return "installed";
        },
        () => true,
        "pro",
      );
      expect(targeted).toEqual(["trial", "pro"]);
      expect(pro).toEqual({ pro: "installed" });
      expect(attempt("app-closed")).toEqual({ air: "app-closed" });
      expect(attempt("unreachable")).toEqual({
        air: "unreachable",
        pro: "installed",
        mini: "installed",
      });
      expect(attempt("already")).toEqual({ air: "already", pro: "installed", mini: "installed" });
      expect(attempt("rolled-back")).toEqual({ air: "rolled-back" });
      expect(() => attempt("installed")).toThrow("previously rejected");
      expect(calls).toEqual([
        "trial",
        "air",
        "trial",
        "air",
        "pro",
        "mini",
        "trial",
        "air",
        "pro",
        "mini",
        "trial",
        "air",
      ]);
      expect(() =>
        rollout(
          "b",
          state,
          () => {
            throw new Error("trial failed");
          },
          () => "installed",
        ),
      ).toThrow("trial failed");
      for (const commit of ["b", "68216e51eaa9d95ee726d07bc120eeae64d1c844"]) {
        expect(() =>
          rollout(
            commit,
            state,
            () => {
              throw new Error("unexpected retry");
            },
            () => "installed",
          ),
        ).toThrow("previously rejected");
      }
    } finally {
      NodeFS.rmSync(state, { recursive: true, force: true });
    }
  });

  it("never hands an urgent build failure to an upstream merge resolver", () => {
    expect(canHandOffMerge("build", "skipped", true)).toBe(false);
    expect(canHandOffMerge("build", "abc", false)).toBe(true);
  });

  const installCases = [
    "dead-backend",
    "hangup",
    "ready",
    "backup-failed",
    "database-incompatible",
    "busy",
    "busy-db",
    "busy-server",
    "left-backend",
    "busy-backend",
    "busy-reused",
    "tool-daemon",
    "tool-daemon-backup-failed",
  ];
  it.each(installCases)("runs the installer against disposable files: %s", (mode) => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-rollback-"));
    try {
      const app = NodePath.join(home, "test.app");
      const data = NodePath.join(home, ".t3/userdata");
      const root = NodePath.join(home, ".local/share/t3-updates");
      for (const dir of [app, data, root]) NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(app, "version"), "old");
      NodeFS.writeFileSync(NodePath.join(root, "installed-commit"), "old\n");
      NodeFS.writeFileSync(NodePath.join(data, "statev2.sqlite"), "original");
      NodeFS.writeFileSync(NodePath.join(data, "statev2.sqlite-wal"), "pending");
      const script = INSTALL_SCRIPT.replace(
        'app="/Applications/T3 Code (Beta).app"',
        'app="$HOME/test.app"',
      )
        .replace(
          DATABASE_PREFLIGHT_SCRIPT,
          'if [ "$mode" = database-incompatible ]; then fail database-incompatible; fi',
        )
        .replace(
          'env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/open --env "T3CODE_HOME=$profile"',
          "open",
        )
        .replace(
          "fail() {",
          () => String.raw`
ditto() { mkdir "$staged/T3 Code (Beta).app"; echo candidate > "$staged/T3 Code (Beta).app/version"; }
codesign() { echo "Authority=test" >&2; }
mv() {
  command mv "$@" || return 1
  if [ "$mode" = hangup ] && [ "$2" = "$saved" ]; then kill -HUP $$; fi
}
stat() { echo 1; }
ps() {
  if [ "$mode" = busy ]; then
    if [ "$2" = pid=,args= ]; then printf '123 '; fi
    echo "$app/Contents/Frameworks/Helper"
  elif [ "$mode" = busy-server ]; then
    if [ "$2" = pid=,args= ]; then printf '123 '; fi
    echo "$app/Contents/MacOS/T3 Code (Beta)"
  elif [ "$mode" = left-backend ]; then
    # Its window is gone and launchd is its parent. It shrugs off SIGTERM, as one stuck in its
    # own shutdown does, and goes on SIGKILL.
    if grep -q -- -KILL "$HOME/signals" 2>/dev/null; then return 0; fi
    case "$2" in
      pid=,args=) printf '123 ' ;;
      pid=,ppid=,args=) printf '123 1 ' ;;
      ppid=,lstart=,args=) printf '1 Sun Dec 27 14:09:14 2026 ' ;;
    esac
    echo "$app/Contents/MacOS/T3 Code (Beta) --require $app/Contents/Resources/app.asar/main.js"
  elif [ "$mode" = busy-reused ]; then
    # Listed as a leftover, but its pid now belongs to a window's backend: never signalled.
    case "$2" in
      pid=,args=) printf '123 ' ;;
      pid=,ppid=,args=) printf '123 1 ' ;;
      ppid=,lstart=,args=) printf '456 Sun Dec 27 14:39:22 2026 ' ;;
    esac
    echo "$app/Contents/MacOS/T3 Code (Beta) --require $app/Contents/Resources/app.asar/main.js"
  elif [ "$mode" = busy-backend ]; then
    # A backend another window owns: never signalled.
    case "$2" in
      pid=,args=) printf '123 ' ;;
      pid=,ppid=,args=) printf '123 456 ' ;;
      ppid=,lstart=,args=) printf '456 Sun Dec 27 14:09:14 2026 ' ;;
    esac
    echo "$app/Contents/MacOS/T3 Code (Beta) --require $app/Contents/Resources/app.asar/main.js"
  elif [[ "$mode" = tool-daemon* ]]; then
    if [ "$2" = pid=,args= ]; then printf '123 '; fi
    # comm shows the executable alone, as ps does for a script run on the app's binary.
    if [ "$2" = comm= ]; then echo "$app/Contents/MacOS/T3 Code (Beta)"; return; fi
    echo "$app/Contents/MacOS/T3 Code (Beta) $HOME/.t3/tools/agent-device/daemon.js"
  fi
}
lsof() {
  if [ "$mode" = busy-db ]; then return 0; fi
  if [ "$mode" = left-backend ]; then grep -q -- -KILL "$HOME/signals" 2>/dev/null && return 1; return 0; fi
  if [ "$mode" = busy ] && [ ! -f "$HOME/released" ]; then touch "$HOME/released"; return 0; fi
  return 1
}
osascript() { touch "$HOME/quit"; }
kill() {
  if [ "$1" = -HUP ]; then builtin kill "$@"; return; fi
  echo "$*" >> "$HOME/signals"
}

cp() { if [[ "$mode" = *backup-failed ]]; then return 1; fi; if [ "$1" = -cp ]; then shift; fi; command cp "$@"; }
open() {
  if [[ "$mode" = busy-* ]]; then echo opened >> "$HOME/opened"; return 0; fi
  if [ "$mode" = tool-daemon-backup-failed ]; then echo opened >> "$HOME/opened"; fi
  if [ "$mode" = busy ]; then
    [ -f "$HOME/released" ] || return 1
    echo opened >> "$HOME/opened"
  fi
  if grep -q candidate "$app/version"; then
    echo migrated > "$db"; echo changed > "$db-wal"; echo new > "$db-shm"
  fi
}
gui_running_at() { [ ! -f "$HOME/quit" ]; }
sleep() { SECONDS=$((SECONDS + $1)); }
healthy() {
  if [[ "$mode" = busy-* ]]; then [ -f "$HOME/opened" ] || return 1; fi
  if [ "$mode" = busy ] || [ "$mode" = tool-daemon-backup-failed ]; then
    [ -f "$HOME/opened" ] || return 1
    touch "$HOME/verified"
  fi
  if [ "$mode" = left-backend ]; then grep -q -- -KILL "$HOME/signals" || return 1; fi
  [ "$mode" = ready ] || [ "$mode" = tool-daemon ] || [ "$mode" = left-backend ] ||
    grep -q old "$app/version"
}
fail() {`,
        )
        .replace("SECONDS + 120", "SECONDS + 1");
      expect(script).not.toContain("/Applications/");
      expect(script).not.toContain("/usr/bin/open");
      const result = NodeChildProcess.spawnSync(
        "/bin/bash",
        ["-s", "--", "new", "unused", "test"],
        {
          input: script,
          env: { HOME: home, PATH: "/usr/bin:/bin", mode },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(NodeFS.existsSync(NodePath.join(home, "quit"))).toBe(mode !== "database-incompatible");
      // A device tool on the app's executable outlives the app and must not block the install.
      const ok = mode === "ready" || mode === "tool-daemon" || mode === "left-backend";
      expect(result.stdout.trim()).toBe(
        "INSTALL_RESULT " +
          (ok
            ? "installed"
            : mode === "dead-backend" || mode === "hangup"
              ? "rolled-back"
              : mode.startsWith("busy-")
                ? "busy"
                : mode === "tool-daemon-backup-failed"
                  ? "backup-failed"
                  : mode),
      );
      // Whatever outlives the quit, the old app opens again rather than staying closed.
      if (mode.startsWith("busy-")) {
        expect(NodeFS.readFileSync(NodePath.join(home, "opened"), "utf8").trim()).toBe("opened");
      }
      const read = (file: string) => NodeFS.readFileSync(file, "utf8").trim();
      const signals = NodePath.join(home, "signals");
      // A backend the window left behind gets SIGTERM, then SIGKILL; a device tool is never signalled.
      if (mode === "left-backend") expect(read(signals)).toBe("-TERM 123\n-KILL 123");
      if (mode.startsWith("tool-daemon") || mode.startsWith("busy")) {
        expect(NodeFS.existsSync(signals)).toBe(false);
      }
      if (mode === "busy" || mode === "tool-daemon-backup-failed") {
        expect(read(NodePath.join(home, "opened"))).toBe("opened");
        expect(NodeFS.existsSync(NodePath.join(home, "verified"))).toBe(true);
      }
      if (ok) {
        const backup = NodePath.join(root, "verified-previous");
        expect(read(NodePath.join(backup, "T3 Code (Beta).app/version"))).toBe("old");
        expect(read(NodePath.join(backup, "statev2.sqlite"))).toBe("original");
      }
      expect(read(NodePath.join(app, "version"))).toBe(ok ? "candidate" : "old");
      expect(read(NodePath.join(root, "installed-commit"))).toBe(ok ? "new" : "old");
      expect(read(NodePath.join(data, "statev2.sqlite"))).toBe(ok ? "migrated" : "original");
      expect(read(NodePath.join(data, "statev2.sqlite-wal"))).toBe(ok ? "changed" : "pending");
      expect(NodeFS.existsSync(NodePath.join(data, "statev2.sqlite-shm"))).toBe(ok);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("buildPath", () => {
  it("adds an existing cargo bin directory after the launcher's PATH, once", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-cargo-"));
    try {
      const repo = NodePath.join(root, "repo");
      const home = NodePath.join(root, "home");
      const cargoHome = NodePath.join(root, "cargo-home");
      const homeCargoBin = NodePath.join(home, ".cargo", "bin");
      const cargoHomeBin = NodePath.join(cargoHome, "bin");
      NodeFS.mkdirSync(homeCargoBin, { recursive: true });
      NodeFS.mkdirSync(cargoHomeBin, { recursive: true });
      const repoBin = NodePath.join(repo, "node_modules/.bin");
      const launcher = ["/usr/bin", "/bin"].join(NodePath.delimiter);
      const split = (path: string) => path.split(NodePath.delimiter);

      expect(split(buildPath(repo, { PATH: launcher, HOME: home }))).toEqual([
        repoBin,
        "/usr/bin",
        "/bin",
        homeCargoBin,
      ]);
      expect(split(buildPath(repo, { PATH: launcher, HOME: home, CARGO_HOME: cargoHome }))).toEqual(
        [repoBin, "/usr/bin", "/bin", cargoHomeBin],
      );

      const already = [homeCargoBin, "/usr/bin"].join(NodePath.delimiter);
      expect(split(buildPath(repo, { PATH: already, HOME: home }))).toEqual([
        repoBin,
        homeCargoBin,
        "/usr/bin",
      ]);

      const missing = NodePath.join(root, "no-cargo");
      expect(split(buildPath(repo, { PATH: launcher, HOME: missing }))).toEqual([
        repoBin,
        "/usr/bin",
        "/bin",
      ]);
      expect(split(buildPath(repo, { PATH: launcher, HOME: home, CARGO_HOME: missing }))).toEqual([
        repoBin,
        "/usr/bin",
        "/bin",
      ]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
