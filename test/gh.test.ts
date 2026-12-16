import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runShim } from "../src/shim/index.js";
import { addOrigin, capture, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

const FAKE_GH = path.join(import.meta.dirname, "fake-gh.mjs");
fs.chmodSync(FAKE_GH, 0o755);
process.env.GITNEXT_REAL_GH = FAKE_GH;

let ghDir = "";
beforeEach(() => {
  ghDir = tempDir();
  process.env.FAKE_GH_DIR = ghDir;
  delete process.env.FAKE_GH_FAIL;
  delete process.env.FAKE_GH_MERGE_STATE;
  delete process.env.FAKE_GH_PENDING;
});

const gh = (cwd: string, ...args: string[]) => capture(() => runShim("gh", args, cwd));
const calls = () =>
  (fs.existsSync(path.join(ghDir, "calls.jsonl")) ? fs.readFileSync(path.join(ghDir, "calls.jsonl"), "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { repo: string; args: string[] });
const callsTo = (sub: string) => calls().filter((c) => c.args[1] === sub && !c.args.includes("--json"));
const prs = (repo: string) => JSON.parse(fs.readFileSync(path.join(ghDir, `${repo}.json`), "utf8"));

/** core ← web (web depends on core), both on feat/x with a new commit; docs untouched on main. */
function workspace(): string {
  const root = makeWorkspace(["libs/core", "apps/web", "docs"]);
  write(root, ".gitnext.yaml", "repos:\n  apps/web:\n    depends_on: [libs/core]\n");
  for (const rel of ["libs/core", "apps/web", "docs"]) addOrigin(path.join(root, rel));
  for (const rel of ["libs/core", "apps/web"]) {
    const repo = path.join(root, rel);
    gitIn(repo, "switch", "-qc", "feat/x");
    write(repo, "change.txt", rel);
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", `change ${rel}`);
  }
  return root;
}

describe("gh pr create across repos", () => {
  it("pushes, opens one PR per changed repo in merge order, and links them", async () => {
    const root = workspace();
    const { result, out } = await gh(root, "pr", "create", "--fill");

    expect(result).toBe(0);
    expect(gitIn(path.join(root, "apps/web"), "ls-remote", "--heads", "origin", "feat/x")).toContain("feat/x");
    expect(callsTo("create").map((c) => [c.repo, c.args.slice(2)])).toEqual([
      ["core", ["--head", "feat/x", "--base", "main", "--fill"]],
      ["web", ["--head", "feat/x", "--base", "main", "--fill"]],
    ]);
    const [core] = prs("core");
    const [web] = prs("web");
    const changeId = /Change-Id: (I[0-9a-f]{40})/.exec(core.body)![1];
    expect(web.body).toContain(changeId);
    expect(web.body).toContain("1. acme/core#1\n2. acme/web#1 (this pull request)");
    expect(out).toContain("Linked pull requests (merge upstream first)");
    expect(fs.existsSync(path.join(ghDir, "docs.json"))).toBe(false);

    const again = await gh(root, "pr", "create", "--fill");
    expect(again.result).toBe(0);
    expect(callsTo("create")).toHaveLength(2);
    expect(callsTo("edit")).toHaveLength(2);
  });

  it("needs content up front and one branch everywhere", async () => {
    const root = workspace();
    await expect(gh(root, "pr", "create")).rejects.toThrow("needs their content up front");
    await expect(gh(root, "pr", "create", "--title", "x")).rejects.toThrow("needs their content up front");
    await expect(gh(root, "pr", "create", "--fill", "--web")).rejects.toThrow("--web");

    gitIn(path.join(root, "apps/web"), "branch", "-qm", "feat/other");
    await expect(gh(root, "pr", "create", "--fill")).rejects.toThrow("different branches");
    expect(callsTo("create")).toEqual([]);
  });

  it("stops on a dependency cycle before pushing anything", async () => {
    const root = workspace();
    write(root, ".gitnext.yaml", "repos:\n  apps/web:\n    depends_on: [libs/core]\n  libs/core:\n    depends_on: [apps/web]\n");
    await expect(gh(root, "pr", "create", "--fill")).rejects.toThrow("Dependency cycle");
    expect(gitIn(path.join(root, "libs/core"), "ls-remote", "--heads", "origin", "feat/x")).toBe("");
  });
});

describe("gh pr merge across repos", () => {
  it("merges upstream first and stops at the first failure; a rerun finishes the rest", async () => {
    const root = workspace();
    await gh(root, "pr", "create", "--fill");
    await expect(gh(root, "pr", "merge")).rejects.toMatchObject({ message: "Choose how to merge.", hint: "Add --merge, --squash or --rebase." });
    await expect(gh(root, "pr", "merge", "--squash", "--auto")).rejects.toThrow("--auto");

    process.env.FAKE_GH_FAIL = "web";
    const failed = await gh(root, "pr", "merge", "--squash");
    expect(failed.result).toBe(1);
    expect(failed.out).toContain("Not merged yet: acme/web#1");
    expect(prs("core")[0].state).toBe("MERGED");

    delete process.env.FAKE_GH_FAIL;
    expect((await gh(root, "pr", "merge", "--squash")).result).toBe(0);
    expect(callsTo("merge").map((c) => c.repo)).toEqual(["core", "web", "web"]);
    expect(prs("web")[0].state).toBe("MERGED");
  });

  it("merges nothing when any pull request is not ready", async () => {
    const root = workspace();
    process.env.FAKE_GH_MERGE_STATE = "BLOCKED";
    await gh(root, "pr", "create", "--fill");
    await expect(gh(root, "pr", "merge", "--squash")).rejects.toThrow("required checks or reviews are missing");
    expect(callsTo("merge")).toEqual([]);
  });
});

describe("other gh commands at the root", () => {
  it("runs view and checks only where the branch has a pull request", async () => {
    const root = workspace();
    await gh(root, "pr", "create", "--fill");
    const { out } = await gh(root, "pr", "checks");
    expect(callsTo("checks").map((c) => [c.repo, c.args[2]]).sort()).toEqual([
      ["core", "1"],
      ["web", "1"],
    ]);
    expect(out).toContain("✓ 1 repo(s) without a pull request for this branch");

    await gh(root, "pr", "status");
    expect(callsTo("status").map((c) => c.repo).sort()).toEqual(["core", "docs", "web"]);

    process.env.FAKE_GH_PENDING = "web";
    const pending = await gh(root, "pr", "checks");
    expect(pending.result).toBe(8);
    expect(pending.out).toContain("Checks still running in: apps/web");
    expect(pending.out).not.toContain("Failed in");
    await expect(gh(root, "pr", "checks", "--watch")).rejects.toThrow("--watch");
  });

  it("refuses bare PR numbers but passes URLs and -R straight through", async () => {
    const root = workspace();
    await expect(gh(root, "pr", "view", "12")).rejects.toThrow("PR numbers differ in every repository");
    await gh(root, "pr", "view", "https://github.com/acme/web/pull/1");
    await gh(root, "pr", "view", "1", "-R", "acme/web");
    expect(calls().map((c) => c.args.join(" "))).toEqual(["pr view https://github.com/acme/web/pull/1", "pr view 1 -R acme/web"]);
  });

  it("adds a cloned repository to the workspace", async () => {
    const root = workspace();
    expect((await gh(path.join(root, "apps"), "repo", "clone", "acme/admin")).result).toBe(0);
    expect(fs.readFileSync(path.join(root, ".gitnext.yaml"), "utf8")).toContain("apps/admin");
    expect(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")).toContain("`apps/admin`");
  });
});
