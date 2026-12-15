// Workspace model: locate the root, discover nested repos, apply focus scope, order by dependencies.
import fs from "node:fs";
import path from "node:path";
import { MARKER, readConfig, type Config } from "./config.js";
import { isWithin, readText, realpath } from "./files.js";
import { fail, GitnextError } from "./term.js";

export const FOCUS_FILE = ".gitnext-focus";
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "__pycache__"]);

export interface Repo {
  name: string;
  relPath: string;
  absPath: string;
  gitDir: string;
  /** Main checkout, when this repo is a linked worktree. */
  primary?: string;
  dependsOn: string[];
}

export interface Workspace {
  root: string;
  config: Config;
  repos: Repo[];
  focus: string[];
  /** Repos in focus and under the current directory: what fan-out commands act on. */
  scoped: Repo[];
}

export type Location = { kind: "repo" | "workspace"; root: string } | { kind: "none" };

/** Walks up from `cwd`: whichever comes first, a `.git` or a `.gitnext.yaml`, decides the mode. */
export function locate(cwd: string): Location {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return { kind: "repo", root: dir };
    if (fs.existsSync(path.join(dir, MARKER))) return { kind: "workspace", root: dir };
    if (dir === path.dirname(dir)) return { kind: "none" };
  }
}

function readGitDir(dir: string): Pick<Repo, "gitDir" | "primary"> | undefined {
  const dotGit = path.join(dir, ".git");
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isDirectory()) return { gitDir: dotGit };

  const target = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) ?? "")?.[1]?.trim();
  if (!target) return undefined;
  const gitDir = path.resolve(dir, target);
  const commonDir = readText(path.join(gitDir, "commondir"))?.trim();
  if (!commonDir) return { gitDir };
  const common = path.resolve(gitDir, commonDir);
  return { gitDir, primary: path.basename(common) === ".git" ? path.dirname(common) : undefined };
}

export function discoverRepos(root: string, maxDepth = 5): Repo[] {
  const found: Repo[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const git = readGitDir(absPath);
      if (git) {
        const relPath = path.relative(root, absPath).split(path.sep).join("/");
        found.push({ name: entry.name, relPath, absPath, ...git, dependsOn: [] });
      } else if (depth < maxDepth) {
        walk(absPath, depth + 1);
      }
    }
  };
  walk(root, 1);
  return dropDuplicateWorktrees(found).sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** A linked worktree whose main checkout is also in the workspace is the same repo twice. */
function dropDuplicateWorktrees(repos: Repo[]): Repo[] {
  const mains = new Set(repos.filter((r) => !r.primary).map((r) => realpath(r.absPath)));
  return repos.filter((r) => !r.primary || !mains.has(realpath(r.primary)));
}

/** The persisted focus (what agent config files describe). */
export function readFocusFile(root: string): string[] {
  return (readText(path.join(root, FOCUS_FILE)) ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

/** The effective focus for this process: ACTIVE_REPOS wins over the file. */
export function readFocus(root: string): string[] {
  const fromEnv = process.env.ACTIVE_REPOS?.trim();
  return fromEnv ? fromEnv.split(/[\s,]+/).filter(Boolean) : readFocusFile(root);
}

export function matchesPattern(repo: Repo, pattern: string): boolean {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  return repo.name === p || repo.relPath === p || repo.relPath.startsWith(`${p}/`);
}

export const inFocus = (repos: Repo[], patterns: string[]) =>
  patterns.length ? repos.filter((r) => patterns.some((p) => matchesPattern(r, p))) : repos;

/** Resolves a `depends_on` reference (relPath or unique basename) to a relPath. */
export function resolveRef(repos: Repo[], ref: string): string | undefined {
  if (repos.some((r) => r.relPath === ref)) return ref;
  const byName = repos.filter((r) => r.name === ref);
  return byName.length === 1 ? byName[0]!.relPath : undefined;
}

export function loadWorkspace(root: string, cwd = root): Workspace {
  const config = readConfig(root);
  const discovered = discoverRepos(root, config.maxDepth);
  const repos = discovered.map((repo) => {
    const entry = config.repos[repo.relPath];
    const refs = [...(entry?.depends_on ?? []), ...(entry?.inferred ?? [])];
    const dependsOn = new Set(refs.map((ref) => resolveRef(discovered, ref)));
    return { ...repo, dependsOn: [...dependsOn].filter((rel): rel is string => !!rel && rel !== repo.relPath) };
  });
  const focus = readFocus(root);
  const scopeDir = repos.some((r) => isWithin(r.absPath, cwd)) ? root : cwd;
  const scoped = inFocus(repos, focus).filter((r) => isWithin(scopeDir, r.absPath));
  return { root, config, repos, focus, scoped };
}

/** gitnext's own commands work from anywhere in the workspace, including inside a repo. */
export function findWorkspaceRoot(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, MARKER))) return dir;
    if (dir === path.dirname(dir)) return undefined;
  }
}

export function requireWorkspace(cwd = process.cwd()): Workspace {
  const root = findWorkspaceRoot(cwd);
  if (!root) fail("Not inside a gitnext workspace.", "Run `gitnext init` in the folder that contains your repositories.");
  return loadWorkspace(root, cwd);
}

/** Kahn's algorithm: upstream repos first, ties broken by relPath so output is deterministic. */
export function topologicalOrder(repos: Repo[]): Repo[] {
  const sorted = [...repos].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const known = new Set(sorted.map((r) => r.relPath));
  const pending = new Map(sorted.map((r) => [r.relPath, new Set(r.dependsOn.filter((d) => known.has(d)))]));
  const order: Repo[] = [];
  while (pending.size) {
    const ready = sorted.find((r) => pending.get(r.relPath)?.size === 0);
    if (!ready) {
      throw new GitnextError(
        `Dependency cycle between: ${[...pending.keys()].join(", ")}`,
        "Break the cycle by editing depends_on in .gitnext.yaml.",
      );
    }
    order.push(ready);
    pending.delete(ready.relPath);
    for (const deps of pending.values()) deps.delete(ready.relPath);
  }
  return order;
}

export function safeTopologicalOrder(repos: Repo[]): { order?: Repo[]; error?: string } {
  try {
    return { order: topologicalOrder(repos) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
