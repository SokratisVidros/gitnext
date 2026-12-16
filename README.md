# gitnext

Use a folder of separate Git repositories like one monorepo, from your terminal and from AI coding agents, without moving any code.

## The problem

Most real products span many repositories: a web app, a few services, some shared packages. A feature usually touches several of them at once. Your tools assume one repo at a time:

- **Coding agents start blind.** Open Claude Code, Cursor, Codex or Gemini in the parent folder and `git status` fails ("not a git repository"). The agent doesn't know which repos exist or how they depend on each other.
- **Cross-repo changes are manual and error-prone.** You `cd` into every repo to branch, commit and push, forget one, or end up with half the repos on the wrong branch.
- **Parallel work means cloning everything again.** Running two agents on two features needs a second copy of every repo.

Merging everything into a real monorepo is expensive and often not your call. gitnext gives the parent folder monorepo ergonomics instead: the same `git` commands, run once at the top, applied to every repo that should see them.

## Install

```sh
cd ~/code/acme        # the folder that contains your repos, nested any way you like
npx gitnext init      # or: bunx gitnext init
exec $SHELL           # once, so ~/.local/bin comes first on PATH
```

`init` finds every repository up to 5 levels deep and works out how they depend on each other from `package.json`, `go.mod` and `Cargo.toml`. It then writes `.gitnext.yaml` and the agent files, and installs small `git` and `gh` proxies in `~/.local/bin` (the `gh` one only if the GitHub CLI is installed).

Requirements: macOS or Linux, git, and Node ≥ 20 or Bun. The GitHub CLI (`gh`) is optional and enables the pull request flow.

Standalone binaries for macOS and Linux need neither. They are not published yet; build them with `bun run build:bin` and run `release/gitnext-<platform> init`. `init` copies the binary to `~/.gitnext/bin`, so the original can be deleted afterwards.

## What happens across repos

```mermaid
flowchart LR
    cmd["git commit -m 'feat: login'<br/>run at ~/code/acme"] --> proxy["~/.local/bin/git<br/>(tiny shell proxy)"]
    proxy -- ".git found first<br/>(inside a single repo)" --> real["real git, untouched"]
    proxy -- ".gitnext.yaml found first<br/>(workspace or group folder)" --> gn["gitnext"]
    gn --> a["packages/shared<br/>staged → commit ✓"]
    gn --> b["services/billing/api<br/>staged → commit ✓"]
    gn -. "nothing staged → skipped" .-> c["apps/web"]
```

Every `git` call goes through the proxy, which checks only where you are:

1. **Inside a repo, or for a command gitnext doesn't handle** (`rev-parse`, `config`, `show`, …), `git` is plain git. The proxy adds about 1 ms and never starts Node or Bun; on macOS it is even faster than `/usr/bin/git` because it skips Apple's `xcrun` lookup.
2. **At the workspace root or in a group folder** (like `services/`), gitnext takes over:
   - It works out which repos are **in scope**: the focus (see below) narrowed to the folder you're in.
   - It reads each repo's state (branch, staged changes, commits not yet pushed) and runs git **only where it makes sense**.
   - It checks **guardrails first**: no committing across mismatched branches or during a merge, and no wiping changes in every repo by accident.
   - It prints **one combined report**: repos with output under a `=== REPO: <path> ===` banner, a count of clean repos it hid, and the list of repos that failed.

## Usage

A feature that spans two repos, from start to pushed:

```sh
gitnext tree                                   # where is every repo? branch, last commit, ahead/behind, changes
gitnext focus packages/shared services/billing # optional: limit this session (and your agents) to these repos

git switch -c feat/login                       # same branch in every repo in focus
# ...edit files, or let your agent do it...
git status                                     # only repos with changes are shown
git add -A                                     # stages in every repo; or: git add services/billing/api/src/login.ts
git commit -m "feat: login"                    # one commit per repo that has staged changes
git push                                       # pushes only repos with new commits; sets upstream on first push
```

```text
$ git status
=== REPO: services/billing/api ===
On branch feat/login
Changes to be committed:
	modified:   src/login.ts

✓ 2 clean repo(s) hidden
```

**Work on two features in parallel** without cloning anything again:

```sh
gitnext worktree add feat/payments   # creates ../acme--feat-payments: the same nested layout,
cd ../acme--feat-payments            # git worktrees of the in-scope repos, all on feat/payments
gitnext worktree list
gitnext worktree remove feat/payments
```

