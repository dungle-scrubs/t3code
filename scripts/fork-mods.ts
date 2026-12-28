// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/extends-native-error -- This standalone job calls git directly, timestamps console output and reports git failures with native errors.
// Keeps the fork's mod/* branches current. Each branch holds one of the fork's
// features on its own, on top of upstream, so it can be shared without the rest
// (MODS.md). Production already contains every one of them and is merged and
// installed by fork-sync.ts; this step runs after that has succeeded and never
// changes production or a machine. A branch it cannot bring up to date stays
// where it was, and the next run tries again.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface Mod {
  readonly branch: string;
  /** Mod branches this one is built on. */
  readonly needs: readonly string[];
}

/** In dependency order: a mod comes after every mod it builds on. */
export const MODS: readonly Mod[] = [
  { branch: "mod/keyboard-hints", needs: [] },
  { branch: "mod/browser-tab-restore", needs: [] },
  { branch: "mod/cite-attachments", needs: [] },
  { branch: "mod/thread-purpose", needs: [] },
  { branch: "mod/awaited-work", needs: [] },
  { branch: "mod/pr-watch", needs: ["mod/awaited-work"] },
  { branch: "mod/sidebar-shelves", needs: ["mod/awaited-work"] },
  { branch: "mod/composer-status", needs: ["mod/thread-purpose", "mod/pr-watch"] },
  { branch: "mod/group-chat", needs: ["mod/thread-purpose"] },
];

export interface MergedTree {
  readonly tree: string;
  readonly conflicts: readonly string[];
}

/** Reads `git merge-tree --write-tree --name-only -z`: the tree, then the conflicted paths. */
export function parseMergeTree(stdout: string): MergedTree {
  const [head, rest] = splitOnce(stdout, "\0");
  // An empty field ends the conflicted paths; messages follow it.
  const [names] = splitOnce(rest, "\0\0");
  return { tree: head.trim(), conflicts: [...new Set(names.split("\0").filter(Boolean))] };
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return at === -1 ? [text, ""] : [text.slice(0, at), text.slice(at + separator.length)];
}

const PRODUCTION_TRAILER = /^Production: ([0-9a-f]{40})$/m;

/** The production commit a mod commit was last brought up to date with. */
export function recordedProduction(message: string): string | undefined {
  return PRODUCTION_TRAILER.exec(message)?.[1];
}

export type ModStatus =
  /** Already holds upstream and the mods it builds on. */
  | "current"
  | "updated"
  /** A mod it builds on was not brought up to date, so this one waits. */
  | "waiting"
  /** A file conflicts with upstream, and production's own merge does not settle it for this mod. */
  | "conflict"
  /** Merged, but the result does not typecheck. */
  | "check-failed"
  | "error";

export interface ModResult {
  readonly branch: string;
  readonly status: ModStatus;
  readonly commit?: string;
  readonly detail?: string;
  /** False when merging the mod into production would change production. */
  readonly inProduction?: boolean;
}

export interface SyncInput {
  readonly repo: string;
  /** The upstream commit production holds. */
  readonly upstream: string;
  /** Production after its own merge with that upstream commit. */
  readonly production: string;
  readonly mods?: readonly Mod[];
  /** Where the remote's mod branches are fetched to, and pushed from. */
  readonly remote?: string;
  /** Typechecks one commit; false or a thrown error rejects it. */
  readonly check: (commit: string) => boolean;
  readonly push: boolean;
  readonly log: (line: string) => void;
}

class GitFailed extends Error {}

function gitIn(repo: string) {
  return (args: readonly string[], options: { allow?: readonly number[]; env?: object } = {}) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 10 * 60_000,
      killSignal: "SIGKILL",
      env: { ...process.env, ...options.env },
    });
    const status = result.status ?? 1;
    if (status !== 0 && !options.allow?.includes(status))
      throw new GitFailed(
        `git ${args.join(" ")}: ${result.error ? String(result.error) : `exited ${String(status)}`}\n${result.stderr ?? ""}`,
      );
    return { status, stdout: result.stdout ?? "" };
  };
}

