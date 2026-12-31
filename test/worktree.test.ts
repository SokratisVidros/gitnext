import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runShim } from "../src/shim/index.js";
import { addOrigin, capture, commit, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

const worktree = (root: string, ...args: string[]) => capture(() => runShim("git", ["worktree", ...args], root));
const branchOf = (...dir: string[]) => gitIn(path.join(...dir), "branch", "--show-current");

describe("git worktree at the workspace root", () => {
  it("adds, lists and removes a workspace that mirrors the nested layout", async () => {
    const root = makeWorkspace(["packages/shared", "services/billing/api"]);
    const target = path.join(tempDir(), "login");
    // Relative to where git was run, not to this process.
    await worktree(root, "add", "-b", "feat/login", path.relative(root, target));

    for (const rel of ["packages/shared", "services/billing/api"]) expect(branchOf(target, rel)).toBe("feat/login");
    expect(fs.existsSync(path.join(target, ".gitnext.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "AGENTS.md"), "utf8")).toContain("`services/billing/api`");

    const { out } = await worktree(root, "list");
    expect(out.indexOf(root)).toBeGreaterThan(-1);
    expect(out.indexOf(target)).toBeGreaterThan(out.indexOf(root));

    const porcelain = (await worktree(root, "list", "--porcelain")).out;
    expect(porcelain).toContain(`packages/shared: worktree ${path.join(target, "packages/shared")}\n`);
    await expect(worktree(root, "list", "--porcelain", "-z")).rejects.toThrow("can't be combined");

    await worktree(root, "remove", target);
    expect(fs.existsSync(target)).toBe(false);
    expect(gitIn(path.join(root, "packages/shared"), "worktree", "list")).not.toContain(target);
  });

  it("only includes focused repos", async () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    write(root, ".gitnext-focus", "services\n");
    const target = path.join(tempDir(), "only-api");
    await worktree(root, "add", target);
    expect(branchOf(target, "services/api")).toBe("only-api");
    expect(fs.existsSync(path.join(target, "apps/web"))).toBe(false);
  });

  it("refuses -b for a branch that exists, and a name no repo has, before creating anything", async () => {
    const root = makeWorkspace(["api", "web"]);
    gitIn(path.join(root, "web"), "branch", "taken");
    const target = path.join(tempDir(), "ws");
    await expect(worktree(root, "add", "-b", "taken", target)).rejects.toThrow("already exists in: web");
    await expect(worktree(root, "add", target, "typo")).rejects.toThrow("No repository has a branch named 'typo'");
    expect(gitIn(path.join(root, "api"), "branch", "--list", "taken")).toBe("");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("checks out an existing branch, local or only on origin, and creates it where missing", async () => {
    const root = makeWorkspace(["api", "web", "docs"]);
    gitIn(path.join(root, "web"), "branch", "feat/x");
    const api = path.join(root, "api");
    addOrigin(api);
    gitIn(api, "switch", "-q", "-c", "feat/x");
    commit(api, "remote.txt", "x", "remote work");
    gitIn(api, "push", "-q", "origin", "feat/x");
    gitIn(api, "switch", "-q", "-");
    gitIn(api, "branch", "-D", "feat/x");

    const target = path.join(tempDir(), "ws");
    await worktree(root, "add", target, "feat/x");
    for (const rel of ["api", "web", "docs"]) expect(branchOf(target, rel)).toBe("feat/x");
    expect(fs.existsSync(path.join(target, "api/remote.txt"))).toBe(true);
    expect(gitIn(path.join(target, "api"), "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/feat/x");
  });

  it("starts new branches from an explicit start point", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    commit(api, "later.txt", "x", "later");
    const target = path.join(tempDir(), "ws");
    await worktree(root, "add", "-b", "old", target, "HEAD~1");
    expect(fs.existsSync(path.join(target, "api/later.txt"))).toBe(false);
  });

  it("rolls back every created worktree and branch when one repo fails", async () => {
    const root = makeWorkspace(["a-lib", "b-svc"]);
    gitIn(path.join(root, "b-svc"), "switch", "-q", "-c", "busy");
    const target = path.join(tempDir(), "ws-busy");

    await expect(worktree(root, "add", target, "busy")).rejects.toThrow(/already (checked out|used by worktree)/);
    expect(fs.existsSync(target)).toBe(false);
    expect(gitIn(path.join(root, "a-lib"), "branch", "--list", "busy")).toBe("");
    expect(gitIn(path.join(root, "a-lib"), "worktree", "list")).not.toContain(target);
  });

  it("refuses to remove a workspace with uncommitted changes unless forced", async () => {
    const root = makeWorkspace(["api", "web"]);
    const target = path.join(tempDir(), "wip");
    await worktree(root, "add", target);
    write(target, "web/scratch.txt", "draft");

    await expect(worktree(root, "remove", target)).rejects.toThrow("Uncommitted changes in: web");
    expect(fs.existsSync(path.join(target, "api"))).toBe(true);
    await worktree(root, "remove", "-f", target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("never touches a folder it did not create", async () => {
    const root = makeWorkspace(["api"]);
    const other = tempDir();
    write(other, "CLAUDE.md", "mine");
    await expect(worktree(root, "remove", "--force", other)).rejects.toThrow("is not a worktree of this workspace");
    // A worktree made with plain git inside one repo: its parent folder isn't a workspace.
    gitIn(path.join(root, "api"), "worktree", "add", "-q", path.join(other, "api"));
    await expect(worktree(root, "remove", "--force", other)).rejects.toThrow("is not a worktree of this workspace");
    expect(fs.readFileSync(path.join(other, "CLAUDE.md"), "utf8")).toBe("mine");
    await expect(worktree(root, "remove", root)).rejects.toThrow("current workspace");
  });

  it("prunes everywhere and refuses what it can't do across repos", async () => {
    const root = makeWorkspace(["api", "web"]);
    const target = path.join(tempDir(), "gone");
    await worktree(root, "add", target);
    fs.rmSync(target, { recursive: true });
    expect((await worktree(root, "prune")).result).toBe(0);
    for (const rel of ["api", "web"]) expect(gitIn(path.join(root, rel), "worktree", "list")).not.toContain(target);

    await expect(worktree(root, "add", "--detach", target)).rejects.toThrow("Unknown option '--detach'");
    await expect(worktree(root, "lock", target)).rejects.toThrow("isn't supported across repositories");
  });
});
