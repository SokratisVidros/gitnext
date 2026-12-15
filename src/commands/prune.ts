// `gitnext prune`: local branches already merged into each repo's base branch (and, with --gone, branches whose
// upstream was deleted). A preview unless --yes. Never the current branch, the base branch, or a branch that is
// checked out in any worktree.
import { missingBase, resolveBase } from "../core/base.js";
import { git } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import type { Item, Report } from "../core/output.js";
import { table } from "../core/table.js";
import { pc, print, progress } from "../core/term.js";
import { requireWorkspace, type Repo } from "../core/workspace.js";

export interface PruneBranch extends Item {
  /** `name` is the branch, `path` its repository. */
  repo: string;
  reason: "merged" | "gone";
  deleted: boolean;
  error: string | null;
}

export interface PruneData {
  applied: boolean;
  branches: PruneBranch[];
  skipped: { repo: string; reason: string }[];
}

interface Options {
  yes?: boolean;
  gone?: boolean;
  fetch?: boolean;
}

const lines = (text: string) => text.split("\n").filter(Boolean);

/** Branches checked out in the main checkout or any live linked worktree. */
async function checkedOut(repo: Repo): Promise<Set<string>> {
  const { stdout } = await git(repo.absPath, ["worktree", "list", "--porcelain"]);
  const live = stdout.split("\n\n").filter((block) => !/^prunable/m.test(block));
  return new Set(live.map((block) => /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]).filter((b): b is string => !!b));
}

async function goneBranches(repo: Repo): Promise<string[]> {
  const { stdout } = await git(repo.absPath, ["for-each-ref", "--format=%(refname:short)%00%(upstream:track)", "refs/heads"]);
  return lines(stdout)
    .map((line) => line.split("\0"))
    .filter(([, track]) => track === "[gone]")
    .map(([branch]) => branch!);
}

type RepoPrune = { branches: PruneBranch[]; skipped?: string };

async function pruneRepo(repo: Repo, { yes, gone, fetch }: Options): Promise<RepoPrune> {
  if (fetch) {
    progress(`fetch --prune ${repo.relPath}`);
    const fetched = await git(repo.absPath, ["fetch", "--prune", "--quiet"]);
    if (fetched.exitCode) return { branches: [], skipped: `fetch failed: ${lines(fetched.output)[0] ?? ""}` };
  }
  const base = await resolveBase(repo);
  if (!base) return { branches: [], skipped: missingBase(repo) };

  const [merged, upstreamGone, busy] = await Promise.all([
    git(repo.absPath, ["for-each-ref", "--merged", base.ref, "--format=%(refname:short)", "refs/heads"]).then((r) => lines(r.stdout)),
    gone ? goneBranches(repo) : [],
    checkedOut(repo),
  ]);
  const reasons = new Map<string, PruneBranch["reason"]>([...upstreamGone.map((b) => [b, "gone"] as const), ...merged.map((b) => [b, "merged"] as const)]);
  const candidates = [...reasons].filter(([branch]) => branch !== base.branch && !busy.has(branch));

  if (yes && candidates.length) await git(repo.absPath, ["worktree", "prune"]);
  const branches = [];
  for (const [branch, reason] of candidates) {
    // Merged was verified against the base ref above; `-d` would check HEAD or the upstream instead.
    const result = yes ? await git(repo.absPath, ["branch", "-D", branch]) : undefined;
    const error = result?.exitCode ? lines(result.output)[0] ?? "failed" : null;
    branches.push({ name: branch, path: repo.absPath, repo: repo.relPath, reason, deleted: !!result && !error, error });
  }
  return { branches };
}

function pruneText({ applied, branches, skipped }: PruneData): void {
  skipped.forEach((s) => print(pc.yellow(`! ${s.repo}: ${s.reason}`)));
  if (!branches.length) return print(pc.dim("Nothing to prune."));
  const status = (b: PruneBranch) => (b.error ? pc.red(b.error) : b.deleted ? pc.green("deleted") : pc.dim("would delete"));
  print(table(["Repository", "Branch", "Reason", ""], branches.map((b) => [b.repo, b.name, b.reason, status(b)])));
  if (!applied) print(pc.dim("\nPreview only. Run `gitnext prune --yes` to delete these branches."));
}

export async function pruneCommand(options: Options): Promise<Report<PruneData>> {
  const repos = requireWorkspace().scoped;
  const results = await mapRepos(repos, (repo) => pruneRepo(repo, options));
  const data: PruneData = {
    applied: !!options.yes,
    branches: results.flatMap((r) => r.branches),
    skipped: results.flatMap((r, i) => (r.skipped ? [{ repo: repos[i]!.relPath, reason: r.skipped }] : [])),
  };
  return { data, items: data.branches, text: () => pruneText(data), exitCode: data.branches.some((b) => b.error) ? 1 : 0 };
}
