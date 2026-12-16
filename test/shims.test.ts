import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGitArgv, routePaths } from "../src/shim/argv.js";
import { commitBlockers } from "../src/shim/handlers.js";
import { runShim } from "../src/shim/index.js";
import { parseStatus, type RepoState } from "../src/core/repo-state.js";
import { loadWorkspace, type Repo } from "../src/core/workspace.js";
import { capture, gitIn, makeWorkspace, tempDir, write } from "./helpers.js";

const shim = (cwd: string, ...args: string[]) => capture(() => runShim("git", args, cwd));

describe("parseGitArgv", () => {
  it("keeps global options and steps aside for repo-targeting ones", () => {
    expect(parseGitArgv(["-c", "color.ui=never", "--no-pager", "log", "-1"])).toEqual({
      globals: ["-c", "color.ui=never", "--no-pager"],
      command: "log",
      args: ["-1"],
      targetsRepo: false,
    });
    expect(parseGitArgv(["-C", "somewhere", "status"]).targetsRepo).toBe(true);
    expect(parseGitArgv(["--git-dir=x", "status"]).targetsRepo).toBe(true);
    expect(parseGitArgv(["--version"])).toMatchObject({ command: undefined });
  });
});

describe("routePaths", () => {
  it("strips the repo prefix and sends each path to its owner", () => {
    const root = makeWorkspace(["services/api", "services/api-gateway", "web"]);
    const ws = loadWorkspace(root);
    const routing = routePaths("add", ["-p", "services/api/a.ts", "web", "services/api-gateway/b.ts"], root, ws);
    expect(routing?.spansFolders).toBe(false);
    expect(Object.fromEntries([...routing!.routes].map(([r, args]) => [r.relPath, args]))).toEqual({
      "services/api": ["-p", "a.ts"],
      web: ["-p", "."],
      "services/api-gateway": ["-p", "b.ts"],
    });
    expect(routePaths("add", ["-A"], root, ws)).toBeUndefined();
  });

  it("never treats option values, branch names or commits as paths", () => {
    const root = makeWorkspace(["docs", "web"]);
    const ws = loadWorkspace(root);
    expect(routePaths("commit", ["-m", "docs"], root, ws)).toBeUndefined();
    expect(routePaths("commit", ["-am", "docs"], root, ws)).toBeUndefined();
    expect(routePaths("switch", ["-c", "docs"], root, ws)).toBeUndefined();
    expect(routePaths("checkout", ["docs"], root, ws)).toBeUndefined();
    expect(routePaths("reset", ["HEAD~1"], root, ws)).toBeUndefined();
  });

  it("sends a group folder to every scoped repo under it", () => {
    const root = makeWorkspace(["services/billing/api", "services/billing/worker", "web"]);
    const ws = loadWorkspace(root);
    const routing = routePaths("add", ["services/billing"], root, ws);
    expect(routing?.spansFolders).toBe(true);
    expect([...routing!.routes.keys()].map((r) => r.relPath)).toEqual(["services/billing/api", "services/billing/worker"]);
  });

  it("routes a deleted file inside a repo", () => {
    const root = makeWorkspace(["api"]);
    const ws = loadWorkspace(root);
    expect([...routePaths("add", ["api/gone.ts"], root, ws)!.routes.values()]).toEqual([["gone.ts"]]);
  });
});

