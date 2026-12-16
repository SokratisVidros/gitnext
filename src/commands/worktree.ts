// Parallel multi-repo workspaces: one linked worktree per in-scope repo, same nested layout, one branch.
import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import slugify from "@sindresorhus/slugify";
import { configPath } from "../core/config.js";
import { fetchBase, resolveBase } from "../core/base.js";
import { git, gitOk, shell } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { samePath } from "../core/files.js";
import type { Item, Report } from "../core/output.js";
import { hasChanges, repoStates, worktrees } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { fail, pc, plural, print, progress, relPaths, repoCount } from "../core/term.js";
import { discoverRepos, requireWorkspace, type Repo, type Workspace } from "../core/workspace.js";
import { removeWorkspaceFiles, syncWorkspace } from "../setup/sync.js";

export const defaultWorktreeDir = (root: string, branch: string) =>
  path.join(path.dirname(root), `${path.basename(root)}--${slugify(branch)}`);

interface Created {
  repo: Repo;
  dir: string;
  newBranch: boolean;
  /** Start point of a new branch: --from, else the repo's base branch, else HEAD. */
  from: string | null;
  /** The base could not be fetched, so the branch starts from the last fetched one. */
  warning?: string;
}

/** A new branch starts from --from, else the repo's base branch (fetched first unless `fetch` is false), else HEAD. */
async function startPoint(repo: Repo, { from, fetch }: AddOptions): Promise<{ start: string; warning?: string }> {
  if (from) return { start: from };
  const base = await resolveBase(repo);
  if (!base) return { start: "HEAD" };
  const error = fetch === false ? undefined : await fetchBase(repo, base);
  return { start: base.ref, warning: error && `${repo.relPath}: ${error}; branching from the last fetched ${base.ref}` };
}

