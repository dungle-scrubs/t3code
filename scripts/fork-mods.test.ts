// oxlint-disable effecttsgo/node-builtin-import -- These tests drive real git in temporary repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { MODS, parseMergeTree, recordedProduction, syncMods } from "./fork-mods.ts";

describe("parseMergeTree", () => {
  it("reads a clean merge", () => {
    expect(parseMergeTree("abc123\0", false)).toEqual({
      tree: "abc123",
      conflicts: [],
      clean: true,
    });
  });

  it("reads each conflicted path once and ignores the messages after them", () => {
    expect(
      parseMergeTree(
        "abc123\0a.ts\0b.ts\0a.ts\0\x001\0a.ts\0CONFLICT (contents)\0Merge conflict\n\0",
        true,
      ),
    ).toEqual({ tree: "abc123", conflicts: ["a.ts", "b.ts"], clean: false });
  });

  it("reports a conflict git names no path for, without taking a message for a path", () => {
    expect(parseMergeTree("abc123\0\x001\0dir\0CONFLICT (rename)\0moved\n\0", true)).toEqual({
      tree: "abc123",
      conflicts: [],
      clean: false,
    });
  });
});

describe("recordedProduction", () => {
  const commit = "a".repeat(40);

  it("reads the production commit a mod commit names", () => {
    expect(recordedProduction(`Merge upstream\n\nProduction: ${commit}\n`)).toBe(commit);
    expect(recordedProduction("Merge upstream")).toBeUndefined();
  });

  it("ignores a hash outside the last paragraph and refuses two trailers", () => {
    expect(recordedProduction(`Production: ${commit}\n\nMore words.`)).toBeUndefined();
    expect(
      recordedProduction(`Merge\n\nProduction: ${commit}\nProduction: ${"b".repeat(40)}`),
    ).toBeUndefined();
  });
});

describe("MODS", () => {
  it("lists every mod after the mods it builds on", () => {
    const seen = new Set<string>();
    for (const mod of MODS) {
      expect(mod.needs.filter((need) => !seen.has(need))).toEqual([]);
      seen.add(mod.branch);
    }
  });
});

/** A nine-line file with the given lines changed. */
const lines = (changed: Record<number, string> = {}) =>
  Array.from({ length: 9 }, (_, index) => changed[index + 1] ?? `line ${index + 1}`);

/**
 * A fork in miniature. Upstream has one file of nine lines. The fork's
 * production branch holds two features, `mod/a` (changes line 3) and `mod/b`
 * (changes line 7), each also on its own branch, as the join commit leaves them.
 */
