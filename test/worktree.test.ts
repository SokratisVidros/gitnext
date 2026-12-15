import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultWorktreeDir, listWorkspaces, worktreeAdd, worktreeRemove } from "../src/commands/worktree.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { capture, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

const add = async (root: string, branch: string, dir?: string) => {
  const { result } = await capture(() => worktreeAdd(branch, { dir }, loadWorkspace(root)));
  return { result: result.data.path, report: result };
};

describe("gitnext worktree", () => {
  it("adds, lists and removes a workspace that mirrors the nested layout", async () => {
    const root = makeWorkspace(["packages/shared", "services/billing/api"]);
    const { result: target } = await add(root, "feat/login");

    expect(target).toBe(defaultWorktreeDir(root, "feat/login"));
    expect(path.basename(target)).toBe(`${path.basename(root)}--feat-login`);
    for (const rel of ["packages/shared", "services/billing/api"]) {
      expect(gitIn(path.join(target, rel), "branch", "--show-current")).toBe("feat/login");
    }
    expect(fs.existsSync(path.join(target, ".gitnext.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "AGENTS.md"), "utf8")).toContain("`services/billing/api`");

    const groups = await listWorkspaces(loadWorkspace(root));
    expect([...groups]).toEqual([[target, { branches: new Set(["feat/login"]), repos: 2 }]]);

    await capture(() => worktreeRemove("feat/login", {}, loadWorkspace(root)));
    expect(fs.existsSync(target)).toBe(false);
    expect(gitIn(path.join(root, "packages/shared"), "worktree", "list")).not.toContain(target);
  });

  it("only includes focused repos", async () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    write(root, ".gitnext-focus", "services\n");
    const { result: target } = await add(root, "only-api");
    expect(fs.existsSync(path.join(target, "services/api"))).toBe(true);
    expect(fs.existsSync(path.join(target, "apps/web"))).toBe(false);
  });

  it("rolls back every created worktree and branch when one repo fails", async () => {
    const root = makeWorkspace(["a-lib", "b-svc"]);
    gitIn(path.join(root, "b-svc"), "switch", "-q", "-c", "busy");
    const target = path.join(tempDir(), "ws-busy");

    await expect(add(root, "busy", target)).rejects.toThrow(/already (checked out|used by worktree)/);
    expect(fs.existsSync(target)).toBe(false);
    expect(gitIn(path.join(root, "a-lib"), "branch", "--list", "busy")).toBe("");
    expect(gitIn(path.join(root, "a-lib"), "worktree", "list")).not.toContain(target);
  });

  it("refuses to remove a workspace with uncommitted changes unless forced", async () => {
    const root = makeWorkspace(["api", "web"]);
    const { result: target } = await add(root, "wip");
    write(target, "web/scratch.txt", "draft");

    await expect(worktreeRemove(target, {}, loadWorkspace(root))).rejects.toThrow("Uncommitted changes in: web");
    expect(fs.existsSync(path.join(target, "api"))).toBe(true);

    await capture(() => worktreeRemove(target, { force: true }, loadWorkspace(root)));
    expect(fs.existsSync(target)).toBe(false);
  });
});
