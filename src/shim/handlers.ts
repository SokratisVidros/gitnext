// Workspace-mode git: one strategy per subcommand. Anything not listed passes through to real git.
import fs from "node:fs";
import path from "node:path";
import { quote } from "shell-quote";
import { FOCUS_ENV } from "../core/focus.js";
import { passthrough } from "../core/exec.js";
import { exitCode, failedRuns, fanOut, mapRepos, report, runJob, type Job } from "../core/fanout.js";
import { commitBlockers, needsAttention, pushJobs, repoState, repoStates } from "../core/repo-state.js";
import { fail, lines, pc, print, relPaths, repoCount } from "../core/term.js";
import type { Workspace } from "../core/workspace.js";
import { routePaths, takeFlag, type GitArgv } from "./argv.js";

interface ShimContext {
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

interface Plan {
  jobs: Job[];
  /** Every path argument pointed inside a single repo, so nothing runs wider than asked. */
  precise: boolean;
}

/** Route path arguments to their repos; otherwise (or for group folders) target every scoped repo. */
function plan(ctx: ShimContext): Plan {
  const routing = routePaths(ctx.command, ctx.args, ctx.cwd, ctx.ws);
  if (!routing) return { jobs: ctx.ws.scoped.map((repo) => [repo, gitArgs(ctx)]), precise: false };
  if (routing.outOfScope.length) {
    fail(`Outside the active focus: ${relPaths(routing.outOfScope)}`, "Run `gitnext focus` to see the scope.");
  }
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
      `\`git ${ctx.command} ${ctx.args.join(" ")}\` would discard changes or rewind history in ${repoCount(jobs.length)}.`,
      "Point it at a path inside one repo, or add --all-repos to run it everywhere.",
    );
  }
  return report(await fanOut(jobs));
};

const MACHINE_FORMATS = ["--porcelain", "-s", "--short", "-z"];
/** `-z` alone or inside a short-flag cluster such as `-sz`. */
const NUL_SEPARATED = /^-[a-zA-Z]*z[a-zA-Z]*$/;

/** Shows only repos with something to say; machine formats get a `relPath: ` prefix instead of banners. */
const quiet =
  ({ skipClean }: { skipClean: boolean }): Handler =>
  async (ctx) => {
    const machine = ctx.args.some((a) => MACHINE_FORMATS.some((f) => a === f || a.startsWith(`${f}=`)));
    const { jobs: planned, precise } = plan(ctx);
    if (planned.length > 1 && ctx.args.some((a) => NUL_SEPARATED.test(a))) {
      fail(
        `\`git ${ctx.command} -z\` output can't be combined across ${repoCount(planned.length)} without losing which repository each path is in.`,
        `Run it inside one repository, or use --porcelain (each line gets the repo path)${ctx.command === "status" ? ", or `gitnext tree -o json`" : ""}.`,
      );
    }
    const checkFirst = skipClean && !precise && !machine;

    // Each repo checks its own state and, when it has something to show, runs right away.
    const results = await mapRepos(planned, async ([repo, args]) => {
      if (checkFirst && !needsAttention(await repoState(repo))) return undefined;
      return runJob([repo, args]);
    });
    const runs = results.filter((run) => !!run);
    if (!machine) return report(runs, { quietLabel: "clean repo(s) hidden", quietCount: planned.length - runs.length });

    for (const run of runs) {
      for (const line of lines(run.output)) print(`${run.repo.relPath}: ${line}`);
    }
    return exitCode(runs);
  };

const MESSAGE_FLAGS = /^(-[a-zA-Z]*[mFC]|--message|--file|--reuse-message|--fixup|--squash|--no-edit)/;
const STAGE_ALL = /^(--all$|-[a-zA-Z]*a)/;

