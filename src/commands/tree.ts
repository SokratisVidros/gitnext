import pMap from "p-map";
import { git } from "../core/exec.js";
import { describeChanges, repoState, type RepoState } from "../core/repo-state.js";
import { pc, print, table } from "../core/term.js";
import { inFocus, requireWorkspace, type Repo } from "../core/workspace.js";

function syncLabel(s: RepoState): string {
  if (!s.upstream) return pc.dim("no upstream");
  if (!s.ahead && !s.behind) return pc.green("✓ synced");
  return pc.yellow(`↑${s.ahead} ↓${s.behind}`);
}

async function row(repo: Repo, focused: boolean): Promise<string[]> {
  const [state, log] = await Promise.all([repoState(repo), git(repo.absPath, ["log", "-1", "--format=%h %s"])]);
  const changes = describeChanges(state);
  return [
    focused ? repo.relPath : pc.dim(repo.relPath),
    state.branch ? pc.cyan(state.branch) : pc.red("DETACHED"),
    log.exitCode === 0 ? truncate(log.stdout.trim(), 48) : pc.dim("(no commits)"),
    syncLabel(state),
    changes === "clean" ? pc.dim("clean") : pc.yellow(changes),
  ];
}

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export async function treeCommand(): Promise<void> {
  const ws = requireWorkspace();
  const focused = new Set(inFocus(ws.repos, ws.focus));
  const rows = await pMap(ws.repos, (r) => row(r, focused.has(r)), { concurrency: 8 });
  print(table(["Repository", "Branch", "Commit", "Upstream", "Working tree"], rows));
  if (ws.focus.length) print(pc.dim(`\nFocus: ${ws.focus.join(", ")} (dimmed repositories are out of scope)`));
}
