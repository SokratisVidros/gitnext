import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { worktreeAdd } from "../src/commands/worktree.js";
import { resolveBase } from "../src/core/base.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { addOrigin, capture, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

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
    const origin = addOrigin(api);
    const clone = path.join(tempDir(), "clone");
    gitIn(tempDir(), "clone", "-q", origin, clone);
    write(clone, "upstream.txt", "theirs");
    gitIn(clone, "add", "-A");
    gitIn(clone, "commit", "-qm", "upstream");
    gitIn(clone, "push", "-q");
    write(api, "local.txt", "unpushed");
    gitIn(api, "add", "-A");
    gitIn(api, "commit", "-qm", "unpushed");

    const { result } = await capture(() => worktreeAdd("feat/x", {}, loadWorkspace(root)));
    const dir = result.data.repos[0]!.path;
    expect(result.data.repos[0]!.from).toBe("origin/main");
    expect(fs.existsSync(path.join(dir, "local.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "upstream.txt"))).toBe(true);
    expect(() => gitIn(dir, "rev-parse", "--abbrev-ref", "@{upstream}")).toThrow();
  });
});

describe("setup commands", () => {
  it("run in each new worktree; failures are reported, not rolled back", async () => {
    const root = makeWorkspace(["api", "web", "docs"]);
    write(root, ".gitnext.yaml", 'repos:\n  api:\n    setup: "echo ready > setup.txt"\n  web:\n    setup: "echo boom >&2; exit 3"\n');

    const { result } = await capture(() => worktreeAdd("feat/setup", {}, loadWorkspace(root)));
    const [api, docs, web] = result.data.repos;
    expect(api!.setup).toEqual({ command: "echo ready > setup.txt", exitCode: 0 });
    expect(fs.readFileSync(path.join(api!.path, "setup.txt"), "utf8")).toBe("ready\n");
    expect(web!.setup).toMatchObject({ exitCode: 3, output: "boom" });
    expect(docs!.setup).toBeNull();
    expect(fs.existsSync(web!.path)).toBe(true);

    const skipped = await capture(() => worktreeAdd("feat/no-setup", { setup: false }, loadWorkspace(root)));
    expect(skipped.result.data.repos.every((r) => r.setup === null)).toBe(true);
  });
});
