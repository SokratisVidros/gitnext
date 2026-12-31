// What coding agents are told about the workspace. Pure functions of the workspace model.
import { inFocus } from "../core/focus.js";
import { topologicalOrder, type Workspace } from "../core/workspace.js";

const code = (s: string) => `\`${s}\``;

function repoTable(ws: Workspace): string {
  if (!ws.repos.length) return "_No repositories discovered yet. Clone repos into this folder with `git clone`._";
  const rows = ws.repos.map((r) => `| ${code(r.relPath)} | ${r.dependsOn.map(code).join(", ") || "—"} |`);
  return ["| Repository | Depends on |", "| --- | --- |", ...rows].join("\n");
}

/** Only with dependencies: without them the order would be alphabetical and mean nothing. */
function dependencyRules(ws: Workspace): string {
  if (!ws.repos.some((r) => r.dependsOn.length)) return "";
  const { order, error } = topologicalOrder(ws.repos);
  return `
Merge order (upstream first): ${order ? order.map((r) => code(r.relPath)).join(" → ") : `⚠️ ${error}`}

When a change spans repositories, start upstream, then check the repositories that depend on it.
`;
}

function focusSection(ws: Workspace): string {
  const focus = ws.focus.saved;
  const change = "Change it (`gitnext focus <repo|folder>...`, `gitnext focus --clear`) only if the user asks.";
  if (!focus.length) return `No focus is set: every repository is in scope. ${change}`;
  return [
    "Only edit files and run git commands in these repositories. Treat every other one as read-only.",
    "",
    ...inFocus(ws.repos, focus).map((r) => `- ${code(r.relPath)}`),
    "",
    change,
  ].join("\n");
}

/** Loaded into every agent session, so it holds only what an agent can't guess or learn from an error message. */
export function renderRules(ws: Workspace): string {
  return `# gitnext workspace

This folder holds ${ws.repos.length} independent Git repositories and is not one itself. From here, the \`git\` and \`gh\` commands below act on every repository in scope. Inside a repository they are plain git and gh.

- **Any other command** (\`stash\`, \`show\`, \`merge\`, \`grep\`, \`blame\`, \`cherry-pick\`...) fails here with "not a git repository". Run it in one repository: \`git -C <repo> <command>\`, or \`cd <repo>\` first for gh.
- **Paths in output are relative to their repository**: \`src/a.ts\` under \`=== REPO: api ===\` is \`api/src/a.ts\`. Paths you pass start from the current folder.
- **Before editing a repository**, read its own \`AGENTS.md\` or \`CLAUDE.md\`. Run its tests and scripts from its folder.

## Repositories

${repoTable(ws)}
${dependencyRules(ws)}
## Focus

${focusSection(ws)}

## Working across repositories

- \`gitnext tree -o json\`: every repository's branch, changes, ahead/behind and dependencies. Start here.
- \`git switch -c <branch>\`: the same branch in every repository.
- \`git status\`, \`git diff\`: only repositories with something to show.
- \`git add <repo>/<path>\`, then \`git commit -m "..."\`: commits every repository with staged changes. \`git add -A\` stages all of them.
- \`git log <repo>/<path>\`: a path's history. Without a path, every repository's log.
- \`git fetch\`, then \`git rebase origin/HEAD\`: updates each repository to its own base branch, which may not be \`main\`. Prefer it to \`git pull\`, which fails on branches without an upstream. Conflicts are aborted and reported; redo those rebases inside the repository.
- \`git push\`: only repositories with new commits. After rebasing pushed branches, add \`--force-with-lease\`.
- \`git restore\` and \`git checkout -- <path>\` need a path inside one repository. For \`git reset --hard\` or \`git reset <commit>\`, use \`git -C <repo>\`. \`--all-repos\` runs them everywhere; use it only if the user asks.
- \`git worktree add -b <branch> ../<folder>\`: a parallel copy of the workspace, branched from each base branch. Remove it with \`git worktree remove ../<folder>\`.
- \`git clone <url>\`: also adds the repository to this workspace.

## Pull requests

- \`gh pr create --fill\` (or \`--title\` and \`--body\`): pushes, opens one pull request per changed repository and links them. Safe to rerun.
- \`gh pr checks\`, \`gh pr view\`, \`gh pr diff\`: the current branch's pull requests. \`gh pr status\`, \`gh pr list\`: all of them.
- \`gh pr merge --squash\`: merges them upstream first, once all are ready. Only if the user asks.

If \`git status\` fails here, or shows one repository instead of all, run \`gitnext doctor\` and report what it says.
`;
}

export function renderCodeWorkspace(ws: Workspace): string {
  const folders = [{ name: "workspace", path: "." }, ...ws.repos.map((r) => ({ name: r.relPath, path: r.relPath }))];
  return `${JSON.stringify({ folders, settings: { "git.autoRepositoryDetection": "subFolders" } }, null, 2)}\n`;
}
