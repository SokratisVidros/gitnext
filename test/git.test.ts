import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addOrigin, branchOf, commit, git, gitIn, lastCommit, makeWorkspace, read, write } from "./helpers.js";

describe("git at the workspace root", () => {
  it("adds by path, commits and pushes only the repos that changed", async () => {
    // The branch and message match a repo name: neither may be taken for a path.
    const root = makeWorkspace(["api", "docs", "web"]);
    for (const rel of ["api", "docs", "web"]) addOrigin(path.join(root, rel));
    await git(root, "switch", "-c", "docs");
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    write(root, "docs/unstaged.txt", "c");
    await git(root, "add", "api/a.txt", "web");
    expect((await git(root, "commit", "-m", "docs")).result).toBe(0);
    expect(["api", "docs", "web"].map((rel) => [branchOf(root, rel), lastCommit(root, rel)])).toEqual([["docs", "docs"], ["docs", "init"], ["docs", "docs"]]);

    const { result, out } = await git(root, "push");
    expect(result).toBe(0);
    expect(out).not.toContain("REPO: docs");
    expect(gitIn(path.join(root, "api"), "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/docs");
  });

  it("shows only repos with something to say, and says which repo each line is from", async () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    write(root, "services/api/todo.txt", "x");
    const { out } = await git(root, "status");
    expect(out).toContain("=== REPO: services/api ===");
    expect(out).not.toContain("REPO: apps/web");
    expect((await git(root, "status", "--porcelain")).out).toBe("services/api: ?? todo.txt\n");
    await expect(git(root, "status", "-sz")).rejects.toThrow("can't be combined across 2 repositories");
    expect((await git(root, "log", "--format=%s", "--", "apps/web/README.md")).out).toBe("=== REPO: apps/web ===\ninit\n\n");
  });

  it("refuses to commit on mixed branches, a detached HEAD or an unfinished merge", async () => {
    const root = makeWorkspace(["api", "web"]);
    const [api, web] = [path.join(root, "api"), path.join(root, "web")];
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    await git(root, "add", "-A");

    write(root, "api/.git/MERGE_HEAD", `${gitIn(api, "rev-parse", "HEAD")}\n`);
    await expect(git(root, "commit", "-m", "x")).rejects.toThrow("api: merge in progress");
    fs.rmSync(path.join(api, ".git/MERGE_HEAD"));
    gitIn(web, "switch", "-q", "--detach");
    await expect(git(root, "commit", "-m", "x")).rejects.toThrow("web: detached HEAD");
    gitIn(web, "switch", "-qc", "other");
    await expect(git(root, "commit", "-m", "x")).rejects.toThrow("different branches");
    expect([lastCommit(api), lastCommit(web)]).toEqual(["init", "init"]);
    expect((await git(root, "commit", "-m", "x", "--allow-branch-mismatch")).result).toBe(0);
  });

  it("prints a retry command for the repos whose hook failed", async () => {
    const root = makeWorkspace(["api", "web"]);
    fs.chmodSync(write(root, "web/.git/hooks/pre-commit", "#!/bin/sh\nexit 1\n"), 0o755);
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    await git(root, "add", "-A");
    const { result, out } = await git(root, "commit", "-m", "two words");
    expect(result).toBe(1);
    expect(out).toContain("✓ Committed in: api");
    expect(out).toContain(`ACTIVE_REPOS="web" git commit -m 'two words'`);
  });

  it("discards work across repos only with --all-repos", async () => {
    const root = makeWorkspace(["api", "web"]);
    for (const rel of ["api", "web"]) write(root, `${rel}/README.md`, "changed");
    for (const args of [["reset", "--hard"], ["reset", "HEAD~1"], ["restore", "."], ["checkout", "--", "."]]) {
      await expect(git(root, ...args), args.join(" ")).rejects.toThrow("would discard changes or rewind history");
    }
    await git(root, "restore", "api/README.md");
    expect([read(root, "api/README.md"), read(root, "web/README.md")]).toEqual(["# api\n", "changed"]);
    await git(root, "reset", "--hard", "--all-repos");
    expect(read(root, "web/README.md")).toBe("# web\n");
  });

  it("stays inside the focus", async () => {
    const root = makeWorkspace(["api", "web"]);
    write(root, ".gitnext-focus", "api\n");
    await git(root, "switch", "-c", "feat");
    expect([branchOf(root, "api"), branchOf(root, "web")]).toEqual(["feat", "main"]);
    await expect(git(root, "add", "web/README.md")).rejects.toThrow("Outside the active focus: web");
  });

  it("clones and inits into the workspace, but never over existing repos", async () => {
    const root = makeWorkspace([]);
    await expect(git(root, "init")).rejects.toThrow("is a gitnext workspace");
    expect((await git(root, "init", "-q", "-b", "main", "libs/core")).result).toBe(0);
    expect((await git(root, "clone", "-q", path.join(root, "libs/core"), "copy")).result).toBe(0);
    for (const rel of ["libs/core", "copy"]) expect(read(root, "AGENTS.md")).toContain(`\`${rel}\``);
    await expect(git(path.join(root, "libs"), "init")).rejects.toThrow("holds other repositories");
    expect((await git(root, "init", "-q", "libs/core")).result).toBe(0);
  });
});

