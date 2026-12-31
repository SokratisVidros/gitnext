# Contributing

For humans and coding agents working on gitnext itself. For what gitnext does, see the [README](README.md).

## Develop

Bun is the toolchain. The shipped code uses only Node APIs, so the same bundle runs on Node and Bun.

```sh
bun install
bun run typecheck
bun run test      # vitest on Node
bun run build     # dist/cli.js, one self-contained ESM file for Node or Bun
bun run build:bin # standalone binaries for macOS and Linux (x64/arm64, glibc/musl) + SHA256SUMS in release/
```

The binaries embed the Bun runtime, so they are 90–110 MB each and need neither Node nor Bun. They are not published yet: run `release/gitnext-<platform> init`, which copies the binary to `~/.gitnext/bin`. Musl builds need `libstdc++` and `libgcc` on Alpine.

## Before you finish a change

1. Run `bun run typecheck` and `bun run test`.
2. Add or update a test in `test/` for any behavior change. Test the command, not its helpers: extend a flow in `git`, `worktree`, `gh` or `commands`. Use `unit.test.ts` only for logic with too many edge cases to reach that way.
3. Update the README when a command, flag or override changes.

## Rules for the code

- **Keep the proxy path fast.** Every `git` call goes through it. The shell proxy hands plain git calls straight to the real git without starting Node or Bun. `cli.ts` loads only `shim/` for handled calls; load everything else lazily.
- **Run `git` and `gh` only through `core/exec.ts`.** It always finds the real git, never the proxy, which would recurse.
- **Use Node APIs, not Bun APIs,** in `src/`.
- **Return a `Report` from gitnext commands.** `program.ts` renders it, so `-o` works everywhere. With `-o`, stdout carries only data and errors are JSON on stderr.
- **Refuse before doing damage.** Commands that discard work or rewind history across repos need a path inside one repo or `--all-repos`. Run every check before changing the first repo.
- **Keep user content.** Generated files are edited only inside their `gitnext:begin/end` block, and `.gitnext.yaml` writes preserve comments.
- **Never touch the real HOME in tests.** `test/setup.ts` sets a temporary one; build fixture repos with `test/helpers.ts`. `test/e2e.test.ts` builds the real bundle, so tests need Bun. Tests use `test/fake-gh.mjs`, not GitHub.

## Where to make a change

| Change | Start in |
| --- | --- |
| How a `git` command behaves across repos | `HANDLERS` in `src/shim/handlers.ts` |
| How a `gh` command behaves across repos | `HANDLERS` in `src/shim/gh.ts` |
| Add or change a `gitnext` command | `src/commands/`, then wire it in `src/program.ts` |
| Infer dependencies from another ecosystem | `src/core/deps.ts` |
| What agents are told | `src/harness/templates.ts` |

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
│   ├── exec.ts            runs git and gh; always the real binary, never the proxy
│   ├── files.ts           read/parse/write helpers
│   ├── term.ts            errors, colors, banners
│   └── table.ts           aligned tables (kept off the proxy path)
├── shim/                  workspace-mode git and gh
│   ├── index.ts           pass-through vs fan-out decision
│   ├── gh.ts              gh pr create/merge/status/... across repos, gh repo clone into the workspace
│   ├── argv.ts            parse git argv, route path arguments to owning repos
│   ├── handlers.ts        subcommand → strategy table (quiet, broadcast, commit, push, ...)
│   ├── worktree.ts        git worktree add/list/remove across repos (lazy-loaded)
│   ├── rebase.ts          git rebase across repos (lazy-loaded)
│   └── new-repo.ts        git clone, git init, gh repo clone: create a repo, then sync
├── harness/               agent config files
│   ├── templates.ts       what agents are told (pure functions of the workspace)
│   └── index.ts           which files get it; managed blocks keep user content
├── setup/                 what gitnext writes to disk
│   ├── install.ts         runtime copy (JS bundle or compiled binary), the shell proxy template, PATH setup, uninstall
│   └── sync.ts            discover → infer → .gitnext.yaml → agent files, and its inverse
└── commands/              one file per CLI command: thin orchestration and output
```
