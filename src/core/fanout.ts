// Run git in many repos, then print results in repo order with failures summarized.
import pMap from "p-map";
import { git } from "./exec.js";
import { banner, pc, plural, print } from "./term.js";
import type { Repo } from "./workspace.js";

export type Job = [repo: Repo, args: string[]];

export interface RepoRun {
  repo: Repo;
  exitCode: number;
  output: string;
}

export function fanOut(jobs: Job[], concurrency = 8): Promise<RepoRun[]> {
  return pMap(
    jobs,
    async ([repo, args]) => {
      const { exitCode, output } = await git(repo.absPath, args);
      return { repo, exitCode, output };
    },
    { concurrency },
  );
}

export interface ReportOptions {
  /** Footer for repos that succeeded silently, e.g. "clean repo(s) hidden". */
  quietLabel?: string;
  quietCount?: number;
}

/** Prints each non-empty or failed run under a banner; returns the process exit code. */
export function report(runs: RepoRun[], { quietLabel = "repo(s) with no output", quietCount = 0 }: ReportOptions = {}): number {
  let quiet = quietCount;
  for (const run of runs) {
    if (run.exitCode === 0 && !run.output.trim()) {
      quiet++;
      continue;
    }
    print(banner(run.repo.relPath));
    if (run.output.trim()) print(run.output);
    print();
  }
  if (quiet) print(pc.dim(`✓ ${quiet} ${quietLabel}`));

  const failed = runs.filter((r) => r.exitCode !== 0);
  if (failed.length) {
    print(pc.red(`✗ Failed in ${plural(failed.length, "repo")}: ${failed.map((r) => r.repo.relPath).join(", ")}`));
  }
  return failed.length ? 1 : 0;
}
