// `git worktree` across repos: one linked worktree per in-scope repo, same nested layout, one branch.
// Loaded on demand, so other git calls never pay for workspace sync.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { fetchBase, resolveBase } from "../core/base.js";
import { configPath } from "../core/config.js";
import { git, gitOk, shell } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { samePath } from "../core/files.js";
import { hasChanges, repoStates, worktrees } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { fail, lines, pc, plural, print, progress, relPaths, repoCount } from "../core/term.js";
import { discoverRepos, type Repo, type Workspace } from "../core/workspace.js";
import { removeWorkspaceFiles, syncWorkspace } from "../setup/sync.js";

export interface WorktreeContext {
  ws: Workspace;
  cwd: string;
  /** Options before the subcommand, e.g. `-c key=value`. */
  globals: string[];
}

/** Strict: an option that isn't supported across repos is refused, never ignored. */
function parse<T extends NonNullable<ParseArgsConfig["options"]>>(command: string, args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    const reason = (error as Error).message.split(". ")[0];
    return fail(`\`git worktree ${command}\` across repositories: ${reason}`, "Run it inside one repository to use every git option.");
  }
}

// ── add ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface AddRequest {
  target: string;
  branch: string;
  /** `-b` needs a branch no repo has; naming one without `-b` needs a branch some repo has. */
  expect?: "new" | "existing";
  /** Start point of new branches; default: each repo's base branch. */
  from?: string;
  setup: boolean;
  fetch: boolean;
}

function parseAdd(args: string[], cwd: string): AddRequest {
  const { values, positionals } = parse("add", args, {
    b: { type: "string", short: "b" },
    "no-setup": { type: "boolean" },
    "no-fetch": { type: "boolean" },
  });
  const [dir, commitish, ...extra] = positionals;
  if (!dir || extra.length) fail("Usage: git worktree add [-b <new-branch>] [--no-setup] [--no-fetch] <path> [<branch or start point>]");

  const target = path.resolve(cwd, dir);
  const request = { target, setup: !values["no-setup"], fetch: !values["no-fetch"] };
  if (values.b !== undefined) return { ...request, branch: values.b, expect: "new", from: commitish };
  if (commitish) return { ...request, branch: commitish, expect: "existing" };
  return { ...request, branch: path.basename(target) };
}

interface Candidate {
  repo: Repo;
  local: boolean;
  /** Remote-tracking branches of that name, e.g. `origin/feat/x`. */
  remote: string[];
}

