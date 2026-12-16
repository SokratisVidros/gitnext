// Workspace-mode gh: pull requests across repos, linked and merged in dependency order. Anything else, or gh
// pointed at one repository (-R, a PR URL), passes through to the real gh with its default output.
import { randomBytes } from "node:crypto";
import { missingBase, resolveBase, type Base } from "../core/base.js";
import { gh, passthrough } from "../core/exec.js";
import { failedRuns, fanOut, mapRepos, report, runJob, type RepoRun } from "../core/fanout.js";
import { upsertManagedBlock } from "../core/files.js";
import { commitBlockers, countCommits, pushJobs, repoState, type RepoWithState } from "../core/repo-state.js";
import { fail, pc, print, relPaths, repoCount } from "../core/term.js";
import { loadWorkspace, topologicalOrder, type Repo, type Workspace } from "../core/workspace.js";
import { hasFlag, takeFlag } from "./argv.js";

interface GhContext {
  ws: Workspace;
  cwd: string;
  /** The original command line, for pass-through. */
  argv: string[];
  sub: string;
  args: string[];
  allowBranchMismatch: boolean;
}

type GhHandler = (ctx: GhContext) => Promise<number>;

/** What gitnext reads from `gh pr view --json` (internally; users see gh's own output). */
const PR_FIELDS = "number,url,state,body,isDraft,mergeStateStatus";

interface Pr {
  repo: Repo;
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  body: string;
  isDraft: boolean;
  mergeStateStatus: string;
}

/** The pull request for a repo's current branch, if there is one. */
async function prForBranch(repo: Repo): Promise<Pr | undefined> {
  const { exitCode, stdout } = await gh(repo.absPath, ["pr", "view", "--json", PR_FIELDS]);
  return exitCode === 0 ? { repo, ...(JSON.parse(stdout) as Omit<Pr, "repo">) } : undefined;
}

/** Linked pull requests: one per repo, found by the branch each repo has checked out. */
async function openPrs(repos: Repo[]): Promise<Pr[]> {
  const prs = await mapRepos(repos, prForBranch);
  return prs.filter((pr): pr is Pr => pr?.state === "OPEN");
}

/** Repos on a branch other than their base branch: the only ones with a pull request to find. Local git only. */
async function onFeatureBranch(repos: Repo[]): Promise<Repo[]> {
  const found = await mapRepos(repos, async (repo) => {
    const [state, base] = await Promise.all([repoState(repo, { untracked: false }), resolveBase(repo)]);
    return state.branch && state.branch !== base?.branch ? repo : undefined;
  });
  return found.filter((repo): repo is Repo => !!repo);
}

/** Open pull requests for the branch each repo has checked out, upstream first. */
const linkedPrs = async (repos: Repo[]) => inMergeOrder(await openPrs(await onFeatureBranch(repos)));

