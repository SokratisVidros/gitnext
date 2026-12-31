import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addOrigin, branchOf, commit, commitUpstream, git, gitIn, makeWorkspace, read, tempDir, write } from "./helpers.js";

const worktree = (root: string, ...args: string[]) => git(root, "worktree", ...args);
const newDir = () => path.join(tempDir(), "ws");

describe("git worktree at the workspace root", () => {
  it("creates, lists and removes a copy of the workspace", async () => {
    const root = makeWorkspace(["libs/core", "web"]);
    const target = newDir();
    // Relative to where git was run, not to this process.
    await worktree(root, "add", "-b", "feat/x", path.relative(root, target));
    expect([branchOf(target, "libs/core"), branchOf(target, "web")]).toEqual(["feat/x", "feat/x"]);
    expect(read(target, "AGENTS.md")).toContain("`libs/core`");

    const { out } = await worktree(root, "list");
    expect(out.indexOf(target)).toBeGreaterThan(out.indexOf(root));
    expect((await worktree(root, "list", "--porcelain")).out).toContain(`web: worktree ${path.join(target, "web")}\n`);

    write(target, "web/draft.txt", "x");
    await expect(worktree(root, "remove", target)).rejects.toThrow("Uncommitted changes in: web");
    await worktree(root, "remove", "-f", target);
    expect(fs.existsSync(target)).toBe(false);
    expect(gitIn(path.join(root, "web"), "worktree", "list")).not.toContain(target);
  });

  it("starts from the freshly fetched base or a given commit, then runs setup in focused repos", async () => {
    const root = makeWorkspace(["api", "docs", "web"]);
    write(root, ".gitnext.yaml", 'repos:\n  api:\n    setup: "echo ok > setup.txt"\n  web:\n    setup: "echo boom >&2; exit 3"\n');
    write(root, ".gitnext-focus", "api\nweb\n");
    const api = path.join(root, "api");
    commitUpstream(addOrigin(api), "upstream.txt", "theirs");
    commit(api, "local.txt", "x", "unpushed");

    const target = newDir();
    const { result, out } = await worktree(root, "add", "-b", "feat", target);
    expect(result).toBe(0);
    expect(fs.readdirSync(path.join(target, "api")).sort()).toEqual([".git", "README.md", "setup.txt", "upstream.txt"]);
    expect(() => gitIn(path.join(target, "api"), "rev-parse", "@{upstream}")).toThrow();
    expect(out).toContain("exit 3 failed (exit 3)\nboom");
    expect(fs.existsSync(path.join(target, "docs"))).toBe(false);

    const old = newDir();
    await worktree(root, "add", "--no-setup", "-b", "old", old, "HEAD");
    expect(fs.readdirSync(path.join(old, "api")).sort()).toEqual([".git", "README.md", "local.txt"]);
  });

  it("checks out an existing branch, local or remote, and creates it where missing", async () => {
    const root = makeWorkspace(["api", "docs", "web"]);
    gitIn(path.join(root, "web"), "branch", "feat/x");
    const api = path.join(root, "api");
    addOrigin(api);
    gitIn(api, "switch", "-qc", "feat/x");
    commit(api, "remote.txt", "x", "remote work");
    gitIn(api, "push", "-q", "origin", "feat/x");
    gitIn(api, "switch", "-q", "main");
    gitIn(api, "branch", "-D", "feat/x");

    const target = newDir();
    await worktree(root, "add", target, "feat/x");
    expect(["api", "docs", "web"].map((rel) => branchOf(target, rel))).toEqual(["feat/x", "feat/x", "feat/x"]);
    expect(read(target, "api/remote.txt")).toBe("x");
  });

  it("changes nothing when it can't do all of it", async () => {
    const root = makeWorkspace(["api", "web"]);
    gitIn(path.join(root, "web"), "switch", "-qc", "busy");
    const target = newDir();
    await expect(worktree(root, "add", "-b", "busy", target)).rejects.toThrow("already exists in: web");
    await expect(worktree(root, "add", target, "typo")).rejects.toThrow("No repository has a branch named 'typo'");
    await expect(worktree(root, "add", "--detach", target)).rejects.toThrow("Unknown option '--detach'");
    // Fails in web, where the branch is checked out, after api succeeded.
    await expect(worktree(root, "add", target, "busy")).rejects.toThrow(/already (checked out|used by worktree)/);
    expect(gitIn(path.join(root, "api"), "branch", "--format=%(refname:short)")).toBe("main");
    expect(gitIn(path.join(root, "api"), "worktree", "list")).not.toContain(target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("never removes a folder it did not create", async () => {
    const root = makeWorkspace(["api"]);
    const other = tempDir();
    write(other, "CLAUDE.md", "mine");
    gitIn(path.join(root, "api"), "worktree", "add", "-q", path.join(other, "api"));
    await expect(worktree(root, "remove", "--force", other)).rejects.toThrow("is not a worktree of this workspace");
    await expect(worktree(root, "remove", "--force", root)).rejects.toThrow("current workspace");
    expect(read(other, "CLAUDE.md")).toBe("mine");
    expect(fs.existsSync(path.join(other, "api"))).toBe(true);
  });
});
