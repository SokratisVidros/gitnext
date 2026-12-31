import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBase } from "../src/core/base.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { runShim } from "../src/shim/index.js";
import { addOrigin, capture, commit, commitUpstream, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

/** `git worktree add -b <branch> …` at the root; returns the new folder and what was printed. */
async function addWorktree(root: string, branch: string, ...flags: string[]) {
  const target = path.join(tempDir(), "ws");
  const { result, out } = await capture(() => runShim("git", ["worktree", "add", "-b", branch, ...flags, target], root));
  expect(result).toBe(0);
  return { target, out };
}

const repoOf = (root: string, rel: string) => loadWorkspace(root).repos.find((r) => r.relPath === rel)!;

describe("base branch", () => {
  it("prefers base_branch, then origin's default branch, then a local main", async () => {
    const root = makeWorkspace(["local", "remote", "custom"]);
    addOrigin(path.join(root, "remote"));
    gitIn(path.join(root, "custom"), "branch", "stage");
    write(root, ".gitnext.yaml", "repos:\n  custom:\n    base_branch: stage\n  local:\n    base_branch: nope\n");

    expect(await resolveBase(repoOf(root, "remote"))).toEqual({ branch: "main", ref: "origin/main" });
    expect(await resolveBase(repoOf(root, "custom"))).toEqual({ branch: "stage", ref: "stage" });
    expect(await resolveBase(repoOf(root, "local"))).toBeUndefined();
  });

  it("starts new worktree branches from freshly fetched origin base, without tracking it", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    commitUpstream(addOrigin(api), "upstream.txt", "theirs");
    commit(api, "local.txt", "unpushed", "unpushed");

    const { target, out } = await addWorktree(root, "feat/x");
    const dir = path.join(target, "api");
    expect(out).toContain("api from origin/main");
    expect(fs.existsSync(path.join(dir, "local.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "upstream.txt"))).toBe(true);
    expect(() => gitIn(dir, "rev-parse", "--abbrev-ref", "@{upstream}")).toThrow();
  });
});

describe("setup commands", () => {
  it("run in each new worktree; failures are reported, not rolled back", async () => {
    const root = makeWorkspace(["api", "web", "docs"]);
    write(root, ".gitnext.yaml", 'repos:\n  api:\n    setup: "echo ready > setup.txt"\n  web:\n    setup: "echo boom >&2; exit 3"\n');

    const { target, out } = await addWorktree(root, "feat/setup");
    expect(fs.readFileSync(path.join(target, "api/setup.txt"), "utf8")).toBe("ready\n");
    expect(out).toContain("✓ setup api: echo ready > setup.txt");
    expect(out).toContain("! setup web: echo boom >&2; exit 3 failed (exit 3)\nboom");
    expect(out).not.toContain("setup docs");
    expect(fs.existsSync(path.join(target, "web"))).toBe(true);

    const skipped = await addWorktree(root, "feat/no-setup", "--no-setup");
    expect(skipped.out).not.toContain("setup api");
    expect(fs.existsSync(path.join(skipped.target, "api/setup.txt"))).toBe(false);
  });
});
