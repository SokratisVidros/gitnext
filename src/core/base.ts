// A repo's base branch: where new work starts and what `gitnext update` and `prune` compare against.
import { git } from "./exec.js";
import { progress } from "./term.js";
import type { Repo } from "./workspace.js";

export interface Base {
  branch: string;
  /** `origin/<branch>` when the remote branch is known locally, otherwise the local branch. */
  ref: string;
}

/** base_branch from .gitnext.yaml, else origin's default branch, else main or master. One git call. */
export async function resolveBase(repo: Repo): Promise<Base | undefined> {
  const { stdout } = await git(repo.absPath, ["for-each-ref", "--format=%(refname) %(symref)", "refs/heads", "refs/remotes/origin"]);
  const refs = new Map(stdout.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
  const originHead = refs.get("refs/remotes/origin/HEAD")?.replace("refs/remotes/origin/", "");
  const exists = (branch: string) => refs.has(`refs/remotes/origin/${branch}`) || refs.has(`refs/heads/${branch}`);

  const branch = repo.baseBranch ?? originHead ?? ["main", "master"].find(exists);
  if (!branch || !exists(branch)) return undefined;
  return { branch, ref: refs.has(`refs/remotes/origin/${branch}`) ? `origin/${branch}` : branch };
}

/** Brings origin/<branch> up to date when the base lives on origin. Returns why it failed, if it did. */
export async function fetchBase(repo: Repo, base: Base): Promise<string | undefined> {
  if (!base.ref.startsWith("origin/")) return undefined;
  progress(`fetch ${repo.relPath}: origin ${base.branch}`);
  const { exitCode, output } = await git(repo.absPath, ["fetch", "--quiet", "origin", base.branch]);
  return exitCode ? `fetch failed: ${output.trim().split("\n")[0] ?? ""}` : undefined;
}

export const missingBase = (repo: Repo) =>
  repo.baseBranch
    ? `base branch ${repo.baseBranch} not found`
    : `no base branch found; set repos.${repo.relPath}.base_branch in .gitnext.yaml`;
