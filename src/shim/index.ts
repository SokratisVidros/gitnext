// Entry for the git proxy: decide pass-through vs workspace mode, then dispatch.
import { passthrough, ROOT_ENV, type Binary } from "../core/exec.js";
import { loadWorkspace, locate } from "../core/workspace.js";
import { parseGitArgv, wantsHelp, type GitArgv } from "./argv.js";
import { buildContext, CREATES_REPO, HANDLERS } from "./handlers.js";

/** The proxy script already found the root; `gitnext git` finds it here. */
function workspaceRoot(cwd: string): string | undefined {
  const fromProxy = process.env[ROOT_ENV];
  if (fromProxy) return fromProxy;
  const location = locate(cwd);
  return location.kind === "workspace" ? location.root : undefined;
}

/** Git pointed at one repo (flags or env) is never fanned out. */
const targetsSingleRepo = (parsed: GitArgv) => parsed.targetsRepo || !!process.env.GIT_DIR || !!process.env.GIT_WORK_TREE;

export async function runShim(bin: Binary, argv: string[], cwd = process.cwd()): Promise<number> {
  if (bin === "gh") {
    const root = workspaceRoot(cwd);
    if (!root) return passthrough("gh", argv, cwd);
    // Loaded on demand so handled git calls never pay for the PR flow and workspace sync.
    const { runGh } = await import("./gh.js");
    return runGh(argv, root, cwd);
  }
  const parsed = parseGitArgv(argv);
  const handler = parsed.command ? HANDLERS[parsed.command] : undefined;
  const root = handler && !targetsSingleRepo(parsed) ? workspaceRoot(cwd) : undefined;
  if (!handler || !root) return passthrough("git", argv, cwd);

  const ws = loadWorkspace(root, cwd);
  // Most git commands print their help only inside a repository.
  if (wantsHelp(parsed.args)) return passthrough("git", argv, ws.scoped[0]?.absPath ?? cwd);
  if (!ws.scoped.length && !CREATES_REPO.has(parsed.command!)) return passthrough("git", argv, cwd);
  return handler(buildContext(ws, cwd, { ...parsed, command: parsed.command! }));
}