async function addOne(repo: Repo, dir: string, branch: string, options: AddOptions): Promise<Created> {
  const exists = (await git(repo.absPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).exitCode === 0;
  if (exists) {
    await gitOk(repo.absPath, ["worktree", "add", dir, branch]);
    return { repo, dir, newBranch: false, from: null };
  }
  const { start, warning } = await startPoint(repo, options);
  // --no-track: a new feature branch must not push to origin/main; `git push` sets its upstream later.
  await gitOk(repo.absPath, ["worktree", "add", "--no-track", "-b", branch, dir, start]);
  return { repo, dir, newBranch: true, from: start, warning };
}

export interface SetupRun {
  command: string;
  exitCode: number;
  /** The end of the output, only when the command failed. */
  output?: string;
}

const tail = (text: string, max = 4000) => (text.length > max ? `…${text.slice(-max)}` : text);

/** Runs each repo's `setup` in its new worktree. Failures are reported, never rolled back. */
async function runSetup(created: Created[]): Promise<Map<Repo, SetupRun>> {
  const runs = await mapRepos(
    created.filter((c) => c.repo.setup),
    async ({ repo, dir }): Promise<[Repo, SetupRun]> => {
      const command = repo.setup!;
      progress(`setup ${repo.relPath}: ${command}`);
      const { exitCode, output } = await shell(dir, command);
      return [repo, { command, exitCode, ...(exitCode ? { output: tail(output) } : {}) }];
    },
    4,
  );
  return new Map(runs);
}

function setupText(repos: WorktreeAddData["repos"]): void {
  for (const { name, setup } of repos) {
    if (!setup) continue;
    if (!setup.exitCode) p.log.success(`setup ${name}: ${setup.command}`);
    else p.log.warn(`setup ${name}: ${setup.command} failed (exit ${setup.exitCode})\n${pc.dim(setup.output ?? "")}`);
  }
}

async function rollback(created: Created[], target: string, branch: string): Promise<void> {
  for (const { repo, dir, newBranch } of created.reverse()) {
    await git(repo.absPath, ["worktree", "remove", "--force", dir]);
    if (newBranch) await git(repo.absPath, ["branch", "-D", branch]);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

export interface WorktreeAddData {
  path: string;
  branch: string;
  warnings: string[];
  repos: (Item & { newBranch: boolean; from: string | null; setup: SetupRun | null })[];
}

interface AddOptions {
  dir?: string;
  from?: string;
  setup?: boolean;
  fetch?: boolean;
}

export async function worktreeAdd(
  branch: string,
  options: AddOptions,
  ws: Workspace = requireWorkspace(),
): Promise<Report<WorktreeAddData>> {
  if (!ws.scoped.length) fail("No repositories in scope.");
  const target = path.resolve(options.dir ?? defaultWorktreeDir(ws.root, branch));
  if (fs.existsSync(target)) fail(`${target} already exists.`);

  // Every repo is attempted; if any fails, the ones that succeeded are rolled back.
  const outcomes = await mapRepos(ws.scoped, (repo) =>
    addOne(repo, path.join(target, repo.relPath), branch, options).then(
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
  const warnings = created.flatMap((c) => (c.warning ? [c.warning] : []));

  const config = configPath(ws.root);
  if (fs.existsSync(config)) fs.copyFileSync(config, configPath(target));
  await syncWorkspace(target);

  const setups = options.setup === false ? new Map<Repo, SetupRun>() : await runSetup(created);
  const repos = created.map(({ repo, dir, newBranch, from }) => ({
    name: repo.relPath,
    path: dir,
    newBranch,
    from,
    setup: setups.get(repo) ?? null,
  }));
  return {
    data: { path: target, branch, warnings, repos },
    items: [{ name: branch, path: target }],
    text: () => {
      warnings.forEach((w) => p.log.warn(w));
      p.log.success(`Created ${target} on ${pc.cyan(branch)} with ${repoCount(repos.length)}:`);
      print(repos.map((r) => `  ${r.name}${r.from ? pc.dim(` from ${r.from}`) : ""}`).join("\n"));
      setupText(repos);
      p.log.info(`cd ${target}`);
    },
  };
}

interface WorktreeGroup {
  branches: Set<string>;
  repos: number;
}

/** Linked worktrees grouped by the workspace folder they live in: `<dir>/<relPath>` → `<dir>`. */
export async function listWorkspaces(ws: Workspace): Promise<Map<string, WorktreeGroup>> {
  const lists = await mapRepos(ws.repos, worktrees);
  const groups = new Map<string, WorktreeGroup>();
  ws.repos.forEach((repo, i) => {
    for (const entry of lists[i]!) {
      const suffix = `/${repo.relPath}`;
      if (samePath(entry.path, repo.absPath) || !entry.path.endsWith(suffix)) continue;
      const dir = entry.path.slice(0, -suffix.length);
      const group: WorktreeGroup = groups.get(dir) ?? { branches: new Set(), repos: 0 };
      if (entry.branch) group.branches.add(entry.branch);
      group.repos++;
      groups.set(dir, group);
    }
  });
  return groups;
}

export interface WorktreeListItem extends Item {
  branches: string[];
  repos: number;
}

export async function worktreeList(): Promise<Report<{ workspaces: WorktreeListItem[] }>> {
  const groups = await listWorkspaces(requireWorkspace());
  const workspaces = [...groups].map(([dir, g]) => ({ name: [...g.branches][0] ?? "", path: dir, branches: [...g.branches], repos: g.repos }));
  return {
    data: { workspaces },
    items: workspaces,
    text: () => {
      if (!workspaces.length) return print(pc.dim("No worktree workspaces. Create one with `gitnext worktree add <branch>`."));
      const rows = workspaces.map((w) => [w.path, w.branches.join(", ") || pc.red("DETACHED"), String(w.repos)]);
      print(table(["Workspace", "Branch", "Repos"], rows));
    },
  };
}

function resolveWorkspaceDir(ws: Workspace, target: string): string {
  const candidates = [path.resolve(target), defaultWorktreeDir(ws.root, target)];
  const dir = candidates.find((c) => fs.existsSync(c));
  if (!dir) fail(`No worktree workspace at ${candidates.join(" or ")}.`);
  if (samePath(dir, ws.root)) fail("Refusing to remove the current workspace.");
  return dir;
}

export interface WorktreeRemoveData {
  path: string;
  removed: string[];
  /** The folder still holds files gitnext did not create. */
  kept: boolean;
}

export async function worktreeRemove(
  target: string,
  options: { force?: boolean },
  ws: Workspace = requireWorkspace(),
): Promise<Report<WorktreeRemoveData>> {
  const dir = resolveWorkspaceDir(ws, target);
  const repos = discoverRepos(dir);
  const notLinked = repos.filter((r) => !r.primary);
  if (notLinked.length) fail(`Not linked worktrees, refusing to remove: ${relPaths(notLinked)}`);

  if (!options.force) {
    const states = await repoStates(repos);
    const dirty = states.filter(({ state }) => hasChanges(state)).map(({ repo }) => repo);
    if (dirty.length) fail(`Uncommitted changes in: ${relPaths(dirty)}`, "Commit or stash them, or pass --force.");
  }

  await mapRepos(repos, (repo) => gitOk(repo.primary!, ["worktree", "remove", ...(options.force ? ["--force"] : []), repo.absPath]));
  removeWorkspaceFiles(dir);

  const data = { path: dir, removed: repos.map((r) => r.relPath), kept: fs.existsSync(dir) };
  return {
    data,
    items: [{ name: path.basename(dir), path: dir }],
    text: () => {
      const count = plural(repos.length, "worktree");
      if (data.kept) p.log.warn(`Removed ${count}; ${dir} still has other files, so it was kept.`);
      else p.log.success(`Removed ${dir} (${count}).`);
    },
  };
}
