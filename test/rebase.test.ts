import path from "node:path";
import { describe, expect, it } from "vitest";
import { runShim } from "../src/shim/index.js";
import { addOrigin, capture, commit as commitAs, commitUpstream, gitIn, makeWorkspace, write } from "./helpers.js";

const commit = (repo: string, file: string, content: string) => commitAs(repo, file, content, `local ${file}`);

const git = (root: string, ...args: string[]) => capture(() => runShim("git", args, root));

/** Runs `git rebase` at the root and returns the exit code and each repo's line of the table. */
async function rebase(root: string, ...args: string[]) {
  const { result, out } = await git(root, "rebase", ...args);
  return { code: result, out, row: (rel: string) => out.split("\n").find((l) => l.startsWith(`${rel} `))!.split(/\s{2,}/).map((c) => c.trim()) };
}

describe("git rebase at the workspace root", () => {
  it("rebases onto origin's base, leaves dirty repos alone and aborts conflicts", async () => {
    const names = ["clean", "behind", "dirty", "clash", "untracked"];
    const root = makeWorkspace(names);
    const repo = (rel: string) => path.join(root, rel);
    const origins = Object.fromEntries(names.map((r) => [r, addOrigin(repo(r))]));

    gitIn(repo("behind"), "switch", "-qc", "feat");
    commit(repo("behind"), "feature.txt", "mine");
    commitUpstream(origins.behind!, "upstream.txt", "theirs");

    commitUpstream(origins.dirty!, "upstream.txt", "theirs");
    write(repo("dirty"), "README.md", "edited");

    commit(repo("clash"), "README.md", "mine");
    commitUpstream(origins.clash!, "README.md", "theirs");

    // As in git, an untracked file matters only when it is in the way.
    write(repo("untracked"), "upstream.txt", "mine");
    commitUpstream(origins.untracked!, "upstream.txt", "theirs");

    await git(root, "fetch");
    const { code, out, row } = await rebase(root, "origin/HEAD");
    expect(code).toBe(1);
    expect(row("clean").slice(1, 4)).toEqual(["main", "origin/main", "up-to-date"]);
    expect(row("behind").slice(1, 4)).toEqual(["feat", "origin/main", "rebased (+1)"]);
    expect(gitIn(repo("behind"), "log", "--format=%s")).toBe("local feature.txt\nupstream upstream.txt\ninit");
    expect(row("dirty").slice(3, 5)).toEqual(["blocked", "uncommitted changes"]);
    expect(row("clash")[3]).toBe("conflict");
    expect(gitIn(repo("clash"), "status", "--porcelain")).toBe("");
    expect(gitIn(repo("clash"), "log", "-1", "--format=%s")).toBe("local README.md");
    expect(row("untracked")[3]).toBe("failed");
    expect(out).toContain("Not rebased in 3 repositories: clash, dirty, untracked");
  });

  it("leaves pushed branches diverged; git push --force-with-lease updates them across repos", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    const origin = addOrigin(api);
    gitIn(api, "switch", "-qc", "feat");
    commit(api, "feature.txt", "mine");
    gitIn(api, "push", "-q", "-u", "origin", "feat");
    commitUpstream(origin, "upstream.txt", "theirs");

    await git(root, "fetch");
    expect((await rebase(root, "origin/HEAD")).code).toBe(0);
    expect((await git(root, "push")).result).toBe(1);
    expect((await git(root, "push", "--force-with-lease")).result).toBe(0);
    expect(gitIn(api, "rev-parse", "HEAD")).toBe(gitIn(api, "rev-parse", "origin/feat"));
  });

  it("honors base_branch for origin/HEAD, and defaults to the upstream like git", async () => {
    const root = makeWorkspace(["api", "web"]);
    const api = path.join(root, "api");
    addOrigin(api);
    gitIn(api, "switch", "-qc", "stage");
    commit(api, "stage.txt", "x");
    gitIn(api, "push", "-q", "origin", "stage");
    gitIn(api, "switch", "-q", "main");
    write(root, ".gitnext.yaml", "repos:\n  api:\n    base_branch: stage\n");

    const upstream = await rebase(root);
    expect(upstream.code).toBe(0);
    expect(upstream.row("api")[3]).toBe("up-to-date");
    expect(upstream.row("web").slice(3, 5)).toEqual(["skipped", "no upstream"]);
    expect((await rebase(root, "origin/HEAD")).row("api").slice(2, 4)).toEqual(["origin/stage", "rebased (+1)"]);
  });

  it("fails when no repo has the ref, and refuses options that need one repo", async () => {
    const root = makeWorkspace(["api", "web"]);
    await expect(rebase(root, "nope")).rejects.toThrow("Nothing to rebase onto:\n  api: no nope here");
    await expect(rebase(root, "-i", "main")).rejects.toThrow("Unknown option '-i'");
    await expect(rebase(root, "--abort")).rejects.toThrow("Unknown option '--abort'");
  });
});
