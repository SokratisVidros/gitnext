// Workspace-mode git: one strategy per subcommand. Anything not listed passes through to real git.
import fs from "node:fs";
import path from "node:path";
import { quote } from "shell-quote";
import { git } from "../core/exec.js";
import { fanOut, report, type Job } from "../core/fanout.js";
import { needsAttention, repoStates, type RepoState } from "../core/repo-state.js";
import { fail, pc, plural, print } from "../core/term.js";
import type { Repo, Workspace } from "../core/workspace.js";
import { routePaths, takeFlag } from "./argv.js";

export interface ShimContext {
  ws: Workspace;
  cwd: string;
  globals: string[];
  command: string;
  args: string[];
  allRepos: boolean;
  allowBranchMismatch: boolean;
}

type Handler = (ctx: ShimContext) => Promise<number>;

const gitArgs = (ctx: ShimContext, args = ctx.args) => [...ctx.globals, ctx.command, ...args];

const jobsFor = (ctx: ShimContext, repos: Repo[]): Job[] => repos.map((repo) => [repo, gitArgs(ctx)]);

interface Plan {
  jobs: Job[];
  /** Every path argument pointed inside a single repo, so nothing runs wider than asked. */
  precise: boolean;
}

/** Route path arguments to their repos; otherwise (or for group folders) target every scoped repo. */
function plan(ctx: ShimContext): Plan {
  const routing = routePaths(ctx.command, ctx.args, ctx.cwd, ctx.ws.repos, ctx.ws.scoped);
  if (!routing) return { jobs: jobsFor(ctx, ctx.ws.scoped), precise: false };
  return { jobs: [...routing.routes].map(([repo, args]) => [repo, gitArgs(ctx, args)]), precise: !routing.spansFolders };
}

/** A positional that is not a path is a commit-ish (`HEAD~1`), which means something different in every repo. */
const namesCommit = (ctx: ShimContext) => ctx.args.some((a) => !a.startsWith("-") && !fs.existsSync(path.resolve(ctx.cwd, a)));

/** Commands that discard work or rewind history when run across repos. */
const DESTRUCTIVE: Record<string, (ctx: ShimContext) => boolean> = {
  reset: (ctx) => ctx.args.some((a) => ["--hard", "--merge", "--keep"].includes(a)) || namesCommit(ctx),
  restore: () => true,
  checkout: (ctx) => ctx.args.some((a) => ["--", ".", "-f", "--force"].includes(a)),
};

const broadcast: Handler = async (ctx) => {
  const { jobs, precise } = plan(ctx);
  if (!precise && DESTRUCTIVE[ctx.command]?.(ctx) && !ctx.allRepos) {
    fail(
      `\`git ${ctx.command} ${ctx.args.join(" ")}\` would discard changes or rewind history in ${plural(jobs.length, "repository", "repositories")}.`,
      "Point it at a path inside one repo, or add --all-repos to run it everywhere.",
    );
  }
  return report(await fanOut(jobs));
};

const MACHINE_FORMATS = ["--porcelain", "-s", "--short", "-z"];

/** status/diff: hide clean repos; machine formats get a `relPath: ` prefix instead of banners. */
const quiet: Handler = async (ctx) => {
  const machine = ctx.args.some((a) => MACHINE_FORMATS.some((f) => a === f || a.startsWith(`${f}=`)));
  const { jobs: planned, precise } = plan(ctx);
  let jobs = planned;

  if (!precise && !machine && ctx.command === "status") {
    const states = await repoStates(planned.map(([repo]) => repo));
    jobs = planned.filter((_, i) => needsAttention(states[i]!));
  }
  if (process.stdout.isTTY && !machine) jobs = jobs.map(([repo, args]) => [repo, ["-c", "color.ui=always", ...args]]);

  const runs = await fanOut(jobs);
  const hidden = planned.length - jobs.length;
  if (!machine) return report(runs, { quietLabel: "clean repo(s) hidden", quietCount: hidden });

  for (const run of runs) {
    for (const line of run.output.split("\n").filter(Boolean)) print(`${run.repo.relPath}: ${line}`);
  }
  return runs.some((r) => r.exitCode !== 0) ? 1 : 0;
};