New branches start from each repo's freshly fetched base branch (`origin/main` unless `base_branch` says otherwise; `--no-fetch` skips the fetch) and don't track it, so the first `git push` creates `origin/feat/payments`. Each repo's `setup` command (say `pnpm install`) then runs in its new worktree; pass `--no-setup` to skip it.

### What each git command does at the workspace root

| Command | Across repos |
| --- | --- |
| `git status`, `git diff` | Shows only repos with changes. `--porcelain` / `-s` prefix each line with the repo path |
| `git add <repo>/<path>` | Runs in the repo that owns the path. `git add -A` or a folder covers every repo under it |
| `git commit -m "…"` | Commits each repo that has staged changes. Refuses mismatched branches, a detached HEAD, or an in-progress merge or rebase. If a hook fails partway, prints a retry command for the failed repos |
| `git push` | Only repos with commits that aren't pushed yet |
| `git log`, `branch`, `fetch`, `pull`, `switch`, `checkout <branch>` | Every repo in scope |
| `git reset --hard`, `reset <commit>`, `restore`, `checkout -- .` | Only where a path points; across all repos only with `--all-repos` |
| anything else | Passed to the real git unchanged |

Need the real git anyway? `GITNEXT_BYPASS=1 git …`. If the proxy isn't first on PATH (some agent shells and GUI editors), use `gitnext git …`.

### Pull requests across repos (`gh`)

At the workspace root `gh` works across repos too; inside a repo it is plain `gh`. Output is always gh's own.

```sh
gh pr create --fill          # push each changed repo, open one PR per repo, link them in merge order
gh pr checks                 # CI for every linked PR
gh pr merge --squash         # all ready? merge upstream first, stop at the first failure
```

| Command | Across repos |
| --- | --- |
| `gh pr create` | Repos whose branch has commits beyond its base branch: pushes them, opens a PR against the base branch, then adds a shared `Change-Id` and the list of linked PRs (in merge order) to every description. Needs `--fill` or `--title` + `--body`. Safe to rerun: repos that already have a PR are skipped |
| `gh pr status`, `gh pr list` | Every in-scope repo |
| `gh pr view`, `checks`, `diff` | Repos whose current branch has an open PR |
| `gh pr merge --merge\|--squash\|--rebase` | Checks every linked PR is mergeable first, then merges in dependency order and stops at the first failure; rerun to continue. `--auto` is refused, since it would merge out of order |
| `gh repo clone owner/repo [dir]` | Clones, then adds the repo to `.gitnext.yaml` and the agent files |
| `gh pr view <url>`, anything with `-R owner/repo`, every other command | Passed to the real gh unchanged |

A bare PR number at the root is refused, because `#12` is a different PR in every repo: use its URL or `-R`.

## Coding agents

`init` and `sync` write context files that every major agent picks up:

| File | Read by |
| --- | --- |
| `AGENTS.md` | Codex, Cursor and Windsurf directly; it holds the full rules |
| `CLAUDE.md`, `GEMINI.md` | Claude Code and Gemini CLI; each just imports `@AGENTS.md` |
| `.claude/skills/cross-repo-git/SKILL.md` | Claude Code: a step-by-step cross-repo Git workflow |
| `workspace.code-workspace` | VS Code and Cursor: one window, every repo as a root folder |

The rules list every repo, its dependencies, the merge order (upstream first), the active focus and the git behaviour above. `gitnext focus` rewrites the **Active Focus Scope** section, so agents are told to stay inside it. Anything you write outside the `<!-- gitnext:begin/end -->` block is kept.

## Configuration

Nothing is required. `.gitnext.yaml` marks the workspace root and lets you add dependency edges by hand:

```yaml
maxDepth: 5
repos:
  apps/web:
    depends_on: [services/billing/api]   # yours to edit
    inferred: [packages/shared]          # rewritten by `gitnext sync`
    base_branch: stage                   # where new work starts; default: origin's default branch
    setup: pnpm install                  # runs in every new worktree of this repo
```

| Setting | Effect |
| --- | --- |
| `.gitnext-focus` | One repo name, path or folder per line (written by `gitnext focus`) |
| `ACTIVE_REPOS="api web"` | Overrides the focus for a single command |
| `GITNEXT_BYPASS=1` | Always run the real git |
| `GITNEXT_OUTPUT=json` | Default `-o` for every gitnext command |

## Commands