type Git = ReturnType<typeof gitIn>;

const isAncestor = (git: Git, ancestor: string, commit: string) =>
  git(["merge-base", "--is-ancestor", ancestor, commit], { allow: [1] }).status === 0;

function mergeTree(git: Git, ours: string, theirs: string, base?: string): MergedTree {
  const args = ["merge-tree", "--write-tree", "--name-only", "-z"];
  if (base !== undefined) args.push(`--merge-base=${base}`);
  return parseMergeTree(git([...args, ours, theirs], { allow: [1] }).stdout);
}

/**
 * A copy of `tree` with each path taken from `from` instead: its file there, or
 * no file when `from` has none.
 */
function treeWith(git: Git, repo: string, tree: string, from: string, paths: readonly string[]) {
  const index = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-mods-")),
    "index",
  );
  const env = { GIT_INDEX_FILE: index };
  try {
    git(["read-tree", tree], { env });
    for (const path of paths) {
      const entry = git(["ls-tree", "-z", from, "--", path]).stdout.split("\0")[0] ?? "";
      const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(entry);
      git(["update-index", "--force-remove", "--", path], { env });
      if (match)
        git(["update-index", "--add", "--cacheinfo", `${match[1]},${match[2]},${path}`], { env });
    }
    return git(["write-tree"], { env }).stdout.trim();
  } finally {
    NodeFS.rmSync(NodePath.dirname(index), { recursive: true, force: true });
  }
}

const filesChanged = (git: Git, from: string, to: string) =>
  git(["diff", "--name-only", "--no-renames", "-z", from, to]).stdout.split("\0").filter(Boolean);

/**
 * Merges `theirs` into `ours`. Where a file conflicts, production has already
 * merged the same upstream change into the same feature, so the mod takes what
 * production's history since `productionBase` did to that file. A file that
 * conflicts both ways is left unresolved.
 */
function mergeUsingProduction(
  git: Git,
  repo: string,
  input: { ours: string; theirs: string; production: string; productionBase: string },
): { tree: string; fromProduction: readonly string[]; unresolved: readonly string[] } {
  const plain = mergeTree(git, input.ours, input.theirs);
  if (plain.conflicts.length === 0) return { tree: plain.tree, fromProduction: [], unresolved: [] };
  const replayed = mergeTree(git, input.ours, input.production, input.productionBase);
  const settled = new Set(replayed.conflicts);
  const fromProduction = plain.conflicts.filter((path) => !settled.has(path));
  const unresolved = plain.conflicts.filter((path) => settled.has(path));
  return {
    tree:
      unresolved.length > 0
        ? plain.tree
        : treeWith(git, repo, plain.tree, replayed.tree, fromProduction),
    fromProduction,
    unresolved,
  };
}

function commitTree(git: Git, tree: string, parents: readonly string[], message: string) {
  return git([
    "commit-tree",
    tree,
    ...parents.flatMap((parent) => ["-p", parent]),
    "-m",
    message,
  ]).stdout.trim();
}

