// One `git status --porcelain=v2 --branch` call per repo, parsed into everything callers need.
import fs from "node:fs";
import path from "node:path";
import { git } from "./exec.js";
import { mapRepos, type Job } from "./fanout.js";
import type { Repo } from "./workspace.js";

export interface RepoState {
  branch?: string;
  oid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  /** In-progress merge, rebase, cherry-pick or revert. */
  operation?: string;
}

const OPERATIONS: Record<string, string> = {
  MERGE_HEAD: "merge",
  "rebase-merge": "rebase",
  "rebase-apply": "rebase",
  CHERRY_PICK_HEAD: "cherry-pick",
  REVERT_HEAD: "revert",
};

export function parseStatus(porcelain: string): RepoState {
  const state: RepoState = { ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (const line of porcelain.split("\n")) {
    const [kind, field, value, extra] = line.split(" ");
    if (kind === "#") {
      if (field === "branch.head" && value !== "(detached)") state.branch = value;
      if (field === "branch.oid" && value !== "(initial)") state.oid = value;
      if (field === "branch.upstream") state.upstream = value;
      if (field === "branch.ab") {
        state.ahead = Number(value?.slice(1) ?? 0);
        state.behind = Number(extra?.slice(1) ?? 0);
      }
    } else if (kind === "1" || kind === "2") {
      if (field?.[0] !== ".") state.staged++;
      if (field?.[1] !== ".") state.unstaged++;
    } else if (kind === "u") state.conflicted++;
    else if (kind === "?") state.untracked++;
  }
  return state;
}

/** `untracked: false` skips scanning for untracked files, the slow part of status in a large repo. */
export async function repoState(repo: Repo, { untracked = true } = {}): Promise<RepoState> {
  const { stdout } = await git(repo.absPath, ["status", "--porcelain=v2", "--branch", ...(untracked ? [] : ["--untracked-files=no"])]);
  const state = parseStatus(stdout);
  const marker = Object.keys(OPERATIONS).find((name) => fs.existsSync(path.join(repo.gitDir, name)));
  return { ...state, operation: marker && OPERATIONS[marker] };
}

export interface Worktree {
  path: string;
  branch?: string;
  /** Its folder is gone; `git worktree prune` drops the record. */
  prunable: boolean;
}

/** `git worktree list`: the main checkout first, then each linked worktree. */
export async function worktrees(repo: Repo): Promise<Worktree[]> {
  const { stdout } = await git(repo.absPath, ["worktree", "list", "--porcelain"]);
  return stdout
    .split("\n\n")
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
      prunable: /^prunable/m.test(block),
    }))
    .filter((w) => w.path);
}

/** `git rev-list --count <revs>`: how many commits the range holds. */
export async function countCommits(repo: Repo, ...revs: string[]): Promise<number> {
  return Number((await git(repo.absPath, ["rev-list", "--count", ...revs])).stdout.trim()) || 0;
}

export interface RepoWithState {
  repo: Repo;
  state: RepoState;
}

export const repoStates = (repos: Repo[], options?: { untracked?: boolean }): Promise<RepoWithState[]> =>
  mapRepos(repos, async (repo) => ({ repo, state: await repoState(repo, options) }));

/** Problems that make a cross-repo commit (or pull request) unsafe. Empty means go. */
export function commitBlockers(targets: RepoWithState[], allowBranchMismatch: boolean): string[] {
  const problems = targets.flatMap(({ repo, state }) => [
    ...(state.operation ? [`${repo.relPath}: ${state.operation} in progress`] : []),
    ...(state.branch ? [] : [`${repo.relPath}: detached HEAD`]),
  ]);
  const branches = new Set(targets.map((t) => t.state.branch).filter(Boolean));
  if (branches.size > 1 && !allowBranchMismatch) {
    problems.push(
      `Repositories are on different branches (pass --allow-branch-mismatch to go ahead anyway):`,
      ...targets.map((t) => `  ${t.repo.relPath}: ${t.state.branch ?? "DETACHED"}`),
    );
  }
  return problems;
}

/**
 * The `git push` a repo needs, or undefined when there is nothing to push: repos with an upstream push when
 * ahead; new branches push with `-u origin HEAD` when they have commits.
 */
async function pushArgs({ repo, state }: RepoWithState, args: string[]): Promise<string[] | undefined> {
  if (state.upstream) return state.ahead > 0 ? ["push", ...args] : undefined;
  if (!state.branch || !(await countCommits(repo, "HEAD", "--not", "--remotes"))) return undefined;
  const explicit = args.some((a) => !a.startsWith("-"));
  return ["push", ...(explicit ? args : ["-u", ...args, "origin", "HEAD"])];
}

export async function pushJobs(targets: RepoWithState[], args: string[] = [], globals: string[] = []): Promise<Job[]> {
  const planned = await mapRepos(targets, async (target) => {
    const push = await pushArgs(target, args);
    return push && ([target.repo, [...globals, ...push]] as Job);
  });
  return planned.filter((job) => !!job);
}

type Changes = Pick<RepoState, "staged" | "unstaged" | "untracked" | "conflicted"> & { operation?: string | null };

export const hasChanges = (s: Changes) => s.staged + s.unstaged + s.untracked + s.conflicted > 0;

export const needsAttention = (s: RepoState) => hasChanges(s) || s.ahead > 0 || !!s.operation;

export function describeChanges(s: Changes): string {
  const parts = [
    s.staged && `${s.staged} staged`,
    s.unstaged && `${s.unstaged} modified`,
    s.untracked && `${s.untracked} untracked`,
    s.conflicted && `${s.conflicted} conflicted`,
    s.operation && `${s.operation} in progress`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "clean";
}
