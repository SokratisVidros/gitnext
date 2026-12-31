# gitnext

Use a folder of separate Git repositories like one monorepo, from your terminal and from AI coding agents, without moving any code.

![Today, an AI agent running git status in a folder of repos gets "fatal: not a git repository" and can't tell how the repos connect. With gitnext, the same command reaches every repo as one virtual monorepo.](docs/problem.svg)

A feature often spans a web app, an API and an SDK, but your tools assume one repo at a time. gitnext makes `git` and `gh` work from the parent folder, across every repo that matters. Inside a single repo, they behave exactly as before.

## Quick start

```sh
cd ~/code/acme                      # the folder that contains your repos
npx gitnext init && exec $SHELL     # or: bunx gitnext init && exec $SHELL
```

`exec $SHELL` restarts your shell so `git` and `gh` go through gitnext. Restart any other open terminals and coding agent sessions too.

Requires macOS or Linux, git, and Node ≥ 20 or Bun. The GitHub CLI (`gh`) is optional and enables the pull request commands.

## Use cases

### Ship one feature as linked PRs

```sh
git switch -c feat/login        # same branch in every repo in scope
# ...edit web-app, sdks and api, or let your agent do it...
git add -A
git commit -m "feat: login"     # one commit per repo with staged changes
gh pr create --fill             # push, open one PR per changed repo, link them in merge order
gh pr merge --squash            # merge upstream first, once every PR is ready
```

### Work on several features in parallel

```sh
git worktree add -b feat/payments ../acme-payments   # a worktree of every in-scope repo, all on feat/payments
cd ../acme-payments                                  # same folder layout, so another agent can work here
```

### See where everything stands

```sh
gitnext tree       # every repo: branch, last commit, ahead/behind, changes
git status         # details, only for repos with changes or unpushed commits
gh pr status       # your PRs in every repo
gh pr checks       # CI for every PR of the current feature
```

## gitnext commands

### 🚀 `gitnext init`
Finds your repos (up to 5 levels deep), infers their dependencies from `package.json`, `go.mod` and `Cargo.toml`, writes the config and agent files, and installs the `git` and `gh` proxies.

### 🔄 `gitnext sync`
Finds repos and dependencies again, then regenerates the config and agent files. Run it after removing or moving a repo; `git clone`, `git init` and `gh repo clone` do it for you.

### 🌳 `gitnext tree`
Shows the branch, last commit, ahead/behind and changes of every repo.

### 🎯 `gitnext focus <repo|folder>...`
Limits commands and agents to part of the workspace. `--clear` removes the limit.

### 🧹 `gitnext prune`
Previews local branches already merged into the base branch; `--yes` deletes them. `--gone` adds branches whose upstream was deleted, even if unmerged. `--fetch` refreshes remotes first.

### 🩺 `gitnext doctor`
Checks the install, PATH, `gh` login and workspace. `--fix` repairs what it can.

### 🗑️ `gitnext uninstall`
Removes the proxies and `~/.gitnext`.

**For scripts and agents:** these commands accept `-o json|jsonl|name|path`, for example `gitnext tree -o json`.

## git and gh overrides

These apply at the workspace root and in folders that group repos. "In scope" means the repos in focus, narrowed to the folder you're in. Commands not listed go to the real `git` or `gh` unchanged.

### `git`

| Command | Across repos |
| --- | --- |
| `git status` | Shows only repos with changes or unpushed commits. `-s` and `--porcelain` prefix each line with the repo path |
| `git diff` | Shows only repos with a diff |
| `git add` | A path goes to the repo that owns it; `-A` stages in every repo in scope |
| `git commit -m` | Commits repos with staged changes. Refuses mismatched branches, a detached HEAD, or an unfinished merge or rebase |
| `git push` | Pushes only repos with unpushed commits and sets the upstream on first push |
| `git rebase origin/HEAD` | Rebases each repo onto its base branch; run `git fetch` first. Leaves repos with uncommitted changes alone, aborts conflicting rebases, and exits 1 if either happened. Branches you already pushed then need `git push --force-with-lease` |
| `git rebase [<ref>]` | The same onto the upstream, or onto `<ref>` in repos that have it. Options such as `-i` work only inside a repo |
| `git clone`, `git init <folder>` | Creates the repo, then adds it to the workspace. `git init` is refused in the root and in folders that hold repos |
| `git worktree add` | Creates a worktree of every repo in scope under one folder, with the same layout. New branches start from each repo's freshly fetched base branch instead of `HEAD`, then its `setup` command runs. Skip those steps with `--no-fetch` and `--no-setup` |
| `git worktree list`, `remove`, `prune` | Act on those folders as a whole. `move`, `lock`, `unlock` and `repair` work only inside a repo |
| `git log` | Runs in every repo in scope; a path goes to the repo that owns it |
| `git branch`, `fetch`, `pull`, `switch`, `checkout` | Run in every repo in scope |
| `git restore`, `reset --hard`, `reset <commit>`, `checkout -- .` | Need a path inside a repo, or `--all-repos` to run everywhere |

To skip the override, use `GITNEXT_BYPASS=1 git …`. If the proxies aren't first on PATH, use `gitnext git …` or `gitnext gh …`.

### `gh`

| Command | Across repos |
| --- | --- |
| `gh pr create` | Pushes repos with new commits, opens a PR in each and links them. Needs `--fill`, or `--title` and `--body`. Safe to rerun |
| `gh pr status`, `list` | Run in every repo in scope |
| `gh pr view`, `checks`, `diff` | Run in repos whose current branch has an open PR |
| `gh pr merge` | Merges in dependency order after checking that every PR is ready; stops at the first failure. Needs `--squash`, `--merge` or `--rebase`; refuses `--auto` |
| `gh repo clone` | Clones, then adds the repo to the workspace |

PR numbers differ per repo, so `gh pr view 12` is refused at the root. Use the PR's URL or `-R owner/repo`, which go to the real `gh`.

## Coding agents

`init` and `sync` tell agents which repos exist, how they depend on each other and what is in focus. Anything you write outside the `gitnext:begin/end` block is kept.

| File | Read by |
| --- | --- |
| `AGENTS.md` | Codex, Cursor, Windsurf |
| `CLAUDE.md`, `GEMINI.md` | Claude Code, Gemini CLI (both import `AGENTS.md`) |
| `workspace.code-workspace` | VS Code, Cursor |

## Configuration

Optional. Edit `.gitnext.yaml` at the workspace root:

```yaml
repos:
  web-app:
    depends_on: [api]       # yours to edit
    inferred: [sdks]        # rewritten by `gitnext sync`
    base_branch: stage      # default: origin's default branch
    setup: pnpm install     # runs in every new worktree
```

`ACTIVE_REPOS="api web-app"` overrides the focus for one command. `GITNEXT_OUTPUT=json` sets the default `-o`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