| Command | |
| --- | --- |
| `gitnext init` | Install the git and gh proxies, discover repos, infer dependencies, write agent files |
| `gitnext sync` | Re-discover repos and regenerate everything |
| `gitnext tree` (`status`) | Branch, last commit, ahead/behind and changes per repo |
| `gitnext update` | Fetch and rebase each in-scope repo onto its base branch; skips dirty repos, aborts a conflicting rebase in that repo only. Already-pushed branches then need `git push --force-with-lease` |
| `gitnext prune [--gone] [--fetch] [--yes]` | Local branches merged into each repo's base branch; a preview unless `--yes`. Never the current, base or checked-out branches |
| `gitnext focus <repo\|folder>...` / `--clear` | Limit fan-out and agent edits to part of the workspace |
| `gitnext worktree add\|list\|remove` (`wt`) | Parallel copy of the in-scope repos on one branch |
| `gitnext git <args>` / `gitnext gh <args>` | Workspace git or gh without relying on the PATH proxies |
| `gitnext doctor [--fix]` | Check the install, PATH, gh login and the workspace (config, `depends_on`, focus, base branches, remotes, agent files, stale worktrees). Exits 1 if something is broken; `--fix` reruns `init`, `sync` or `git worktree prune` where that fixes it |
| `gitnext verify` | Preview of cross-repo E2E verification (not implemented yet) |
| `gitnext uninstall` | Remove the proxies and `~/.gitnext` |

### Output for agents and scripts

Every gitnext command takes `-o` (or `GITNEXT_OUTPUT`):

| `-o` | Prints |
| --- | --- |
| `text` | For people (default) |
| `json` | One JSON document: everything the command knows, raw values, no colors |
| `jsonl` | One JSON object per repo (or worktree workspace) per line |
| `name` / `path` | One repo name or absolute path per line |

```sh
gitnext status -o json | jq '.repos[] | select(.clean | not) | .name'
cd "$(gitnext wt add feat/login -o path)"
gitnext focus -o path | xargs -I{} make -C {} test
```

stdout carries only data. With `-o`, errors are `{"error":{"message","hint"}}` on stderr and the exit code is non-zero. The proxied `git` keeps git's own formats (`--porcelain`, `--format`, `-z`).

Coming next: cross-repo E2E verification (`gitnext verify`).

## Code map

```
src/
├── cli.ts                 entry; the proxy path loads only shim/, everything else lazy-loads program.ts
├── program.ts             commander wiring for the CLI commands
├── core/                  the model everything builds on
│   ├── output.ts          Report type and -o rendering: text, json, jsonl, name, path
│   ├── workspace.ts       locate root, discover repos, scope, topological order
│   ├── focus.ts           focus scope: read (ACTIVE_REPOS or .gitnext-focus), write, match
│   ├── config.ts          .gitnext.yaml schema (zod) and comment-preserving writes (yaml)
│   ├── deps.ts            npm / Go / Cargo readers → inferred depends_on
│   ├── repo-state.ts      one `git status --porcelain=v2` → branch, ahead/behind, change counts
│   ├── base.ts            a repo's base branch: base_branch, else origin's default, else main/master
│   ├── fanout.ts          mapRepos, run git in many repos, per-repo report, exit codes
│   ├── exec.ts            the only process spawner; always the real git, never the proxy
│   ├── files.ts           read/parse/write helpers
│   ├── term.ts            errors, colors, banners
│   └── table.ts           aligned tables (kept off the proxy path)
├── shim/                  workspace-mode git and gh
│   ├── index.ts           pass-through vs fan-out decision
│   ├── gh.ts              gh pr create/merge/status/... across repos, gh repo clone into the workspace
│   ├── argv.ts            parse git argv, route path arguments to owning repos
│   └── handlers.ts        subcommand → strategy table (quiet, broadcast, commit, push)
├── harness/               agent config files
│   ├── templates.ts       what agents are told (pure functions of the workspace)
│   └── index.ts           which files get it; managed blocks keep user content
├── setup/                 what gitnext writes to disk
│   ├── install.ts         runtime copy (JS bundle or compiled binary), the shell proxy template, PATH setup, uninstall
│   └── sync.ts            discover → infer → .gitnext.yaml → agent files, and its inverse
└── commands/              one file per CLI command: thin orchestration and output
```

## Develop

Bun is the toolchain. The shipped code uses only Node APIs, so the same bundle runs on Node and Bun.

```sh
bun install
bun run test      # vitest on Node; each run uses a temporary HOME and fixture repos
bun run build     # bun build → dist/cli.js, one self-contained ESM file for Node or Bun
bun run build:bin # standalone binaries for macOS and Linux (x64/arm64, glibc/musl) + SHA256SUMS in release/
```

The binaries embed the Bun runtime, so they are 90–110 MB each. Musl builds need `libstdc++` and `libgcc` on Alpine.