function fork() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-mods-"));
  const origin = NodePath.join(root, "origin.git");
  const repo = NodePath.join(root, "repo");
  const git = (cwd: string, ...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (lines: readonly string[], file = "app.ts") =>
    NodeFS.writeFileSync(NodePath.join(repo, file), `${lines.join("\n")}\n`);
  const commit = (message: string) => {
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "--message", message);
    return git(repo, "rev-parse", "HEAD");
  };
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "init", "--quiet", "--initial-branch=upstream", repo);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "remote", "add", "origin", origin);
  write(lines());
  const base = commit("upstream base");

  git(repo, "checkout", "--quiet", "-b", "production");
  write(lines({ 3: "A", 7: "B" }));
  const production = commit("production with both features");

  const branch = (name: string, lines: readonly string[]) => {
    git(repo, "checkout", "--quiet", "-B", name, base);
    write(lines);
    const tip = commit(`${name}\n\nProduction: ${production}`);
    git(repo, "push", "--quiet", "origin", `${tip}:refs/heads/${name}`);
    return tip;
  };
  branch("mod/a", lines({ 3: "A" }));
  branch("mod/b", lines({ 7: "B" }));
  git(repo, "fetch", "--quiet", "origin");

  return {
    repo,
    git: (...args: string[]) => git(repo, ...args),
    file: (ref: string, file = "app.ts") => git(repo, "show", `${ref}:${file}`).split("\n"),
    /** Commits the file's new content on a branch. */
    commitOn(name: string, content: readonly string[]) {
      git(repo, "checkout", "--quiet", name);
      write(content);
      return commit(`work on ${name}`);
    },
    /** Moves upstream on, and merges it into production with the given result. */
    night(upstreamLines: readonly string[], productionLines: readonly string[]) {
      git(repo, "checkout", "--quiet", "upstream");
      write(upstreamLines);
      const upstream = commit("upstream moves");
      git(repo, "checkout", "--quiet", "production");
      NodeChildProcess.spawnSync("git", ["merge", "--no-commit", upstream], { cwd: repo });
      write(productionLines);
      return { upstream, production: commit("merge upstream into production") };
    },
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

const mods = [
  { branch: "mod/a", needs: [] },
  { branch: "mod/b", needs: [] },
];
const quiet = { check: () => true, log: () => {} };
const statuses = (results: ReturnType<typeof syncMods>) =>
  results.map((result) => [result.branch, result.status]);

describe("syncMods", () => {
  it("merges an upstream change that leaves the features' lines alone", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      const before = f.git("rev-parse", "origin/mod/a");
      const run = () => syncMods({ ...night, ...quiet, repo: f.repo, mods, push: true });
      expect(statuses(run())).toEqual([
        ["mod/a", "updated"],
        ["mod/b", "updated"],
      ]);
      f.git("fetch", "--quiet", "origin");
      expect(f.file("origin/mod/a")).toEqual(lines({ 1: "UP", 3: "A" }));
      expect(f.file("origin/mod/b")).toEqual(lines({ 1: "UP", 7: "B" }));
      expect(recordedProduction(f.git("log", "-1", "--format=%B", "origin/mod/a"))).toBe(
        night.production,
      );
      // The pushed commit is a merge of the branch's old tip and the upstream commit.
      expect(f.git("rev-list", "--parents", "-1", "origin/mod/a").split(" ").slice(1)).toEqual([
        before,
        night.upstream,
      ]);
      // A second run the same night has nothing left to do.
      expect(run().map((result) => result.status)).toEqual(["current", "current"]);
    } finally {
      f.cleanup();
    }
  });

  it("settles a conflict the way production did, without the other feature", () => {
    const f = fork();
    try {
      // Upstream rewrites line 3, which mod/a changed; production keeps both intents.
      const night = f.night(lines({ 3: "UP" }), lines({ 3: "UP A", 7: "B" }));
      const results = syncMods({ ...night, ...quiet, repo: f.repo, mods, push: false });
      expect(statuses(results)).toEqual([
        ["mod/a", "updated"],
        ["mod/b", "updated"],
      ]);
      expect(f.file(results[0]!.commit!)).toEqual(lines({ 3: "UP A" }));
      expect(f.file(results[1]!.commit!)).toEqual(lines({ 3: "UP", 7: "B" }));
      expect(results[0]!.detail).toContain("app.ts");
    } finally {
      f.cleanup();
    }
  });

  it("leaves a branch alone when production's merge does not settle its conflict", () => {
    const f = fork();
    try {
      // Production's resolution rewrote the lines around both features at once, so it cannot be
      // replayed onto mod/a alone.
      const night = f.night(lines({ 3: "UP" }), [
        "line 1",
        "line 2",
        "UP A and B together",
        "line 8",
        "line 9",
      ]);
      const before = f.git("rev-parse", "origin/mod/a");
      const results = syncMods({ ...night, ...quiet, repo: f.repo, mods, push: true });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "conflict" });
      f.git("fetch", "--quiet", "origin");
      expect(f.git("rev-parse", "origin/mod/a")).toBe(before);
    } finally {
      f.cleanup();
    }
  });

  it("keeps upstream's other changes to a file it settles from production", () => {
    const f = fork();
    try {
      // Upstream rewrites both features' lines. Production keeps B's line 7 as it was; mod/a has
      // no B, so its line 7 must take upstream's.
      const night = f.night(lines({ 3: "UP", 7: "UP7" }), lines({ 3: "UP A", 7: "B" }));
      const results = syncMods({ ...night, ...quiet, repo: f.repo, mods: [mods[0]!], push: false });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "updated" });
      expect(f.file(results[0]!.commit!)).toEqual(lines({ 3: "UP A", 7: "UP7" }));
    } finally {
      f.cleanup();
    }
  });

  it("leaves a branch alone when production's merge also changed the file outside the conflict", () => {
    const f = fork();
    try {
      // The merge itself added a line for feature B at the end of the same file.
      const night = f.night(lines({ 3: "UP" }), [...lines({ 3: "UP A", 7: "B" }), "B extra"]);
      const results = syncMods({ ...night, ...quiet, repo: f.repo, mods: [mods[0]!], push: false });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "conflict" });
    } finally {
      f.cleanup();
    }
  });

  it("leaves a branch alone when the fork also changed the conflicted file since its last sync", () => {
    const f = fork();
    try {
      // New work on feature B lands on production in the same file, then upstream rewrites
      // mod/a's line. Production's history would carry B's new line into mod/a.
      f.commitOn("production", lines({ 3: "A", 7: "B", 9: "B again" }));
      const night = f.night(lines({ 3: "UP" }), lines({ 3: "UP A", 7: "B", 9: "B again" }));
      const results = syncMods({ ...night, ...quiet, repo: f.repo, mods: [mods[0]!], push: false });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "conflict" });
    } finally {
      f.cleanup();
    }
  });

  it("does not push a merge that fails its check, and holds back the mods built on it", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      const before = f.git("rev-parse", "origin/mod/a");
      const results = syncMods({
        ...night,
        repo: f.repo,
        mods: [mods[0]!, { branch: "mod/b", needs: ["mod/a"] }],
        check: () => false,
        push: true,
        log: () => {},
      });
      expect(statuses(results)).toEqual([
        ["mod/a", "check-failed"],
        ["mod/b", "waiting"],
      ]);
      f.git("fetch", "--quiet", "origin");
      expect(f.git("rev-parse", "origin/mod/a")).toBe(before);
    } finally {
      f.cleanup();
    }
  });

  it("merges the mod it builds on before upstream, keeping that mod's change", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      const results = syncMods({
        ...night,
        ...quiet,
        repo: f.repo,
        mods: [mods[0]!, { branch: "mod/b", needs: ["mod/a"] }],
        push: false,
      });
      expect(statuses(results)).toEqual([
        ["mod/a", "updated"],
        ["mod/b", "updated"],
      ]);
      expect(f.file(results[1]!.commit!)).toEqual(lines({ 1: "UP", 3: "A", 7: "B" }));
      expect(f.git("merge-base", "--is-ancestor", results[0]!.commit!, results[1]!.commit!)).toBe(
        "",
      );
    } finally {
      f.cleanup();
    }
  });

  it("starts no further mod once its time is up", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      // A mod needs more time than any deadline leaves.
      const results = syncMods({
        ...night,
        ...quiet,
        repo: f.repo,
        mods,
        push: false,
        deadline: Number.MAX_SAFE_INTEGER,
        modBudgetMs: Number.POSITIVE_INFINITY,
      });
      expect(results.map((result) => result.status)).toEqual(["waiting", "waiting"]);
    } finally {
      f.cleanup();
    }
  });

  it("refuses a production commit that does not hold the upstream commit", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      f.git("checkout", "--quiet", "upstream");
      NodeFS.writeFileSync(NodePath.join(f.repo, "later.ts"), "later\n");
      f.git("add", "--all");
      f.git("commit", "--quiet", "--message", "upstream moves again");
      expect(() =>
        syncMods({
          ...quiet,
          repo: f.repo,
          upstream: f.git("rev-parse", "HEAD"),
          production: night.production,
          mods,
          push: false,
        }),
      ).toThrow(/does not hold upstream/);
    } finally {
      f.cleanup();
    }
  });
});
