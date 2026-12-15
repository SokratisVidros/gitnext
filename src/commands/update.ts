// `gitnext update`: rebase every in-scope repo onto its base branch. Repos are independent; a conflict is
// aborted in that repo and reported, the others carry on.
import { missingBase, resolveBase } from "../core/base.js";
import { git } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import type { Item, Report } from "../core/output.js";
import { hasChanges, repoState } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { pc, print, progress } from "../core/term.js";
import { requireWorkspace, type Repo } from "../core/workspace.js";

export type UpdateResult = "rebased" | "up-to-date" | "skipped" | "conflict" | "failed";

export interface RepoUpdate extends Item {
  branch: string | null;
  /** The ref rebased onto, e.g. origin/main. */
  base: string | null;
  result: UpdateResult;
  /** Commits picked up from the base. */
  commits: number;
  reason: string | null;
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

async function updateOne(repo: Repo, fetch: boolean): Promise<RepoUpdate> {
  const state = await repoState(repo);
  const done = (result: UpdateResult, fields: Partial<RepoUpdate> = {}): RepoUpdate => ({
    name: repo.relPath,
    path: repo.absPath,
    branch: state.branch ?? null,
    base: null,
    result,
    commits: 0,
    reason: null,
    ...fields,
  });

  if (state.operation) return done("skipped", { reason: `${state.operation} in progress` });
  if (!state.branch) return done("skipped", { reason: "detached HEAD" });
  if (hasChanges(state)) return done("skipped", { reason: "uncommitted changes" });

  const base = await resolveBase(repo);
  if (!base) return done("skipped", { reason: missingBase(repo) });
  if (fetch && base.ref.startsWith("origin/")) {
    progress(`fetch ${repo.relPath}: origin ${base.branch}`);
    const fetched = await git(repo.absPath, ["fetch", "--quiet", "origin", base.branch]);
    if (fetched.exitCode) return done("failed", { base: base.ref, reason: `fetch failed: ${firstLine(fetched.output)}` });
  }

  const commits = Number((await git(repo.absPath, ["rev-list", "--count", `HEAD..${base.ref}`])).stdout.trim()) || 0;
  if (!commits) return done("up-to-date", { base: base.ref });

  const rebase = await git(repo.absPath, ["rebase", base.ref]);
  if (rebase.exitCode === 0) return done("rebased", { base: base.ref, commits });
  await git(repo.absPath, ["rebase", "--abort"]);
  return done("conflict", { base: base.ref, commits, reason: `rebase aborted: ${firstLine(rebase.output)}` });
}

const RESULT_COLOR: Record<UpdateResult, (s: string) => string> = {
  rebased: pc.green,
  "up-to-date": pc.dim,
  skipped: pc.yellow,
  conflict: pc.red,
  failed: pc.red,
};

function updateText(repos: RepoUpdate[]): void {
  const rows = repos.map((r) => [
    r.name,
    r.branch ?? pc.red("DETACHED"),
    r.base ?? pc.dim("—"),
    RESULT_COLOR[r.result](r.result === "rebased" ? `rebased (+${r.commits})` : r.result),
    pc.dim(r.reason ?? ""),
  ]);
  print(table(["Repository", "Branch", "Base", "Result", ""], rows));
}

export async function updateCommand(options: { fetch?: boolean }): Promise<Report<{ repos: RepoUpdate[] }>> {
  const repos = await mapRepos(requireWorkspace().scoped, (repo) => updateOne(repo, options.fetch !== false));
  return {
    data: { repos },
    items: repos,
    text: () => updateText(repos),
    exitCode: repos.some((r) => r.result === "conflict" || r.result === "failed") ? 1 : 0,
  };
}