async function findBranch(repo: Repo, branch: string): Promise<Candidate> {
  const { stdout } = await git(repo.absPath, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`]);
  const refs = lines(stdout);
  return {
    repo,
    local: refs.includes(`refs/heads/${branch}`),
    remote: refs.filter((r) => r.startsWith("refs/remotes/")).map((r) => r.slice("refs/remotes/".length)),
  };
}

/** Runs before anything is created, so a wrong branch name changes nothing. */
function checkBranch(candidates: Candidate[], { branch, expect }: AddRequest): void {
  const local = candidates.filter((c) => c.local).map((c) => c.repo);
  if (expect === "new" && local.length) {
    fail(`A branch named '${branch}' already exists in: ${relPaths(local)}`, `To check it out, drop -b: git worktree add <path> ${branch}`);
  }
  if (expect === "existing" && !candidates.some((c) => c.local || c.remote.length)) {
    fail(`No repository has a branch named '${branch}'.`, `To create it: git worktree add -b <new-branch> <path> [<start point>]`);
  }
}

interface Created {
  repo: Repo;
  dir: string;
  newBranch: boolean;
  /** What a new branch started from. */
  from?: string;
  /** The base could not be fetched, so the branch starts from the last fetched one. */
  warning?: string;
}

/** A new branch starts from the given commit, else the repo's base branch (fetched first), else HEAD. */
async function startPoint(repo: Repo, { from, fetch }: AddRequest): Promise<{ start: string; warning?: string }> {
  if (from) return { start: from };
  const base = await resolveBase(repo);
  if (!base) return { start: "HEAD" };
  const error = fetch ? await fetchBase(repo, base) : undefined;
  return { start: base.ref, warning: error && `${repo.relPath}: ${error}; branching from the last fetched ${base.ref}` };
}

async function addOne({ repo, local, remote }: Candidate, request: AddRequest, globals: string[]): Promise<Created> {
  const { branch, expect } = request;
  const dir = path.join(request.target, repo.relPath);
  const worktreeAdd = (...args: string[]) => gitOk(repo.absPath, [...globals, "worktree", "add", ...args]);
  if (local) {
    await worktreeAdd(dir, branch);
    return { repo, dir, newBranch: false };
  }
  if (remote.length && expect !== "new") {
    // Git creates the local branch and tracks the remote one, or explains why it can't choose a remote.
    await worktreeAdd("--guess-remote", dir, branch);
    return { repo, dir, newBranch: true, from: remote.join(", ") };
  }
  const { start, warning } = await startPoint(repo, request);
  // --no-track: a new feature branch must not push to origin/main; `git push` sets its upstream later.
  await worktreeAdd("--no-track", "-b", branch, dir, start);
  return { repo, dir, newBranch: true, from: start, warning };
}

async function rollback(created: Created[], target: string, branch: string): Promise<void> {
  for (const { repo, dir, newBranch } of created.reverse()) {
    await git(repo.absPath, ["worktree", "remove", "--force", dir]);
    if (newBranch) await git(repo.absPath, ["branch", "-D", branch]);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

const tail = (text: string, max = 4000) => (text.length > max ? `…${text.slice(-max)}` : text);

/** Runs each repo's `setup` in its new worktree. Failures are reported, never rolled back. */
async function runSetup(created: Created[]): Promise<void> {
  const results = await mapRepos(
    created.filter((c) => c.repo.setup),
    async ({ repo, dir }) => {
      progress(`setup ${repo.relPath}: ${repo.setup}`);
      return { repo, ...(await shell(dir, repo.setup!)) };
    },
    4,
  );
  for (const { repo, exitCode, output } of results) {
    const label = `setup ${repo.relPath}: ${repo.setup}`;
    if (!exitCode) print(pc.green(`✓ ${label}`));
    else print(`${pc.yellow(`! ${label} failed (exit ${exitCode})`)}\n${pc.dim(tail(output))}`);
  }
}

export async function add({ ws, cwd, globals }: WorktreeContext, args: string[]): Promise<number> {
  const request = parseAdd(args, cwd);
  const { target, branch } = request;
  if (fs.existsSync(target)) fail(`${target} already exists.`);
  const candidates = await mapRepos(ws.scoped, (repo) => findBranch(repo, branch));
  checkBranch(candidates, request);

  // Every repo is attempted; if any fails, the ones that succeeded are rolled back.
  const outcomes = await mapRepos(candidates, (candidate) =>
    addOne(candidate, request, globals).then(
      (created) => ({ created }),
      (error: unknown) => ({ error }),
    ),
  );
  const created = outcomes.flatMap((o) => ("created" in o ? [o.created] : []));
  const failure = outcomes.find((o) => "error" in o);
  if (failure) {
    await rollback(created, target, branch);
    throw failure.error;
  }

  const config = configPath(ws.root);
  if (fs.existsSync(config)) fs.copyFileSync(config, configPath(target));
  await syncWorkspace(target);

  for (const { warning } of created) if (warning) print(pc.yellow(`! ${warning}`));
  print(pc.green(`✓ Created ${target} on ${branch} with ${repoCount(created.length)}:`));
  for (const { repo, from } of created) print(`  ${repo.relPath}${from ? pc.dim(` from ${from}`) : ""}`);
  if (request.setup) await runSetup(created);
  print(`cd ${target}`);
  return 0;
}

// ── list ────────────────────────────────────────────────────────────────────────────────────────────────────

interface WorktreeGroup {
  branches: Set<string>;
  repos: number;
}

/** Worktrees grouped by the workspace folder they live in: `<dir>/<relPath>` → `<dir>`. The main one comes first. */
async function listWorkspaces(ws: Workspace): Promise<Map<string, WorktreeGroup>> {
  const lists = await mapRepos(ws.repos, worktrees);
  const groups = new Map<string, WorktreeGroup>();
  ws.repos.forEach((repo, i) => {
    for (const entry of lists[i]!) {
      const suffix = `/${repo.relPath}`;
      if (!entry.path.endsWith(suffix)) continue;
      const dir = entry.path.slice(0, -suffix.length);
      const group: WorktreeGroup = groups.get(dir) ?? { branches: new Set(), repos: 0 };
      if (entry.branch) group.branches.add(entry.branch);
      group.repos++;
      groups.set(dir, group);
    }
  });
  return groups;
}

export async function list({ ws }: WorktreeContext): Promise<number> {
  const rows = [...(await listWorkspaces(ws))].map(([dir, g]) => [dir, [...g.branches].join(", ") || pc.red("DETACHED"), String(g.repos)]);
  print(table(["Workspace", "Branch", "Repos"], rows));
  return 0;
}

// ── remove ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Only a folder `git worktree add` created here: removing one also deletes its agent files and config. */
async function findWorkspace(ws: Workspace, target: string): Promise<string> {
  if (samePath(target, ws.root)) fail("Refusing to remove the current workspace.");
  const dir = [...(await listWorkspaces(ws)).keys()].find((d) => samePath(d, target));
  if (!dir || !fs.existsSync(configPath(dir))) fail(`${target} is not a worktree of this workspace.`, "Run `git worktree list` to see them.");
  return dir;
}

export async function remove({ ws, cwd, globals }: WorktreeContext, args: string[]): Promise<number> {
  const { values, positionals } = parse("remove", args, { force: { type: "boolean", short: "f" } });
  const [target, ...extra] = positionals;
  if (!target || extra.length) fail("Usage: git worktree remove [--force] <path>");

  const dir = await findWorkspace(ws, path.resolve(cwd, target));
  const repos = discoverRepos(dir);
  const notLinked = repos.filter((r) => !r.primary);
  if (notLinked.length) fail(`Not linked worktrees, refusing to remove: ${relPaths(notLinked)}`);
  if (!values.force) {
    const dirty = (await repoStates(repos)).filter(({ state }) => hasChanges(state)).map(({ repo }) => repo);
    if (dirty.length) fail(`Uncommitted changes in: ${relPaths(dirty)}`, "Commit or stash them, or pass --force.");
  }

  await mapRepos(repos, (repo) => gitOk(repo.primary!, [...globals, "worktree", "remove", ...(values.force ? ["--force"] : []), repo.absPath]));
  removeWorkspaceFiles(dir);
  const count = plural(repos.length, "worktree");
  if (fs.existsSync(dir)) print(pc.yellow(`! Removed ${count}; ${dir} still has other files, so it was kept.`));
  else print(pc.green(`✓ Removed ${dir} (${count}).`));
  return 0;
}
