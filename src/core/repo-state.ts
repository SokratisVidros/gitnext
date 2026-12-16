// One `git status --porcelain=v2 --branch` call per repo, parsed into everything callers need.
import fs from "node:fs";
import path from "node:path";
import { git } from "./exec.js";
import { mapRepos } from "./fanout.js";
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

export async function repoState(repo: Repo): Promise<RepoState> {
  const { stdout } = await git(repo.absPath, ["status", "--porcelain=v2", "--branch"]);
  const state = parseStatus(stdout);
  const marker = Object.keys(OPERATIONS).find((name) => fs.existsSync(path.join(repo.gitDir, name)));
  return { ...state, operation: marker && OPERATIONS[marker] };
}

/** `git rev-list --count <revs>`: how many commits the range holds. */
export async function countCommits(repo: Repo, ...revs: string[]): Promise<number> {
  return Number((await git(repo.absPath, ["rev-list", "--count", ...revs])).stdout.trim()) || 0;
}

export interface RepoWithState {
  repo: Repo;
  state: RepoState;
}

export const repoStates = (repos: Repo[]): Promise<RepoWithState[]> =>
  mapRepos(repos, async (repo) => ({ repo, state: await repoState(repo) }));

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
