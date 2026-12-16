// Run work across many repos, then print results in repo order with failures summarized.
import pMap from "p-map";
import { run, type Binary } from "./exec.js";
import { banner, pc, print, repoCount } from "./term.js";
import type { Repo } from "./workspace.js";

/** The one concurrency knob for per-repo work. Measured on 31 repos: 8 → 16 saves ~8 ms, more gains nothing. */
export const mapRepos = <T, R>(items: T[], fn: (item: T) => Promise<R>, concurrency = 16) => pMap(items, fn, { concurrency });

export type Job = [repo: Repo, args: string[], bin?: Binary];

export interface RepoRun {
  repo: Repo;
  exitCode: number;
  output: string;
}

export async function runJob([repo, args, bin = "git"]: Job): Promise<RepoRun> {
  const { exitCode, output } = await run(bin, repo.absPath, args, { display: true });
  return { repo, exitCode, output };
}

export const fanOut = (jobs: Job[], concurrency?: number): Promise<RepoRun[]> => mapRepos(jobs, runJob, concurrency);

export const failedRuns = (runs: RepoRun[]) => runs.filter((r) => r.exitCode !== 0);
export const exitCode = (runs: RepoRun[]) => (failedRuns(runs).length ? 1 : 0);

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

  const failed = failedRuns(runs);
  if (failed.length) print(pc.red(`✗ Failed in ${repoCount(failed.length)}: ${failed.map((r) => r.repo.relPath).join(", ")}`));
  return exitCode(runs);
}
