// Parallel multi-repo workspaces: one linked worktree per in-scope repo, same nested layout, one branch.
import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import slugify from "@sindresorhus/slugify";
import pMap from "p-map";
import { MARKER } from "../core/config.js";
import { git, gitOk } from "../core/exec.js";
import { pruneEmptyDirs, realpath } from "../core/files.js";
import { hasChanges, repoStates } from "../core/repo-state.js";
import { fail, pc, plural, print, table } from "../core/term.js";
import { discoverRepos, FOCUS_FILE, requireWorkspace, type Repo, type Workspace } from "../core/workspace.js";
import { HARNESS_TARGETS } from "../harness/index.js";
import { syncWorkspace } from "./sync.js";

export const defaultWorktreeDir = (root: string, branch: string) =>
  path.join(path.dirname(root), `${path.basename(root)}--${slugify(branch)}`);

interface Created {
  repo: Repo;
  dir: string;
  newBranch: boolean;
}

async function addOne(repo: Repo, dir: string, branch: string, from?: string): Promise<Created> {
  const exists = (await git(repo.absPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).exitCode === 0;
  const args = exists ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, ...(from ? [from] : [])];
  await gitOk(repo.absPath, args);
  return { repo, dir, newBranch: !exists };
}

async function rollback(created: Created[], target: string, branch: string): Promise<void> {
  for (const { repo, dir, newBranch } of created.reverse()) {
    await git(repo.absPath, ["worktree", "remove", "--force", dir]);
    if (newBranch) await git(repo.absPath, ["branch", "-D", branch]);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

export async function worktreeAdd(branch: string, options: { dir?: string; from?: string }, ws: Workspace = requireWorkspace()): Promise<string> {
  if (!ws.scoped.length) fail("No repositories in scope.");
  const target = path.resolve(options.dir ?? defaultWorktreeDir(ws.root, branch));
  if (fs.existsSync(target)) fail(`${target} already exists.`);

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

  p.log.success(`Created ${target} on ${pc.cyan(branch)} with ${plural(created.length, "repository", "repositories")}:`);
  print(created.map((c) => `  ${c.repo.relPath}`).join("\n"));
  p.log.info(`cd ${target}`);
  return target;
}

interface Entry {
  path: string;
  branch?: string;
}

export function parseWorktreeList(porcelain: string): Entry[] {
  return porcelain
    .split("\n\n")
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
    }))
    .filter((e) => e.path);
}

/** Linked worktrees grouped by the workspace folder they live in: `<dir>/<relPath>` → `<dir>`. */
export async function listWorkspaces(ws: Workspace): Promise<Map<string, { branches: Set<string>; repos: number }>> {
  const lists = await pMap(ws.repos, (r) => git(r.absPath, ["worktree", "list", "--porcelain"]), { concurrency: 8 });
  const groups = new Map<string, { branches: Set<string>; repos: number }>();
  ws.repos.forEach((repo, i) => {
    for (const entry of parseWorktreeList(lists[i]!.stdout)) {
      const suffix = `/${repo.relPath}`;
      if (realpath(entry.path) === realpath(repo.absPath) || !entry.path.endsWith(suffix)) continue;
      const dir = entry.path.slice(0, -suffix.length);
      const group = groups.get(dir) ?? { branches: new Set<string>(), repos: 0 };
      if (entry.branch) group.branches.add(entry.branch);
      group.repos++;
      groups.set(dir, group);
    }
  });
  return groups;
}

export async function worktreeList(): Promise<void> {
  const groups = await listWorkspaces(requireWorkspace());
  if (!groups.size) return print(pc.dim("No worktree workspaces. Create one with `gitnext worktree add <branch>`."));
  const rows = [...groups].map(([dir, g]) => [dir, [...g.branches].join(", ") || pc.red("DETACHED"), String(g.repos)]);
  print(table(["Workspace", "Branch", "Repos"], rows));
}

function resolveWorkspaceDir(ws: Workspace, target: string): string {
  const candidates = [path.resolve(target), defaultWorktreeDir(ws.root, target)];
  const dir = candidates.find((c) => fs.existsSync(c));
  if (!dir) fail(`No worktree workspace at ${candidates.join(" or ")}.`);
  if (realpath(dir) === realpath(ws.root)) fail("Refusing to remove the current workspace.");
  return dir;
}

export async function worktreeRemove(target: string, options: { force?: boolean }, ws: Workspace = requireWorkspace()): Promise<void> {
  const dir = resolveWorkspaceDir(ws, target);
  const repos = discoverRepos(dir);
  const notLinked = repos.filter((r) => !r.primary);
  if (notLinked.length) fail(`Not linked worktrees, refusing to remove: ${notLinked.map((r) => r.relPath).join(", ")}`);

  if (!options.force) {
    const states = await repoStates(repos);
    const dirty = repos.filter((_, i) => hasChanges(states[i]!));
    if (dirty.length) fail(`Uncommitted changes in: ${dirty.map((r) => r.relPath).join(", ")}`, "Commit or stash them, or pass --force.");
  }

  for (const repo of repos) {
    await gitOk(repo.primary!, ["worktree", "remove", ...(options.force ? ["--force"] : []), repo.absPath]);
  }
  for (const file of [MARKER, FOCUS_FILE, ...HARNESS_TARGETS.map((t) => t.path)]) fs.rmSync(path.join(dir, file), { force: true });
  pruneEmptyDirs(dir);

  if (fs.existsSync(dir)) p.log.warn(`Removed ${plural(repos.length, "worktree")}; ${dir} still has other files, so it was kept.`);
  else p.log.success(`Removed ${dir} (${plural(repos.length, "worktree")}).`);
}