describe("git shim", () => {
  it("passes through untouched inside a single repo", async () => {
    const root = makeWorkspace(["api"]);
    write(root, "api/new.txt", "x");
    fs.mkdirSync(path.join(root, "api/src"));
    const { result, out } = await shim(path.join(root, "api/src"), "status", "--porcelain");
    expect(result).toBe(0);
    expect(out).not.toContain("api:");
  });

  it("passes through outside any workspace", async () => {
    const { result, out } = await shim(tempDir(), "--version");
    expect(result).toBe(0);
    expect(out).toBe("");
  });

  it("hides clean repos in status and prefixes porcelain lines", async () => {
    const root = makeWorkspace(["apps/web", "services/billing/api", "services/auth"]);
    write(root, "services/billing/api/todo.txt", "x");

    const human = await shim(root, "status");
    expect(human.out).toContain("=== REPO: services/billing/api ===");
    expect(human.out).not.toContain("=== REPO: apps/web ===");
    expect(human.out).toContain("✓ 2 clean repo(s) hidden");

    const porcelain = await shim(root, "status", "--porcelain");
    expect(porcelain.out.trim()).toBe("services/billing/api: ?? todo.txt");
  });

  it("refuses NUL-separated output across repos but allows it inside one", async () => {
    const root = makeWorkspace(["api", "web"]);
    write(root, "api/todo.txt", "x");
    await expect(shim(root, "status", "-z")).rejects.toThrow("can't be combined across 2 repositories");
    await expect(shim(root, "status", "-sz")).rejects.toThrow("-z");
    expect((await shim(root, "status", "-z", "--", "api/todo.txt")).out).toBe("api: ?? todo.txt\0\n");
  });

  it("routes git add by path and commits only repos with staged changes", async () => {
    const root = makeWorkspace(["api", "web", "docs"]);
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    write(root, "docs/unstaged.md", "c");
    gitIn(path.join(root, "docs"), "add", "-N", "unstaged.md");

    await shim(root, "add", "api/a.txt", "web/b.txt");
    expect(gitIn(path.join(root, "api"), "diff", "--cached", "--name-only")).toBe("a.txt");

    const { result } = await shim(root, "commit", "-m", "feat: cross-repo");
    expect(result).toBe(0);
    for (const rel of ["api", "web"]) expect(gitIn(path.join(root, rel), "log", "-1", "--format=%s")).toBe("feat: cross-repo");
    expect(gitIn(path.join(root, "docs"), "log", "-1", "--format=%s")).toBe("init");
  });

  it("refuses commits across mismatched branches unless allowed", async () => {
    const root = makeWorkspace(["api", "web"]);
    gitIn(path.join(root, "web"), "switch", "-q", "-c", "other");
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    await shim(root, "add", "-A");

    await expect(shim(root, "commit", "-m", "x")).rejects.toThrow(/different branches/);
    const { result } = await shim(root, "commit", "-m", "x", "--allow-branch-mismatch");
    expect(result).toBe(0);
  });

  it("prints a scoped retry command when a hook fails partway", async () => {
    const root = makeWorkspace(["api", "web"]);
    write(root, "web/.git/hooks/pre-commit", "#!/bin/sh\necho 'lint failed'\nexit 1\n");
    fs.chmodSync(path.join(root, "web/.git/hooks/pre-commit"), 0o755);
    write(root, "api/a.txt", "a");
    write(root, "web/b.txt", "b");
    await shim(root, "add", "-A");

    const { result, out } = await shim(root, "commit", "-m", "two words");
    expect(result).toBe(1);
    expect(out).toContain("✓ Committed in: api");
    expect(out).toContain(`ACTIVE_REPOS="web" git commit -m 'two words'`);
  });

  it("commits everywhere even when the message matches a repo name", async () => {
    const root = makeWorkspace(["docs", "web"]);
    write(root, "docs/a.md", "a");
    write(root, "web/b.ts", "b");
    await shim(root, "add", "-A");
    await shim(root, "commit", "-m", "docs");
    for (const rel of ["docs", "web"]) expect(gitIn(path.join(root, rel), "log", "-1", "--format=%s")).toBe("docs");
  });

  it("creates a branch everywhere even when it is named like a repo", async () => {
    const root = makeWorkspace(["docs", "web"]);
    await shim(root, "switch", "-c", "docs");
    for (const rel of ["docs", "web"]) expect(gitIn(path.join(root, rel), "branch", "--show-current")).toBe("docs");
  });

  it("blocks destructive broadcasts unless --all-repos is passed", async () => {
    const root = makeWorkspace(["api", "web"]);
    write(root, "api/README.md", "changed");
    await expect(shim(root, "reset", "--hard")).rejects.toThrow(/would discard changes/);
    await expect(shim(root, "reset", "HEAD~1")).rejects.toThrow(/rewind history/);
    await expect(shim(root, "checkout", "--", ".")).rejects.toThrow(/would discard changes/);

    await shim(root, "reset", "--hard", "--all-repos");
    expect(gitIn(path.join(root, "api"), "status", "--porcelain")).toBe("");
  });

  it("pushes only repos with unpushed commits, setting upstream when missing", async () => {
    const root = makeWorkspace(["api", "web"]);
    for (const rel of ["api", "web"]) {
      const remote = path.join(tempDir(), `${rel}.git`);
      gitIn(root, "init", "-q", "--bare", remote);
      gitIn(path.join(root, rel), "remote", "add", "origin", remote);
      gitIn(path.join(root, rel), "push", "-q", "-u", "origin", "main");
    }
    gitIn(path.join(root, "api"), "switch", "-q", "-c", "feature");
    write(root, "api/f.txt", "f");
    gitIn(path.join(root, "api"), "add", "-A");
    gitIn(path.join(root, "api"), "commit", "-qm", "feature");

    const { result, out } = await shim(root, "push");
    expect(result).toBe(0);
    expect(out).toContain("=== REPO: api ===");
    expect(out).not.toContain("=== REPO: web ===");
    expect(gitIn(path.join(root, "api"), "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/feature");
  });
});

describe("commitBlockers", () => {
  const target = (relPath: string, state: Partial<RepoState>) => ({
    repo: { relPath } as Repo,
    state: { ...parseStatus(""), branch: "main", ...state },
  });

  it("flags in-progress operations, detached HEAD and branch mismatch", () => {
    expect(
      commitBlockers([target("a", { operation: "merge" }), target("b", { branch: undefined }), target("c", { branch: "dev" })], false),
    ).toEqual([
      "a: merge in progress",
      "b: detached HEAD",
      "Repositories are on different branches (pass --allow-branch-mismatch to go ahead anyway):",
      "  a: main",
      "  b: DETACHED",
      "  c: dev",
    ]);
    expect(commitBlockers([target("a", {}), target("c", { branch: "dev" })], true)).toEqual([]);
  });
});

describe("parseStatus", () => {
  it("reads branch, upstream, ahead/behind and change counts", () => {
    const porcelain = [
      "# branch.oid abc",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 M. N... 100644 100644 100644 a b staged.ts",
      "1 .M N... 100644 100644 100644 a b modified.ts",
      "u UU N... 1 2 3 4 a b c conflict.ts",
      "? new.ts",
    ].join("\n");
    expect(parseStatus(porcelain)).toEqual({
      branch: "main",
      oid: "abc",
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      staged: 1,
      unstaged: 1,
      untracked: 1,
      conflicted: 1,
    });
  });
});