describe("git rebase at the workspace root", () => {
  /** Each repo's line of the table as [branch, onto, result, reason]. */
  async function rebase(root: string, ...args: string[]) {
    const { result, out } = await git(root, "rebase", ...args);
    const row = (rel: string) => out.split("\n").find((l) => l.startsWith(`${rel} `))!.split(/\s{2,}/).slice(1).map((c) => c.trim());
    return { result, out, row };
  }

  it("rebases onto each repo's base, leaves dirty repos alone and aborts conflicts", async () => {
    const root = makeWorkspace(["behind", "clash", "clean", "dirty", "local", "untracked"]);
    const repo = (rel: string) => path.join(root, rel);
    const upstream = (rel: string, file: string) => {
      addOrigin(repo(rel));
      commit(repo(rel), file, "theirs", "theirs");
      gitIn(repo(rel), "push", "-q");
      gitIn(repo(rel), "reset", "-q", "--hard", "HEAD~1");
    };
    addOrigin(repo("clean"));
    upstream("behind", "up.txt");
    gitIn(repo("behind"), "switch", "-qc", "feat");
    commit(repo("behind"), "mine.txt", "mine", "mine");
    gitIn(repo("behind"), "push", "-q", "-u", "origin", "feat");
    upstream("clash", "README.md");
    commit(repo("clash"), "README.md", "mine", "mine");
    upstream("dirty", "up.txt");
    write(root, "dirty/README.md", "edited");
    upstream("untracked", "up.txt");
    write(root, "untracked/up.txt", "in the way");
    gitIn(repo("local"), "switch", "-qc", "feat");

    const { result, out, row } = await rebase(root, "origin/HEAD");
    expect(result).toBe(1);
    expect(out).toContain("Not rebased in 3 repositories: clash, dirty, untracked");
    expect(row("behind")).toEqual(["feat", "origin/main", "rebased (+1)", ""]);
    expect(gitIn(repo("behind"), "log", "--format=%s")).toBe("mine\ntheirs\ninit");
    expect(row("clean").slice(1, 3)).toEqual(["origin/main", "up-to-date"]);
    expect(row("local").slice(1, 3)).toEqual(["main", "up-to-date"]);
    expect(row("dirty").slice(2, 4)).toEqual(["blocked", "uncommitted changes"]);
    expect(row("untracked")[2]).toBe("failed");
    expect(row("clash")[2]).toBe("conflict");
    expect([lastCommit(repo("clash")), gitIn(repo("clash"), "status", "--porcelain")]).toEqual(["mine", ""]);

    // The rebased branch was already pushed.
    process.env.ACTIVE_REPOS = "behind";
    try {
      expect((await git(root, "push")).result).toBe(1);
      expect((await git(root, "push", "--force-with-lease")).result).toBe(0);
    } finally {
      delete process.env.ACTIVE_REPOS;
    }
  });

  it("honors base_branch, defaults to the upstream, and refuses what needs one repo", async () => {
    const root = makeWorkspace(["api", "web"]);
    const api = path.join(root, "api");
    addOrigin(api);
    gitIn(api, "switch", "-qc", "stage");
    commit(api, "stage.txt", "x", "stage");
    gitIn(api, "push", "-q", "origin", "stage");
    gitIn(api, "switch", "-q", "main");
    write(root, ".gitnext.yaml", "repos:\n  api:\n    base_branch: stage\n  web:\n    base_branch: nope\n");

    const upstream = await rebase(root);
    expect([upstream.row("api")[2], upstream.row("web")[3]]).toEqual(["up-to-date", "no upstream"]);
    const base = await rebase(root, "origin/HEAD");
    expect(base.row("api").slice(1, 3)).toEqual(["origin/stage", "rebased (+1)"]);
    expect(base.row("web").slice(2, 4)).toEqual(["skipped", "base branch nope not found"]);
    await expect(rebase(root, "typo")).rejects.toThrow("Nothing to rebase onto:\n  api: no typo here");
    await expect(rebase(root, "--abort")).rejects.toThrow("Unknown option '--abort'");
  });
});
