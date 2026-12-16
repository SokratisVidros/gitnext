import path from "node:path";
import { describe, expect, it } from "vitest";
import { updateCommand, type RepoUpdate } from "../src/commands/update.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { runShim } from "../src/shim/index.js";
import { addOrigin, capture, commit as commitAs, commitUpstream, gitIn, makeWorkspace, write } from "./helpers.js";

const commit = (repo: string, file: string, content: string) => commitAs(repo, file, content, `local ${file}`);

async function update(root: string, fetch = true): Promise<Record<string, RepoUpdate>> {
  const { result } = await capture(() => updateCommand({ fetch }, loadWorkspace(root)));
  return Object.fromEntries(result.data.repos.map((r) => [r.name, r]));
}

describe("gitnext update", () => {
  it("rebases feature branches onto origin's base, skips dirty repos and aborts conflicts", async () => {
    const root = makeWorkspace(["clean", "behind", "dirty", "clash"]);
    const repo = (rel: string) => path.join(root, rel);
    const origins = Object.fromEntries(["clean", "behind", "dirty", "clash"].map((r) => [r, addOrigin(repo(r))]));

    gitIn(repo("behind"), "switch", "-qc", "feat");
    commit(repo("behind"), "feature.txt", "mine");
    commitUpstream(origins.behind!, "upstream.txt", "theirs");

    commitUpstream(origins.dirty!, "upstream.txt", "theirs");
    write(repo("dirty"), "README.md", "edited");

    commit(repo("clash"), "README.md", "mine");
    commitUpstream(origins.clash!, "README.md", "theirs");

    const results = await update(root);
    expect(results.clean).toMatchObject({ result: "up-to-date", base: "origin/main" });
    expect(results.behind).toMatchObject({ result: "rebased", branch: "feat", commits: 1 });
    expect(gitIn(repo("behind"), "log", "--format=%s")).toBe("local feature.txt\nupstream upstream.txt\ninit");
    expect(results.dirty).toMatchObject({ result: "skipped", reason: "uncommitted changes" });
    expect(results.clash).toMatchObject({ result: "conflict" });
    expect(gitIn(repo("clash"), "status", "--porcelain")).toBe("");
    expect(gitIn(repo("clash"), "log", "-1", "--format=%s")).toBe("local README.md");
  });

  it("leaves pushed branches diverged; git push --force-with-lease updates them across repos", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    const origin = addOrigin(api);
    gitIn(api, "switch", "-qc", "feat");
    commit(api, "feature.txt", "mine");
    gitIn(api, "push", "-q", "-u", "origin", "feat");
    commitUpstream(origin, "upstream.txt", "theirs");

    expect((await update(root)).api).toMatchObject({ result: "rebased" });
    const push = (...args: string[]) => capture(() => runShim("git", ["push", ...args], root));
    expect((await push()).result).toBe(1);
    expect((await push("--force-with-lease")).result).toBe(0);
    expect(gitIn(api, "rev-parse", "HEAD")).toBe(gitIn(api, "rev-parse", "origin/feat"));
  });

  it("works offline against local branches and says when there is no base", async () => {
    const root = makeWorkspace(["api"]);
    write(root, ".gitnext.yaml", "repos:\n  api:\n    base_branch: develop\n");
    expect((await update(root, false)).api).toMatchObject({ result: "skipped", reason: "base branch develop not found" });
  });
});
