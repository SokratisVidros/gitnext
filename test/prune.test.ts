import path from "node:path";
import { describe, expect, it } from "vitest";
import { pruneCommand } from "../src/commands/prune.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { addOrigin, capture, commit, gitIn, makeWorkspace, tempDir } from "./helpers.js";

const prune = async (root: string, options: Parameters<typeof pruneCommand>[0] = {}) =>
  (await capture(() => pruneCommand(options, loadWorkspace(root)))).result;

const branches = (repo: string) => gitIn(repo, "branch", "--format=%(refname:short)").split("\n").sort();

describe("gitnext prune", () => {
  it("previews merged branches, keeps busy and unmerged ones, and deletes with --yes", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    gitIn(api, "branch", "merged");
    gitIn(api, "branch", "in-worktree");
    gitIn(api, "worktree", "add", "-q", path.join(tempDir(), "wt"), "in-worktree");
    gitIn(api, "switch", "-qc", "unmerged");
    commit(api, "x.txt", "x", "wip");
    gitIn(api, "switch", "-qc", "current", "main");

    const preview = await prune(root);
    expect(preview.data.applied).toBe(false);
    expect(preview.data.branches.map((b) => [b.name, b.reason, b.deleted])).toEqual([["merged", "merged", false]]);
    expect(branches(api)).toContain("merged");

    const applied = await prune(root, { yes: true });
    expect(applied.data.branches).toMatchObject([{ name: "merged", repo: "api", path: api, deleted: true, error: null }]);
    expect(branches(api)).toEqual(["current", "in-worktree", "main", "unmerged"]);
  });

  it("adds branches whose upstream is gone with --gone --fetch", async () => {
    const root = makeWorkspace(["web"]);
    const web = path.join(root, "web");
    addOrigin(web);
    gitIn(web, "switch", "-qc", "shipped");
    commit(web, "y.txt", "y", "shipped");
    gitIn(web, "push", "-q", "-u", "origin", "shipped");
    gitIn(web, "switch", "-q", "main");
    gitIn(web, "push", "-q", "origin", "--delete", "shipped");

    expect((await prune(root, { fetch: true })).data.branches).toEqual([]);
    const gone = await prune(root, { gone: true, fetch: true, yes: true });
    expect(gone.data.branches).toMatchObject([{ name: "shipped", reason: "gone", deleted: true }]);
    expect(branches(web)).toEqual(["main"]);
  });
});
