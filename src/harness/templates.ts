// What coding agents are told about the workspace. Pure functions of the workspace model.
import { inFocus } from "../core/focus.js";
import { topologicalOrder, type Workspace } from "../core/workspace.js";

const code = (s: string) => `\`${s}\``;

function repoTable(ws: Workspace): string {
  if (!ws.repos.length) return "_No repositories discovered yet. Clone repos into this folder with `git clone`._";
  const rows = ws.repos.map((r) => `| ${code(r.relPath)} | ${r.dependsOn.map(code).join(", ") || "—"} |`);
  return ["| Repository | Depends on |", "| --- | --- |", ...rows].join("\n");
}

function mergeOrder(ws: Workspace): string {
  const { order, error } = topologicalOrder(ws.repos);
  return order ? order.map((r) => code(r.relPath)).join(" → ") : `⚠️ ${error}`;
}

function focusSection(ws: Workspace): string {
  const focus = ws.focus.saved;
  if (!focus.length) return "No focus is set: every repository is in scope.";
  return [
    `Focus patterns: ${focus.map(code).join(", ")}`,
    "",
    "Only edit files and run Git commands in these repositories:",
    ...inFocus(ws.repos, focus).map((r) => `- ${code(r.relPath)}`),
    "",
    "Treat every other repository as read-only. Run `gitnext focus --clear` only if the user asks.",
  ].join("\n");
}

export function renderRules(ws: Workspace): string {
  return `# gitnext workspace

This folder is a virtual monorepo of ${ws.repos.length} independent Git repositories. The root itself is not a Git repository.

## Repositories

${repoTable(ws)}

Merge order (upstream first): ${mergeOrder(ws)}

## Active Focus Scope

${focusSection(ws)}

## Git across repositories

From the root or any group folder, \`git\` runs across every in-scope repository. Inside a single repository it is plain git.

- \`git status\` / \`git diff\`: only repositories with changes are shown.
- \`git add <repo>/<path>\`: routed to the repository that owns the path; \`git add -A\` stages in every repository.
- \`git commit -m "..."\`: commits every repository with staged changes. Refuses when repositories are on different branches or mid-merge/rebase.
- \`git push\`: pushes only repositories with unpushed commits.
- \`git log | branch | fetch | pull | switch | checkout <branch>\`: run in every repository.
- \`git fetch\`, then \`git rebase origin/HEAD\`: rebases every repository onto its own base branch, which is not \`main\` everywhere. Repositories with uncommitted changes are left alone; a conflict is aborted in that repository and reported, and the exit code is 1. Resolve it by running the rebase inside that repository. Rebased branches that were already pushed need \`git push --force-with-lease\`.
- \`git log <repo>/<path>\`: history of that path in the repository that owns it.
- \`git clone <url> [path]\` / \`git init <new-folder>\`: adds the repository to the workspace. Never run \`git init\` in the workspace root; it is refused.
- \`git worktree add -b <new-branch> <path>\`: a parallel copy of every in-scope repository in one folder outside this workspace, e.g. \`../<name>\`. New branches start from each repository's freshly fetched base branch, not HEAD, and each repository's \`setup\` command runs. \`git worktree list\` / \`remove <path>\` manage them.
- \`reset --hard\`, \`restore\` and \`checkout -- <path>\` only run where a path points; across all repositories they need \`--all-repos\`.
- If \`git\` on PATH is not the gitnext proxy, use \`gitnext git <args>\`.

## Pull requests across repositories

From the root, \`gh\` works across repositories; inside one repository it is plain gh.

- \`gh pr create --fill\` (or \`--title "..." --body "..."\`): pushes every repository whose branch has commits beyond its base branch and opens one pull request per repository, linked in merge order with a shared Change-Id. Rerunning is safe.
- \`gh pr status\` / \`gh pr list\`: every in-scope repository. \`gh pr view\` / \`checks\` / \`diff\`: repositories whose branch has an open pull request.
- \`gh pr merge --squash\` (or \`--merge\`, \`--rebase\`): merges only when every linked pull request is ready, upstream first, stopping at the first failure. Only when the user asks. Never \`--auto\`.
- \`gh repo clone owner/repo [path]\` from the root or a group folder adds the repository to the workspace.
- For one specific pull request use its URL or \`-R owner/repo\`; a bare number is refused at the root.
- If \`gh\` on PATH is not the gitnext proxy, use \`gitnext gh <args>\`.

## gitnext commands

Every gitnext command takes \`-o json\` (one JSON document), \`-o jsonl\` (one object per line), \`-o name\` or \`-o path\` (one per line). Use \`-o json\` instead of parsing tables. With \`-o\`, errors are \`{"error":{"message","hint"}}\` on stderr and the exit code is non-zero.

- \`gitnext tree -o json\`: per repository its branch, head commit, upstream, ahead/behind, change counts, in-progress merge or rebase, focus and dependencies, plus the merge order. This is the structured view; \`git status\` is the human one.
- \`gitnext prune\`: list local branches already merged into each base branch; \`--yes\` deletes them. Run it only if the user asks.
- \`gitnext focus <repo|folder>...\` / \`gitnext focus --clear\`: narrow or reset the scope.
- \`gitnext sync\`: re-discover repositories and regenerate this file.
- \`gitnext doctor -o json\`: if git or gh at the root act on one repository instead of all of them, or a gitnext command fails unexpectedly, this checks the install, PATH, gh login and workspace and gives a hint per problem. Report what it finds; run \`--fix\` only if the user asks.
`;
}

export function renderSkill(ws: Workspace): string {
  return `---
name: cross-repo-git
description: Use when inspecting, committing, branching or pushing changes that span several repositories in this gitnext workspace.
---

# Cross-repo Git in a gitnext workspace

This workspace holds ${ws.repos.length} repositories. Run git from the workspace root; gitnext fans each command out.

1. \`gitnext tree -o json\` to see every repository's branch, changes and dependencies.
2. \`git switch -c <branch>\` to start the same branch everywhere in scope.
3. Edit files, then \`git add <repo>/<path>\` (or \`git add -A\`).
4. \`git commit -m "<message>"\` commits each repository with staged changes. If a hook fails, rerun the printed \`ACTIVE_REPOS=... git commit\` command.
5. \`git push\` pushes only repositories that have new commits.
6. \`gh pr create --fill\` opens linked pull requests in every changed repository; \`gh pr checks\` shows their CI.

Respect the Active Focus Scope in AGENTS.md: never edit or commit outside it.
`;
}

export function renderCodeWorkspace(ws: Workspace): string {
  const folders = [{ name: "workspace", path: "." }, ...ws.repos.map((r) => ({ name: r.relPath, path: r.relPath }))];
  return `${JSON.stringify({ folders, settings: { "git.autoRepositoryDetection": "subFolders" } }, null, 2)}\n`;
}
