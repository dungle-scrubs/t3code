// oxlint-disable effecttsgo/node-builtin-import -- These tests drive real git in temporary repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { MODS, parseMergeTree, recordedProduction, syncMods } from "./fork-mods.ts";

describe("parseMergeTree", () => {
  it("reads a clean merge", () => {
    expect(parseMergeTree("abc123\0")).toEqual({ tree: "abc123", conflicts: [] });
  });

  it("reads each conflicted path once and ignores the messages after them", () => {
    expect(
      parseMergeTree(
        "abc123\0a.ts\0b.ts\0a.ts\0\x001\0a.ts\0CONFLICT (contents)\0Merge conflict\n\0",
      ),
    ).toEqual({ tree: "abc123", conflicts: ["a.ts", "b.ts"] });
  });
});

describe("recordedProduction", () => {
  it("reads the production commit a mod commit names", () => {
    const commit = "a".repeat(40);
    expect(recordedProduction(`Merge upstream\n\nProduction: ${commit}\n`)).toBe(commit);
    expect(recordedProduction("Merge upstream")).toBeUndefined();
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

describe("syncMods", () => {
  it("merges an upstream change that leaves the features' lines alone", () => {
    const f = fork();
    try {
      const night = f.night(lines({ 1: "UP" }), lines({ 1: "UP", 3: "A", 7: "B" }));
      const results = syncMods({
        ...night,
        repo: f.repo,
        mods,
        check: () => true,
        push: true,
        log: () => {},
      });
      expect(results.map((result) => [result.branch, result.status, result.inProduction])).toEqual([
        ["mod/a", "updated", true],
        ["mod/b", "updated", true],
      ]);
      f.git("fetch", "--quiet", "origin");
      expect(f.file("origin/mod/a")).toEqual(lines({ 1: "UP", 3: "A" }));
      expect(f.file("origin/mod/b")).toEqual(lines({ 1: "UP", 7: "B" }));
      expect(recordedProduction(f.git("log", "-1", "--format=%B", "origin/mod/a"))).toBe(
        night.production,
      );
      // A second run the same night has nothing left to do.
      expect(
        syncMods({
          ...night,
          repo: f.repo,
          mods,
          check: () => true,
          push: true,
          log: () => {},
        }).map((result) => result.status),
      ).toEqual(["current", "current"]);
    } finally {
      f.cleanup();
    }
  });

  it("settles a conflict the way production did, without the other feature", () => {
    const f = fork();
    try {
      // Upstream rewrites line 3, which mod/a changed; production keeps both intents.
      const night = f.night(lines({ 3: "UP" }), lines({ 3: "UP A", 7: "B" }));
      const results = syncMods({
        ...night,
        repo: f.repo,
        mods,
        check: () => true,
        push: false,
        log: () => {},
      });
      expect(results.map((result) => [result.branch, result.status])).toEqual([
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
      const results = syncMods({
        ...night,
        repo: f.repo,
        mods,
        check: () => true,
        push: true,
        log: () => {},
      });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "conflict" });
      f.git("fetch", "--quiet", "origin");
      expect(f.git("rev-parse", "origin/mod/a")).toBe(before);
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
      expect(results.map((result) => [result.branch, result.status])).toEqual([
        ["mod/a", "check-failed"],
        ["mod/b", "waiting"],
      ]);
      f.git("fetch", "--quiet", "origin");
      expect(f.git("rev-parse", "origin/mod/a")).toBe(before);
    } finally {
      f.cleanup();
    }
  });

  it("takes production's repair of a mod's own file when the plain merge fails its check", () => {
    const f = fork();
    try {
      // Upstream changes line 9, far from the feature. Production's merge also had to adjust the
      // feature's own line 3 for it.
      const night = f.night(lines({ 9: "UP" }), lines({ 3: "A2", 7: "B", 9: "UP" }));
      const results = syncMods({
        ...night,
        repo: f.repo,
        mods: [mods[0]!],
        check: (commit) => f.file(commit)[2] === "A2",
        push: false,
        log: () => {},
      });
      expect(results[0]).toMatchObject({ branch: "mod/a", status: "updated" });
      expect(f.file(results[0]!.commit!)).toEqual(lines({ 3: "A2", 9: "UP" }));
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
          repo: f.repo,
          upstream: f.git("rev-parse", "HEAD"),
          production: night.production,
          mods,
          check: () => true,
          push: false,
          log: () => {},
        }),
      ).toThrow(/does not hold upstream/);
    } finally {
      f.cleanup();
    }
  });
});
