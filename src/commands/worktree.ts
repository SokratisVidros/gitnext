// Parallel multi-repo workspaces: one linked worktree per in-scope repo, same nested layout, one branch.
import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import slugify from "@sindresorhus/slugify";
import { MARKER } from "../core/config.js";
import { fetchBase, resolveBase } from "../core/base.js";
import { git, gitOk, shell } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { realpath } from "../core/files.js";
import type { Item, Report } from "../core/output.js";
import { hasChanges, repoStates } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { fail, pc, plural, print, progress, repoCount } from "../core/term.js";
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
}

async function addOne(repo: Repo, dir: string, branch: string, from?: string): Promise<Created> {
  const exists = (await git(repo.absPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).exitCode === 0;
  if (exists) {
    await gitOk(repo.absPath, ["worktree", "add", dir, branch]);
    return { repo, dir, newBranch: false, from: null };
  }
  const start = from ?? (await resolveBase(repo))?.ref ?? "HEAD";
  // --no-track: a new feature branch must not push to origin/main; `git push` sets its upstream later.
  await gitOk(repo.absPath, ["worktree", "add", "--no-track", "-b", branch, dir, start]);
  return { repo, dir, newBranch: true, from: start };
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

/** Fetches each repo's base branch before new branches start from it. Failures only warn. */
async function fetchBases(repos: Repo[]): Promise<string[]> {
  const errors = await mapRepos(repos, async (repo) => {
    const base = await resolveBase(repo);
    const error = base && (await fetchBase(repo, base));
    return error && `${repo.relPath}: ${error}; branching from the last fetched ${base.ref}`;
  });
  return errors.filter((e): e is string => !!e);
}

export interface WorktreeAddData {
  path: string;
  branch: string;
  warnings: string[];
  repos: (Item & { newBranch: boolean; from: string | null; setup: SetupRun | null })[];
}

export async function worktreeAdd(
  branch: string,
  options: { dir?: string; from?: string; setup?: boolean; fetch?: boolean },
  ws: Workspace = requireWorkspace(),
): Promise<Report<WorktreeAddData>> {
  if (!ws.scoped.length) fail("No repositories in scope.");
  const target = path.resolve(options.dir ?? defaultWorktreeDir(ws.root, branch));
  if (fs.existsSync(target)) fail(`${target} already exists.`);

  const warnings = options.from || options.fetch === false ? [] : await fetchBases(ws.scoped);
  const created: Created[] = [];
  try {
    for (const repo of ws.scoped) created.push(await addOne(repo, path.join(target, repo.relPath), branch, options.from));
  } catch (error) {
    await rollback(created, target, branch);
    throw error;
  }

  const config = path.join(ws.root, MARKER);
  if (fs.existsSync(config)) fs.copyFileSync(config, path.join(target, MARKER));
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

interface Entry {
  path: string;
  branch?: string;
}

function parseWorktreeList(porcelain: string): Entry[] {
  return porcelain
    .split("\n\n")
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
    }))
    .filter((e) => e.path);
}

interface WorktreeGroup {
  branches: Set<string>;
  repos: number;
}

/** Linked worktrees grouped by the workspace folder they live in: `<dir>/<relPath>` → `<dir>`. */
export async function listWorkspaces(ws: Workspace): Promise<Map<string, WorktreeGroup>> {
  const lists = await mapRepos(ws.repos, (r) => git(r.absPath, ["worktree", "list", "--porcelain"]));
  const groups = new Map<string, WorktreeGroup>();
  ws.repos.forEach((repo, i) => {
    for (const entry of parseWorktreeList(lists[i]!.stdout)) {
      const suffix = `/${repo.relPath}`;
      if (realpath(entry.path) === realpath(repo.absPath) || !entry.path.endsWith(suffix)) continue;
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
  if (realpath(dir) === realpath(ws.root)) fail("Refusing to remove the current workspace.");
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
  if (notLinked.length) fail(`Not linked worktrees, refusing to remove: ${notLinked.map((r) => r.relPath).join(", ")}`);

  if (!options.force) {
    const states = await repoStates(repos);
    const dirty = states.filter(({ state }) => hasChanges(state)).map(({ repo }) => repo);
    if (dirty.length) fail(`Uncommitted changes in: ${dirty.map((r) => r.relPath).join(", ")}`, "Commit or stash them, or pass --force.");
  }

  for (const repo of repos) {
    await gitOk(repo.primary!, ["worktree", "remove", ...(options.force ? ["--force"] : []), repo.absPath]);
  }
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