/** `owner/repo#12`, from the PR URL. */
const prName = (pr: Pr) => pr.url.replace(/^https?:\/\/[^/]+\//, "").replace("/pull/", "#");

/** Upstream first; fails on a dependency cycle. */
function inMergeOrder<T extends { repo: Repo }>(items: T[]): T[] {
  const { order, error } = topologicalOrder(items.map((item) => item.repo));
  if (!order) fail(error);
  return order.map((repo) => items.find((item) => item.repo === repo)!);
}

// ── Read-only fan-out ───────────────────────────────────────────────────────────────────────────────────────

/** `gh pr status` / `gh pr list` in every in-scope repository. */
const everyRepo: GhHandler = async (ctx) =>
  report(await fanOut(ctx.ws.scoped.map((repo) => [repo, ["pr", ctx.sub, ...ctx.args], "gh"])));

/** `gh pr checks` exit code while some checks are still running. */
const CHECKS_PENDING = 8;

/** `gh pr view` / `checks` / `diff` for each repository whose current branch has an open pull request. */
const linkedOnly: GhHandler = async (ctx) => {
  if (ctx.sub === "checks" && hasFlag(ctx.args, "--watch")) {
    fail("`gh pr checks --watch` redraws the screen, so it can't be combined across repositories.", "Run it inside one repository, or rerun `gh pr checks` here.");
  }
  const prs = await linkedPrs(ctx.ws.scoped);
  if (!prs.length) return noPrs();
  const runs = await fanOut(prs.map((pr) => [pr.repo, ["pr", ctx.sub, String(pr.number), ...ctx.args], "gh"]));
  const pending = ctx.sub === "checks" ? runs.filter((r) => r.exitCode === CHECKS_PENDING) : [];
  const code = report(
    runs.map((r) => (pending.includes(r) ? { ...r, exitCode: 0 } : r)),
    { quietLabel: "repo(s) without a pull request for this branch", quietCount: ctx.ws.scoped.length - prs.length },
  );
  if (pending.length) print(pc.yellow(`… Checks still running in: ${relPaths(pending.map((r) => r.repo))}`));
  return code || (pending.length ? CHECKS_PENDING : 0);
};

function noPrs(): number {
  print("No open pull request for the current branch in any repository in scope.");
  return 1;
}

// ── gh pr create ────────────────────────────────────────────────────────────────────────────────────────────

const CONTENT_FLAGS = ["-f", "--fill", "--fill-first", "--fill-verbose"];
const LINK_BEGIN = "<!-- gitnext:begin (linked pull requests; kept up to date by gitnext) -->";
const CHANGE_ID = /Change-Id: (I[0-9a-f]{40})/;

type Target = RepoWithState & { base: Base };

/** Repos whose branch has commits that are not on its base branch. */
async function changedRepos(repos: Repo[]): Promise<{ targets: Target[]; noBase: string[] }> {
  const targets: Target[] = [];
  const noBase: string[] = [];
  await mapRepos(repos, async (repo) => {
    const [state, base] = await Promise.all([repoState(repo, { untracked: false }), resolveBase(repo)]);
    if (!base) noBase.push(`${repo.relPath}: ${missingBase(repo)}`);
    else if (state.branch !== base.branch && (await countCommits(repo, `${base.ref}..HEAD`))) targets.push({ repo, state, base });
  });
  return { targets, noBase: noBase.sort() };
}

function requireContent(args: string[]): void {
  if (hasFlag(args, "-w", "--web", "-e", "--editor")) fail("--web and --editor need one repository at a time.", "Run them inside a repository.");
  const filled = hasFlag(args, ...CONTENT_FLAGS);
  const titled = hasFlag(args, "-t", "--title") && hasFlag(args, "-b", "--body", "-F", "--body-file");
  if (!filled && !titled) {
    fail("Opening pull requests across repositories needs their content up front.", 'Use `gh pr create --fill` or `--title "..." --body "..."`.');
  }
}

function linkBlock(prs: Pr[], self: Pr, changeId: string): string {
  const lines = prs.map((pr, i) => `${i + 1}. ${prName(pr)}${pr === self ? " (this pull request)" : ""}`);
  return [`**Cross-repo change** · Change-Id: ${changeId}`, "", "Merge in this order, upstream first:", ...lines].join("\n");
}

/** Writes the sibling list and a shared Change-Id into every PR description, keeping what the author wrote. */
async function linkPrs(prs: Pr[]): Promise<{ changeId: string; failed: RepoRun[] }> {
  const changeId = prs.map((pr) => CHANGE_ID.exec(pr.body)?.[1]).find(Boolean) ?? `I${randomBytes(20).toString("hex")}`;
  const edits = prs.flatMap((pr) => {
    const body = upsertManagedBlock(pr.body, linkBlock(prs, pr, changeId), LINK_BEGIN);
    return body === pr.body ? [] : [{ pr, body }];
  });
  const runs = await fanOut(edits.map(({ pr, body }) => [pr.repo, ["pr", "edit", String(pr.number), "--body", body], "gh"]));
  return { changeId, failed: failedRuns(runs) };
}

const create: GhHandler = async (ctx) => {
  requireContent(ctx.args);
  const changed = await changedRepos(ctx.ws.scoped);
  changed.noBase.forEach((line) => print(pc.yellow(`! ${line}`)));
  if (!changed.targets.length) {
    print("No repository in scope has commits that are not on its base branch.");
    return 1;
  }
  const targets = inMergeOrder(changed.targets);
  const blockers = commitBlockers(targets, ctx.allowBranchMismatch);
  if (blockers.length) fail(`Refusing to open pull requests:\n${blockers.join("\n")}`);

  // gh does not push when it runs non-interactively, so every branch goes up first; nothing opens if a push fails.
  const pushes = await fanOut(await pushJobs(targets), 4);
  if (failedRuns(pushes).length) return report(pushes);

  const existing = await openPrs(targets.map((t) => t.repo));
  const toOpen = targets.filter((t) => !existing.some((pr) => pr.repo === t.repo));
  const head = (t: Target) => (hasFlag(ctx.args, "-H", "--head") ? [] : ["--head", t.state.branch!]);
  const into = (t: Target) => (hasFlag(ctx.args, "-B", "--base") ? [] : ["--base", t.base.branch]);
  const runs = await fanOut(toOpen.map((t) => [t.repo, ["pr", "create", ...head(t), ...into(t), ...ctx.args], "gh"]), 1);
  const code = report(runs, { quietLabel: "repo(s) already had a pull request", quietCount: existing.length });

  const created = await openPrs(runs.filter((r) => r.exitCode === 0).map((r) => r.repo));
  const prs = inMergeOrder([...existing, ...created]);
  if (prs.length < 2) return code;
  const { changeId, failed } = await linkPrs(prs);
  print(`\nLinked pull requests (merge upstream first) · ${pc.dim(changeId)}`);
  prs.forEach((pr, i) => print(`  ${i + 1}. ${prName(pr)}  ${pc.dim(pr.url)}`));
  if (failed.length) report(failed);
  return code || (failed.length ? 1 : 0);
};

// ── gh pr merge ─────────────────────────────────────────────────────────────────────────────────────────────

const MERGEABLE = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const NOT_READY: Record<string, string> = {
  BLOCKED: "required checks or reviews are missing",
  BEHIND: "branch is behind its base",
  DIRTY: "has merge conflicts",
  DRAFT: "is a draft",
  UNKNOWN: "GitHub is still checking mergeability; try again in a moment",
};

const merge: GhHandler = async (ctx) => {
  if (!hasFlag(ctx.args, "-m", "--merge", "-s", "--squash", "-r", "--rebase")) {
    fail("Choose how to merge.", "Add --merge, --squash or --rebase.");
  }
  if (hasFlag(ctx.args, "--auto")) {
    fail("--auto lets each pull request merge as soon as its own checks pass, out of dependency order.", "Merge without --auto, or run it inside one repository.");
  }
  const ordered = await linkedPrs(ctx.ws.scoped);
  if (!ordered.length) return noPrs();

  const admin = hasFlag(ctx.args, "--admin");
  const notReady = ordered.filter((pr) => pr.isDraft || !(MERGEABLE.has(pr.mergeStateStatus) || (admin && ["BLOCKED", "BEHIND"].includes(pr.mergeStateStatus))));
  if (notReady.length) {
    const lines = notReady.map((pr) => `  ${prName(pr)}: ${NOT_READY[pr.isDraft ? "DRAFT" : pr.mergeStateStatus] ?? pr.mergeStateStatus}`);
    fail(`Not merging anything; ${repoCount(notReady.length)} not ready:\n${lines.join("\n")}`);
  }

  const runs: RepoRun[] = [];
  for (const pr of ordered) {
    const run = await runJob([pr.repo, ["pr", "merge", String(pr.number), ...ctx.args], "gh"]);
    runs.push(run);
    if (run.exitCode) break;
  }
  const code = report(runs);
  const remaining = ordered.slice(runs.filter((r) => r.exitCode === 0).length);
  if (code && remaining.length) {
    print(`Not merged yet: ${remaining.map(prName).join(", ")}`);
    print(`Fix it, then run \`gh pr merge ${ctx.args.join(" ")}\` here again; merged pull requests are skipped.`);
  }
  return code;
};

// ── gh repo clone ───────────────────────────────────────────────────────────────────────────────────────────

/** Clones with gh's own output, then folds the new repository into the workspace. */
const cloneIntoWorkspace: GhHandler = async (ctx) => {
  const code = passthrough("gh", ctx.argv, ctx.cwd);
  if (code !== 0) return code;
  const { syncWorkspace } = await import("../setup/sync.js");
  const { changed } = await syncWorkspace(ctx.ws.root);
  print(pc.dim(`gitnext: workspace synced${changed.length ? ` (updated ${changed.join(", ")})` : ""}`));
  return 0;
};

// ── Dispatch ────────────────────────────────────────────────────────────────────────────────────────────────

const HANDLERS: Record<string, GhHandler> = {
  "pr create": create,
  "pr merge": merge,
  "pr status": everyRepo,
  "pr list": everyRepo,
  "pr view": linkedOnly,
  "pr checks": linkedOnly,
  "pr diff": linkedOnly,
  "repo clone": cloneIntoWorkspace,
};

/** First words of a gh command line that the proxy hands to gitnext at a workspace root. */
export const GH_TOPICS = [...new Set(Object.keys(HANDLERS).map((key) => key.split(" ")[0]!))];

/** Subcommands whose positional argument names one pull request. */
const SELECTS_PR = new Set(["view", "checks", "diff", "merge"]);
const VALUE_FLAGS = new Set(["--json", "-q", "--jq", "-t", "--template", "-i", "--interval", "--color", "-b", "--body", "-F", "--body-file", "--subject", "-A", "--author-email", "--match-head-commit"]);

function positional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return args[i + 1];
    if (VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

export async function runGh(argv: string[], root: string, cwd: string): Promise<number> {
  const [topic = "", sub = "", ...rest] = argv;
  const handler = HANDLERS[`${topic} ${sub}`];
  if (!handler || hasFlag(rest, "-R", "--repo")) return passthrough("gh", argv, cwd);

  const target = SELECTS_PR.has(sub) ? positional(rest) : undefined;
  if (target?.includes("://")) return passthrough("gh", argv, cwd);
  if (target) {
    fail(`\`gh pr ${sub} ${target}\` names one pull request, but PR numbers differ in every repository.`, "Run it inside that repository, add -R owner/repo, or pass the PR URL.");
  }

  const ws = loadWorkspace(root, cwd);
  if (topic === "pr" && !ws.scoped.length) return passthrough("gh", argv, cwd);
  const args = [...rest];
  const allowBranchMismatch = takeFlag(args, "--allow-branch-mismatch");
  return handler({ ws, cwd, argv, sub, args, allowBranchMismatch });
}