const commit: Handler = async (ctx) => {
  if (!ctx.args.some((a) => MESSAGE_FLAGS.test(a))) {
    fail("Committing across repositories needs a message.", 'Use `git commit -m "<message>"`.');
  }
  const stageAll = ctx.args.some((a) => STAGE_ALL.test(a));
  const { jobs, precise } = plan(ctx);
  const states = await repoStates(jobs.map(([repo]) => repo), { untracked: false });
  const targets = states
    .map((s, i) => ({ ...s, args: jobs[i]![1] }))
    .filter(({ state }) => precise || state.staged > 0 || (stageAll && state.unstaged > 0));

  if (!targets.length) {
    print("Nothing staged to commit in any repository.");
    return 1;
  }
  const blockers = commitBlockers(targets, ctx.allowBranchMismatch);
  if (blockers.length) fail(`Refusing to commit:\n${blockers.join("\n")}`);

  const runs = await fanOut(targets.map((t) => [t.repo, t.args]), 1);
  const code = report(runs);
  const failed = failedRuns(runs).map((r) => r.repo.relPath);
  if (failed.length) {
    const committed = runs.filter((r) => r.exitCode === 0).map((r) => r.repo.relPath);
    if (committed.length) print(pc.green(`✓ Committed in: ${committed.join(", ")}`));
    print(`Retry the failed repositories with:\n  ${FOCUS_ENV}="${failed.join(" ")}" git commit ${quote(ctx.args)}`);
  }
  return code;
};

const push: Handler = async (ctx) => {
  const jobs = await pushJobs(await repoStates(ctx.ws.scoped, { untracked: false }), ctx.args, ctx.globals);
  if (!jobs.length) {
    print(pc.dim("✓ Nothing to push."));
    return 0;
  }
  return report(await fanOut(jobs, 4), { quietLabel: "repo(s) pushed" });
};

const listRaw = quiet({ skipClean: false });

/** Worktree subcommands that act on one existing worktree of one repo. */
const SINGLE_WORKTREE = new Set(["move", "lock", "unlock", "repair"]);

const worktree: Handler = async (ctx) => {
  const [sub = "", ...args] = ctx.args;
  if (sub === "prune") return broadcast(ctx);
  // Options such as --porcelain ask for git's own listing, per repo.
  if (sub === "list" && args.length) return listRaw(ctx);
  if (SINGLE_WORKTREE.has(sub)) {
    fail(`\`git worktree ${sub}\` isn't supported across repositories.`, "Run it inside one repository.");
  }
  if (!["add", "list", "remove"].includes(sub)) {
    // Not a subcommand gitnext knows: git explains, from inside a repo since it won't at the root.
    return passthrough("git", gitArgs(ctx), ctx.ws.scoped[0]!.absPath);
  }
  const commands = await import("./worktree.js");
  return commands[sub as "add" | "list" | "remove"](ctx, args);
};

const rebase: Handler = async (ctx) => (await import("./rebase.js")).rebase(ctx);

const clone: Handler = async (ctx) => (await import("./new-repo.js")).runThenSync("git", gitArgs(ctx), ctx.cwd, ctx.ws);

const init: Handler = async (ctx) => {
  const { checkInit, runThenSync } = await import("./new-repo.js");
  checkInit(ctx.args, ctx.cwd, ctx.ws);
  return runThenSync("git", gitArgs(ctx), ctx.cwd, ctx.ws);
};

/** These create a repository, so they are handled even where there is none yet. */
export const CREATES_REPO = new Set(["init", "clone"]);

export const HANDLERS: Record<string, Handler> = {
  status: quiet({ skipClean: true }),
  diff: quiet({ skipClean: false }),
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
  worktree,
  rebase,
  clone,
  init,
};

export function buildContext(ws: Workspace, cwd: string, { globals, command, args: rawArgs }: GitArgv & { command: string }): ShimContext {
  const args = [...rawArgs];
  const allRepos = takeFlag(args, "--all-repos");
  const allowBranchMismatch = takeFlag(args, "--allow-branch-mismatch");
  return { ws, cwd, globals, command, args, allRepos, allowBranchMismatch };
}
