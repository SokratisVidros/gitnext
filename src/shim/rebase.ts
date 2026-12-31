// `git rebase` across repos. Repos are independent: a conflict is aborted in that repo and reported, the others
// carry on. Loaded on demand, so other git calls never pay for it.
import { missingBase, resolveBase } from "../core/base.js";
import { git } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { countCommits, repoState } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { fail, firstLine, pc, print, relPaths, repoCount } from "../core/term.js";
import type { Repo, Workspace } from "../core/workspace.js";
import { parseStrict } from "./argv.js";

/** "skipped": the ref doesn't exist in this repo. "blocked": the repo's own state prevents a rebase. */
type Result = "rebased" | "up-to-date" | "skipped" | "blocked" | "conflict" | "failed";

interface RepoRebase {
  repo: Repo;
  result: Result;
  branch?: string;
  /** The ref rebased onto, e.g. origin/main. */
  onto?: string;
  /** Commits picked up from it. */
  commits?: number;
  reason?: string;
}

/** What `git rebase <these>` means in one repo; `origin` is git's own shorthand for `origin/HEAD`. */
const DEFAULT_BRANCH = new Set(["origin/HEAD", "origin"]);

/** `origin/HEAD` is each repo's base branch, which honors `base_branch`; any other ref is taken literally. */
async function resolveOnto(repo: Repo, ref: string): Promise<{ onto: string } | { missing: string }> {
  if (DEFAULT_BRANCH.has(ref)) {
    const base = await resolveBase(repo);
    return base ? { onto: base.ref } : { missing: missingBase(repo) };
  }
  const { exitCode } = await git(repo.absPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!exitCode) return { onto: ref };
  return { missing: ref === "@{upstream}" ? "no upstream" : `no ${ref} here` };
}

async function rebaseOne(repo: Repo, ref: string, globals: string[]): Promise<RepoRebase> {
  const [state, target] = await Promise.all([repoState(repo, { untracked: false }), resolveOnto(repo, ref)]);
  const { branch } = state;
  if ("missing" in target) return { repo, branch, result: "skipped", reason: target.missing };
  const { onto } = target;
  const done = (result: Result, fields: Partial<RepoRebase> = {}): RepoRebase => ({ repo, branch, onto, result, ...fields });

  const commits = await countCommits(repo, `HEAD..${onto}`);
  if (state.operation) return done("blocked", { reason: `${state.operation} in progress` });
  if (!commits) return done("up-to-date");
  if (!branch) return done("blocked", { reason: "detached HEAD" });
  if (state.staged + state.unstaged + state.conflicted) return done("blocked", { reason: "uncommitted changes" });

  const { exitCode, output } = await git(repo.absPath, [...globals, "rebase", onto]);
  if (!exitCode) return done("rebased", { commits });
  // Nothing to abort means git refused to start, e.g. an untracked file is in the way.
  const { exitCode: notStarted } = await git(repo.absPath, ["rebase", "--abort"]);
  return notStarted ? done("failed", { reason: firstLine(output) }) : done("conflict", { reason: "conflicts; rebase aborted" });
}

const COLOR: Record<Result, (s: string) => string> = {
  rebased: pc.green,
  "up-to-date": pc.dim,
  skipped: pc.dim,
  blocked: pc.yellow,
  conflict: pc.red,
  failed: pc.red,
};

export async function rebase({ ws, globals, args }: { ws: Workspace; globals: string[]; args: string[] }): Promise<number> {
  const { positionals } = parseStrict("rebase", args, {});
  if (positionals.length > 1) fail("`git rebase <upstream> <branch>` switches branches, so it runs only inside one repository.");
  const ref = positionals[0] ?? "@{upstream}";

  const results = await mapRepos(ws.scoped, (repo) => rebaseOne(repo, ref, globals));
  if (positionals.length && results.every((r) => r.result === "skipped")) {
    fail(`Nothing to rebase onto:\n${results.map((r) => `  ${r.repo.relPath}: ${r.reason}`).join("\n")}`, "Use `git rebase origin/HEAD` for each repository's base branch.");
  }
  const rows = results.map(({ repo, branch, onto, result, commits, reason }) => [
    repo.relPath,
    branch ?? pc.red("DETACHED"),
    onto ?? pc.dim("—"),
    COLOR[result](result === "rebased" ? `rebased (+${commits})` : result),
    pc.dim(reason ?? ""),
  ]);
  print(table(["Repository", "Branch", "Onto", "Result", ""], rows));

  const undone = results.filter((r) => ["blocked", "conflict", "failed"].includes(r.result)).map((r) => r.repo);
  if (undone.length) print(pc.red(`✗ Not rebased in ${repoCount(undone.length)}: ${relPaths(undone)}`));
  return undone.length ? 1 : 0;
}
