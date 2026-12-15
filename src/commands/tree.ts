import { git } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { inFocus } from "../core/focus.js";
import { orderData, repoItem, type OrderData, type RepoItem, type Report } from "../core/output.js";
import { describeChanges, hasChanges, repoState } from "../core/repo-state.js";
import { table } from "../core/table.js";
import { pc, print } from "../core/term.js";
import { requireWorkspace, type Repo } from "../core/workspace.js";

export interface RepoStatus extends RepoItem {
  inFocus: boolean;
  branch: string | null;
  head: { oid: string; subject: string } | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  /** In-progress merge, rebase, cherry-pick or revert. */
  operation: string | null;
  clean: boolean;
}

export interface StatusData extends OrderData {
  root: string;
  focus: string[];
  repos: RepoStatus[];
}

async function repoStatus(repo: Repo, focused: boolean): Promise<RepoStatus> {
  const [state, log] = await Promise.all([repoState(repo), git(repo.absPath, ["log", "-1", "--format=%H%x00%s"])]);
  const [oid, subject = ""] = log.exitCode === 0 ? log.stdout.trim().split("\0") : [];
  const { branch, upstream, operation, ahead, behind, staged, unstaged, untracked, conflicted } = state;
  return {
    ...repoItem(repo),
    inFocus: focused,
    branch: branch ?? null,
    head: oid ? { oid, subject } : null,
    upstream: upstream ?? null,
    ...{ ahead, behind, staged, unstaged, untracked, conflicted },
    operation: operation ?? null,
    clean: !hasChanges(state) && !operation,
  };
}

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function syncLabel(s: RepoStatus): string {
  if (!s.upstream) return pc.dim("no upstream");
  if (!s.ahead && !s.behind) return pc.green("✓ synced");
  return pc.yellow(`↑${s.ahead} ↓${s.behind}`);
}

const row = (s: RepoStatus) => [
  s.inFocus ? s.name : pc.dim(s.name),
  s.branch ? pc.cyan(s.branch) : pc.red("DETACHED"),
  s.head ? truncate(`${s.head.oid.slice(0, 7)} ${s.head.subject}`, 48) : pc.dim("(no commits)"),
  syncLabel(s),
  s.clean ? pc.dim("clean") : pc.yellow(describeChanges(s)),
];

function statusText({ repos, focus }: StatusData): void {
  print(table(["Repository", "Branch", "Commit", "Upstream", "Working tree"], repos.map(row)));
  if (focus.length) print(pc.dim(`\nFocus: ${focus.join(", ")} (dimmed repositories are out of scope)`));
}

export async function treeCommand(): Promise<Report<StatusData>> {
  const ws = requireWorkspace();
  const focused = new Set(inFocus(ws.repos, ws.focus.patterns));
  const repos = await mapRepos(ws.repos, (r) => repoStatus(r, focused.has(r)));
  const data = { root: ws.root, focus: ws.focus.patterns, ...orderData(ws.repos), repos };
  return { data, items: repos, text: () => statusText(data) };
}
