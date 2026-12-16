// Workspace model: locate the root, discover nested repos, apply focus scope, order by dependencies.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG, MARKER, readConfig, type Config } from "./config.js";
import { isWithin, readText, realpath } from "./files.js";
import { inFocus, readFocus, type Focus } from "./focus.js";
import { fail } from "./term.js";

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "__pycache__"]);

export interface Repo {
  name: string;
  relPath: string;
  absPath: string;
  gitDir: string;
  /** Main checkout, when this repo is a linked worktree. */
  primary?: string;
  dependsOn: string[];
  baseBranch?: string;
  setup?: string;
}

export interface Workspace {
  root: string;
  repos: Repo[];
  focus: Focus;
  /** Repos in focus and under the current directory: what fan-out commands act on. */
  scoped: Repo[];
  config: Config;
}

/** Nearest directory at or above `cwd` for which `match` returns a result. */
function walkUp<T>(cwd: string, match: (dir: string) => T | undefined): T | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const found = match(dir);
    if (found !== undefined) return found;
    if (dir === path.dirname(dir)) return undefined;
  }
}

const has = (dir: string, name: string) => fs.existsSync(path.join(dir, name));

type Location = { kind: "repo" | "workspace"; root: string } | { kind: "none" };

/** Whichever comes first walking up, a `.git` or a `.gitnext.yaml`, decides the mode. */
export const locate = (cwd: string): Location =>
  walkUp<Location>(cwd, (dir) => {
    if (has(dir, ".git")) return { kind: "repo", root: dir };
    if (has(dir, MARKER)) return { kind: "workspace", root: dir };
    return undefined;
  }) ?? { kind: "none" };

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

export function discoverRepos(root: string, maxDepth = DEFAULT_CONFIG.maxDepth): Repo[] {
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
  if (!repos.some((r) => r.primary)) return repos;
  const mains = new Set(repos.filter((r) => !r.primary).map((r) => realpath(r.absPath)));
  return repos.filter((r) => !r.primary || !mains.has(realpath(r.primary)));
}

/** A `depends_on` reference is a relPath or a unique basename. */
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
    return {
      ...repo,
      dependsOn: [...dependsOn].filter((rel): rel is string => !!rel && rel !== repo.relPath),
      baseBranch: entry?.base_branch,
      setup: entry?.setup,
    };
  });
  const focus = readFocus(root);
  const scopeDir = repos.some((r) => isWithin(r.absPath, cwd)) ? root : cwd;
  const scoped = inFocus(repos, focus.patterns).filter((r) => isWithin(scopeDir, r.absPath));
  return { root, repos, focus, scoped, config };
}

/** Nearest `.gitnext.yaml` at or above `cwd`, including from inside a repo. */
export const findWorkspaceRoot = (cwd = process.cwd()) => walkUp(cwd, (dir) => (has(dir, MARKER) ? dir : undefined));

/** gitnext's own commands work from anywhere in the workspace, including inside a repo. */
export function requireWorkspace(cwd = process.cwd()): Workspace {
  const root = findWorkspaceRoot(cwd);
  if (!root) fail("Not inside a gitnext workspace.", "Run `gitnext init` in the folder that contains your repositories.");
  return loadWorkspace(root, cwd);
}

type Ordering = { order: Repo[]; error?: undefined } | { order?: undefined; error: string };

/** Kahn's algorithm: upstream repos first, ties broken by relPath so output is deterministic. */
export function topologicalOrder(repos: Repo[]): Ordering {
  const sorted = [...repos].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const known = new Set(sorted.map((r) => r.relPath));
  const pending = new Map(sorted.map((r) => [r.relPath, new Set(r.dependsOn.filter((d) => known.has(d)))]));
  const order: Repo[] = [];
  while (pending.size) {
    const ready = sorted.find((r) => pending.get(r.relPath)?.size === 0);
    if (!ready) return { error: `Dependency cycle between: ${[...pending.keys()].join(", ")}. Edit depends_on in ${MARKER}.` };
    order.push(ready);
    pending.delete(ready.relPath);
    for (const deps of pending.values()) deps.delete(ready.relPath);
  }
  return { order };
}