/** Brings every mod branch up to `upstream`, in order, and pushes the ones that pass. */
export function syncMods(input: SyncInput): ModResult[] {
  const git = gitIn(input.repo);
  const remote = input.remote ?? "origin";
  const mods = input.mods ?? MODS;
  const tips = new Map<string, string>();
  const results: ModResult[] = [];
  const productionTree = git(["rev-parse", `${input.production}^{tree}`]).stdout.trim();
  // A file taken from production's merge must already hold upstream's change to it.
  if (!isAncestor(git, input.upstream, input.production))
    throw new GitFailed(`production ${input.production} does not hold upstream ${input.upstream}`);

  for (const mod of mods) {
    const finish = (result: ModResult) => {
      input.log(
        `${result.branch}: ${result.status}${result.commit ? ` ${result.commit}` : ""}${result.detail ? ` - ${result.detail}` : ""}${result.inProduction === false ? " (differs from production)" : ""}`,
      );
      results.push(result);
    };
    try {
      const waitsOn = mod.needs.filter((need) => !tips.has(need));
      if (waitsOn.length > 0) {
        finish({ branch: mod.branch, status: "waiting", detail: waitsOn.join(", ") });
        continue;
      }
      const start = git(["rev-parse", "--verify", "--quiet", `${remote}/${mod.branch}^{commit}`], {
        allow: [1],
      }).stdout.trim();
      if (!start) {
        finish({ branch: mod.branch, status: "error", detail: `${remote} has no such branch` });
        continue;
      }
      // Replaying production's history from any other commit would carry the fork's other
      // features into the mod, so a branch that does not name one is left alone.
      const productionBase = recordedProduction(git(["log", "-1", "--format=%B", start]).stdout);
      if (productionBase === undefined || !isAncestor(git, productionBase, input.production)) {
        finish({
          branch: mod.branch,
          status: "error",
          detail: "its last commit names no production commit this one descends from",
        });
        continue;
      }
      let tip = start;
      const fromProduction: string[] = [];
      let unresolved: readonly string[] = [];
      const steps = [...mod.needs.map((need) => tips.get(need)!), input.upstream];
      for (const [index, theirs] of steps.entries()) {
        if (isAncestor(git, theirs, tip)) continue;
        const merged = mergeUsingProduction(git, input.repo, {
          ours: tip,
          theirs,
          production: input.production,
          productionBase,
        });
        if (merged.unresolved.length > 0) {
          unresolved = merged.unresolved;
          break;
        }
        fromProduction.push(...merged.fromProduction);
        const what =
          index < mod.needs.length ? mod.needs[index]! : `upstream ${theirs.slice(0, 11)}`;
        tip = commitTree(
          git,
          merged.tree,
          [tip, theirs],
          `Merge ${what} into ${mod.branch}\n\nProduction: ${input.production}`,
        );
      }
      if (unresolved.length > 0) {
        finish({
          branch: mod.branch,
          status: "conflict",
          detail: `production's merge does not settle ${unresolved.join(", ")}`,
        });
        continue;
      }
      if (tip === start) {
        tips.set(mod.branch, tip);
        finish({ branch: mod.branch, status: "current", commit: tip });
        continue;
      }
      let passed = input.check(tip);
      if (!passed) {
        // Upstream changed something the mod uses without touching the mod's lines. Production
        // was repaired for the same change, so the mod's own files take production's history too.
        const replayed = mergeTree(git, start, input.production, productionBase);
        const settled = new Set(replayed.conflicts);
        const owned = filesChanged(git, input.upstream, tip).filter((path) => !settled.has(path));
        const tree = treeWith(
          git,
          input.repo,
          git(["rev-parse", `${tip}^{tree}`]).stdout.trim(),
          replayed.tree,
          owned,
        );
        if (tree !== git(["rev-parse", `${tip}^{tree}`]).stdout.trim()) {
          const retried = commitTree(
            git,
            tree,
            git(["rev-list", "--parents", "-1", tip]).stdout.trim().split(" ").slice(1),
            git(["log", "-1", "--format=%B", tip]).stdout.trim(),
          );
          passed = input.check(retried);
          if (passed) {
            tip = retried;
            fromProduction.push(...owned);
          }
        }
      }
      if (!passed) {
        finish({ branch: mod.branch, status: "check-failed", detail: "typecheck" });
        continue;
      }
      // Merging a mod into production must change nothing: production already has the feature.
      const back = mergeTree(git, input.production, tip);
      const inProduction = back.conflicts.length === 0 && back.tree === productionTree;
      if (input.push) git(["push", "--quiet", remote, `${tip}:refs/heads/${mod.branch}`]);
      tips.set(mod.branch, tip);
      const taken = [...new Set(fromProduction)];
      finish({
        branch: mod.branch,
        status: "updated",
        commit: tip,
        inProduction,
        ...(taken.length > 0
          ? { detail: `${taken.length} file(s) took production's merge: ${taken.join(", ")}` }
          : {}),
      });
    } catch (error) {
      finish({
        branch: mod.branch,
        status: "error",
        detail: String(error instanceof Error ? error.message : error).slice(0, 2_000),
      });
    }
  }
  return results;
}

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const MINUTE = 60_000;

