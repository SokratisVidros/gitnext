# gitnext

Turn a folder of nested Git repositories into one virtual monorepo, for you and for AI coding agents.

```sh
cd ~/code/acme            # holds apps/web, services/billing/api, packages/shared, ...
npx gitnext init          # or: bunx gitnext init. Installs the git proxy, writes .gitnext.yaml and agent configs
git status                # one view across every repo; clean repos are hidden
```

## How it works

`gitnext init` copies itself to `~/.gitnext/bin/gitnext.mjs` and puts a small shell script at `~/.local/bin/git`. That script walks up from the current directory:

- finds a `.git` first, or reaches `/`: runs the real git (about 1 ms of overhead; skipping the macOS xcrun stub makes it faster than plain `/usr/bin/git`);
- finds `.gitnext.yaml` first: starts the JS runtime that ran `init` (Node via `npx`, Bun via `bunx`), and gitnext runs the command across every repo in scope.

Set `GITNEXT_BYPASS=1` to always get the real git. `gitnext git <args>` does the same as the proxy without relying on PATH.

## Commands

| Command | |
| --- | --- |
| `gitnext init` | Install the proxy, discover repos, infer dependencies, write agent configs |
| `gitnext sync` | Re-discover and regenerate everything |
| `gitnext tree` (`status`) | Branch, last commit, ahead/behind and changes per repo |
| `gitnext focus <repo\|folder>...` / `--clear` | Limit fan-out and agent edits to part of the workspace (`ACTIVE_REPOS` overrides) |
| `gitnext worktree add\|list\|remove` (`wt`) | Parallel copy of the in-scope repos on one branch, same nested layout |
| `gitnext verify` | Preview only |
| `gitnext uninstall` | Remove the proxies and `~/.gitnext` |

## Code map

```
src/
├── cli.ts                 commander wiring; `shim`/`git` skip commander entirely
├── core/                  the model every command builds on
│   ├── workspace.ts       locate root, discover repos, focus scope, topological order
│   ├── config.ts          .gitnext.yaml schema (zod) and comment-preserving writes (yaml)
│   ├── deps.ts            npm / Go / Cargo readers → inferred depends_on
│   ├── repo-state.ts      one `git status --porcelain=v2` → branch, ahead/behind, change counts
│   ├── fanout.ts          run git in many repos, print per-repo results, summarize failures
│   ├── exec.ts            the only process spawner; always the real git, never the proxy
│   ├── files.ts           read/write helpers
│   └── term.ts            errors, colors, tables
├── shim/                  workspace-mode git
│   ├── index.ts           pass-through vs fan-out decision
│   ├── argv.ts            parse git argv, route path arguments to owning repos
│   └── handlers.ts        subcommand → strategy table (quiet, broadcast, commit, push)
├── harness/               agent config files
│   ├── templates.ts       what agents are told (pure functions of the workspace)
│   └── index.ts           which files get it; managed blocks keep user content
└── commands/              one file per CLI command, thin orchestration over core/
```

`AGENTS.md` holds the generated rules (read directly by Codex, Cursor and Windsurf); `CLAUDE.md` and `GEMINI.md` import it with `@AGENTS.md`. All three keep anything you write outside the `<!-- gitnext:begin/end -->` block.

## Develop

Bun is the toolchain; the shipped code uses only Node APIs, so it runs on Node and Bun alike.

```sh
bun install
bun run test      # vitest on Node; each run uses a temporary HOME and fixture repos
bun run build     # bun build → dist/cli.js, one self-contained ESM file for Node or Bun
```
