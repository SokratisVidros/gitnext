// Commands that create a repository: run the real one with its own output, then fold the result into the workspace.
import path from "node:path";
import { passthrough, type Binary } from "../core/exec.js";
import { isWithin, samePath } from "../core/files.js";
import { fail, pc, print } from "../core/term.js";
import type { Workspace } from "../core/workspace.js";

export async function runThenSync(bin: Binary, argv: string[], cwd: string, ws: Workspace): Promise<number> {
  const code = passthrough(bin, argv, cwd);
  if (code !== 0) return code;
  const { syncWorkspace } = await import("../setup/sync.js");
  const { changed } = await syncWorkspace(ws.root);
  print(pc.dim(`gitnext: workspace synced${changed.length ? ` (updated ${changed.join(", ")})` : ""}`));
  return 0;
}

const INIT_VALUE_FLAGS = new Set(["-b", "--initial-branch", "--template", "--object-format", "--ref-format", "--separate-git-dir"]);

/** The folder `git init` would turn into a repository. */
function initTarget(args: string[], cwd: string): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return path.resolve(cwd, args[i + 1] ?? ".");
    if (INIT_VALUE_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) return path.resolve(cwd, arg);
  }
  return cwd;
}

/** A `.git` above the workspace's repos would hide them: every git call there would see that one repository. */
export function checkInit(args: string[], cwd: string, ws: Workspace): void {
  const target = initTarget(args, cwd);
  const holdsRepos = ws.repos.some((r) => isWithin(target, r.absPath) && !samePath(target, r.absPath));
  const isRoot = samePath(target, ws.root);
  if (!isRoot && !(isWithin(ws.root, target) && holdsRepos)) return;
  fail(
    `${target} ${isRoot ? "is a gitnext workspace" : "holds other repositories"}; a repository there would hide the ones inside it.`,
    "git already works here across every repository. To add one: `git init <new-folder>`.",
  );
}