/**
 * Typechecks a commit in a checkout of its own, so production's checkout and
 * its build output are never touched. The checkout keeps its node_modules
 * between runs.
 */
function checkIn(repo: string, dir: string, log: (line: string) => void) {
  const git = gitIn(repo);
  return (commit: string) => {
    if (NodeFS.existsSync(NodePath.join(dir, ".git"))) {
      gitIn(dir)(["checkout", "--detach", "--force", "--quiet", commit]);
      gitIn(dir)(["clean", "-fdq"]);
    } else {
      NodeFS.mkdirSync(NodePath.dirname(dir), { recursive: true });
      git(["worktree", "prune"]);
      git(["worktree", "add", "--detach", "--quiet", dir, commit]);
    }
    const env = {
      ...process.env,
      PATH: [NodePath.join(dir, "node_modules/.bin"), process.env.PATH].join(NodePath.delimiter),
    };
    const step = (command: string, args: readonly string[], timeout: number) => {
      const result = NodeChildProcess.spawnSync(command, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        timeout,
        killSignal: "SIGKILL",
      });
      if (result.status !== 0)
        log(
          `${command} ${args.join(" ")} failed on ${commit}:\n${`${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-4_000)}`,
        );
      return result.status === 0;
    };
    return (
      // Production's checkout always has its dependencies; its vp installs this one's.
      step(NodePath.join(repo, "node_modules/.bin/vp"), ["i"], 20 * MINUTE) &&
      step("effect-tsgo", ["vp", "check", "--no-fmt", "--no-lint"], 20 * MINUTE)
    );
  };
}

/** Runs the step for the fork's own repository; `say` receives each line of the report. */
export function syncForkMods(options: {
  readonly stateDir: string;
  readonly push: boolean;
  readonly say: (line: string) => void;
}): ModResult[] {
  const git = gitIn(REPO);
  git(["fetch", "--quiet", "--prune", "origin", "+refs/heads/mod/*:refs/remotes/origin/mod/*"]);
  const production = git(["rev-parse", "origin/main"]).stdout.trim();
  // The newest upstream commit production holds, which fork-sync has just merged.
  const upstream = git(["merge-base", "upstream/main", production]).stdout.trim();
  options.say(`mod branches: upstream ${upstream}, production ${production}`);
  const results = syncMods({
    repo: REPO,
    upstream,
    production,
    check: checkIn(REPO, NodePath.join(options.stateDir, "mods-check"), options.say),
    push: options.push,
    log: options.say,
  });
  NodeFS.mkdirSync(options.stateDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(options.stateDir, "mods.json"),
    `${JSON.stringify({ at: new Date().toISOString(), upstream, production, results }, null, 2)}\n`,
  );
  return results;
}

if (import.meta.main) {
  const stateDir =
    process.env.FORK_SYNC_STATE_DIR ??
    NodePath.join(NodeOS.homedir(), ".local/state/t3code-fork-sync");
  const results = syncForkMods({
    stateDir,
    push: !process.argv.includes("--no-push"),
    say: (line) => console.log(`[${new Date().toISOString()}] ${line}`),
  });
  process.exitCode = results.every(
    (result) => result.status === "current" || result.status === "updated",
  )
    ? 0
    : 1;
}
