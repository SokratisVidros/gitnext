// Entry for the git proxy: decide pass-through vs workspace mode, then dispatch.
import { passthrough, type Binary } from "../core/exec.js";
import { loadWorkspace, locate } from "../core/workspace.js";
import { parseGitArgv } from "./argv.js";
import { buildContext, HANDLERS } from "./handlers.js";

/** The proxy script already found the root; consume it so child processes re-detect on their own. */
function workspaceRoot(cwd: string): string | undefined {
  const fromProxy = process.env.GITNEXT_ROOT;
  delete process.env.GITNEXT_ROOT;
  if (fromProxy) return fromProxy;
  const location = locate(cwd);
  return location.kind === "workspace" ? location.root : undefined;
}

/** gh joins in v0.2; explicit GIT_DIR/GIT_WORK_TREE always mean "this one repo". */
const canFanOut = (bin: Binary) => bin === "git" && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE;

export async function runShim(bin: Binary, argv: string[], cwd = process.cwd()): Promise<number> {
  const root = canFanOut(bin) ? workspaceRoot(cwd) : undefined;
  const parsed = root ? parseGitArgv(argv) : "bypass";
  if (!root || parsed === "bypass" || !parsed.command || !HANDLERS[parsed.command]) return passthrough(bin, argv, cwd);

  const ws = loadWorkspace(root, cwd);
  if (!ws.scoped.length) return passthrough(bin, argv, cwd);
  return HANDLERS[parsed.command]!(buildContext(ws, cwd, parsed.globals, parsed.command, parsed.args));
}
