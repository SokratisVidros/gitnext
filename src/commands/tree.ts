import { git } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { inFocus } from "../core/focus.js";
import { describeChanges, repoState, type RepoState } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { pc, print } from "../core/term.js";
import { requireWorkspace, type Repo } from "../core/workspace.js";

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
  const { patterns } = ws.focus;
  const focused = new Set(inFocus(ws.repos, patterns));
  const rows = await mapRepos(ws.repos, (r) => row(r, focused.has(r)));
  print(table(["Repository", "Branch", "Commit", "Upstream", "Working tree"], rows));
  if (patterns.length) print(pc.dim(`\nFocus: ${patterns.join(", ")} (dimmed repositories are out of scope)`));
}