const MESSAGE_FLAGS = /^(-[a-zA-Z]*[mFC]|--message|--file|--reuse-message|--fixup|--squash|--no-edit)/;
const STAGE_ALL = /^(--all$|-[a-zA-Z]*a)/;

export interface CommitTarget {
  repo: Repo;
  state: RepoState;
}

/** Problems that make a cross-repo commit unsafe. Empty means go. */
export function commitBlockers(targets: CommitTarget[], allowBranchMismatch: boolean): string[] {
  const problems = targets.flatMap(({ repo, state }) => [
    ...(state.operation ? [`${repo.relPath}: ${state.operation} in progress`] : []),
    ...(state.branch ? [] : [`${repo.relPath}: detached HEAD`]),
  ]);
  const branches = new Set(targets.map((t) => t.state.branch).filter(Boolean));
  if (branches.size > 1 && !allowBranchMismatch) {
    problems.push(
      `Repositories are on different branches (pass --allow-branch-mismatch to commit anyway):`,
      ...targets.map((t) => `  ${t.repo.relPath}: ${t.state.branch ?? "DETACHED"}`),
    );
  }
  return problems;
}

const commit: Handler = async (ctx) => {
  if (!ctx.args.some((a) => MESSAGE_FLAGS.test(a))) {
    fail("Committing across repositories needs a message.", 'Use `git commit -m "<message>"`.');
  }
  const stageAll = ctx.args.some((a) => STAGE_ALL.test(a));
  const { jobs: planned, precise } = plan(ctx);
  const states = await repoStates(planned.map(([repo]) => repo));
  const targets = planned
    .map(([repo, args], i) => ({ repo, args, state: states[i]! }))
    .filter(({ state }) => precise || state.staged > 0 || (stageAll && state.unstaged > 0));

  if (!targets.length) {
    print("Nothing staged to commit in any repository.");
    return 1;
  }
  const blockers = commitBlockers(targets, ctx.allowBranchMismatch);
  if (blockers.length) fail(`Refusing to commit:\n${blockers.join("\n")}`);

  const runs = await fanOut(targets.map((t) => [t.repo, t.args]), 1);
  const code = report(runs);
  const failed = runs.filter((r) => r.exitCode !== 0).map((r) => r.repo.relPath);
  if (failed.length) {
    const committed = runs.filter((r) => r.exitCode === 0).map((r) => r.repo.relPath);
    if (committed.length) print(pc.green(`✓ Committed in: ${committed.join(", ")}`));
    print(`Retry the failed repositories with:\n  ACTIVE_REPOS="${failed.join(" ")}" git commit ${quote(ctx.args)}`);
  }
  return code;
};

const push: Handler = async (ctx) => {
  const states = await repoStates(ctx.ws.scoped);
  const hasPositional = ctx.args.some((a) => !a.startsWith("-"));
  const jobs: Job[] = [];
  for (const [i, repo] of ctx.ws.scoped.entries()) {
    const state = states[i]!;
    if (state.upstream) {
      if (state.ahead > 0) jobs.push([repo, gitArgs(ctx)]);
    } else if (state.branch && (await unpushedCommits(repo)) > 0) {
      jobs.push([repo, gitArgs(ctx, hasPositional ? ctx.args : ["-u", ...ctx.args, "origin", "HEAD"])]);
    }
  }
  if (!jobs.length) {
    print(pc.dim("✓ Nothing to push."));
    return 0;
  }
  return report(await fanOut(jobs, 4), { quietLabel: "repo(s) pushed" });
};

async function unpushedCommits(repo: Repo): Promise<number> {
  const { stdout } = await git(repo.absPath, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  return Number(stdout.trim()) || 0;
}

export const HANDLERS: Record<string, Handler> = {
  status: quiet,
  diff: quiet,
  add: broadcast,
  log: broadcast,
  branch: broadcast,
  fetch: broadcast,
  pull: broadcast,
  switch: broadcast,
  checkout: broadcast,
  reset: broadcast,
  restore: broadcast,
  commit,
  push,
};

export function buildContext(ws: Workspace, cwd: string, globals: string[], command: string, rawArgs: string[]): ShimContext {
  const args = [...rawArgs];
  const allRepos = takeFlag(args, "--all-repos");
  const allowBranchMismatch = takeFlag(args, "--allow-branch-mismatch");
  return { ws, cwd, globals, command, args, allRepos, allowBranchMismatch };
}

