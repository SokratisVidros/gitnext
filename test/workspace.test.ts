import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readConfig, writeInferred } from "../src/core/config.js";
import { GitnextError } from "../src/core/term.js";
import {
  discoverRepos,
  FOCUS_FILE,
  loadWorkspace,
  locate,
  requireWorkspace,
  topologicalOrder,
  type Repo,
} from "../src/core/workspace.js";
import { gitIn, makeRepo, makeWorkspace, tempDir, write } from "./helpers.js";

const rels = (repos: Repo[]) => repos.map((r) => r.relPath);

describe("discoverRepos", () => {
  it("finds repos 1–5 levels deep, sorted by relPath", () => {
    const root = makeWorkspace(["services/billing/api", "apps/web", "packages/core/shared", "a/b/c/d/deep"]);
    makeRepo(root, "x/y/z/w/v/too-deep");
    expect(rels(discoverRepos(root))).toEqual(["a/b/c/d/deep", "apps/web", "packages/core/shared", "services/billing/api"]);
  });

  it("stops at a repo and skips hidden and dependency folders", () => {
    const root = makeWorkspace(["apps/web"]);
    makeRepo(root, "apps/web/vendored/inner");
    makeRepo(root, "node_modules/pkg");
    makeRepo(root, ".cache/thing");
    expect(rels(discoverRepos(root))).toEqual(["apps/web"]);
  });

  it("drops linked worktrees whose main checkout is also discovered", () => {
    const root = makeWorkspace(["lib"]);
    gitIn(path.join(root, "lib"), "worktree", "add", "-q", path.join(root, "lib-feature"), "-b", "feature");
    expect(rels(discoverRepos(root))).toEqual(["lib"]);

    const elsewhere = tempDir();
    gitIn(path.join(root, "lib"), "worktree", "add", "-q", path.join(elsewhere, "lib"), "-b", "other");
    const [linked] = discoverRepos(elsewhere);
    expect(linked?.primary).toBe(path.join(root, "lib"));
  });
});

describe("locate", () => {
  it("prefers whichever of .git / .gitnext.yaml is closest", () => {
    const root = makeWorkspace(["svc/api"]);
    fs.mkdirSync(path.join(root, "svc/api/src"));
    expect(locate(path.join(root, "svc/api/src"))).toEqual({ kind: "repo", root: path.join(root, "svc/api") });
    expect(locate(path.join(root, "svc"))).toEqual({ kind: "workspace", root });
    expect(locate(tempDir())).toEqual({ kind: "none" });
  });
});

describe("requireWorkspace", () => {
  it("works from inside a repo, scoped to the whole workspace", () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    fs.mkdirSync(path.join(root, "apps/web/src"));
    const ws = requireWorkspace(path.join(root, "apps/web/src"));
    expect(ws.root).toBe(root);
    expect(rels(ws.scoped)).toEqual(["apps/web", "services/api"]);
  });
});

describe("focus scoping", () => {
  const root = makeWorkspace(["apps/web", "services/billing/api", "services/billing/worker", "services/auth/api"]);
  afterEach(() => {
    delete process.env.ACTIVE_REPOS;
    fs.rmSync(path.join(root, FOCUS_FILE), { force: true });
  });

  it("matches basename, relPath and folder prefix from .gitnext-focus", () => {
    write(root, FOCUS_FILE, "# comment\nweb\nservices/billing\n");
    expect(rels(loadWorkspace(root).scoped)).toEqual(["apps/web", "services/billing/api", "services/billing/worker"]);
  });

  it("lets ACTIVE_REPOS override the focus file", () => {
    write(root, FOCUS_FILE, "web\n");
    process.env.ACTIVE_REPOS = "services/auth/api, services/billing/worker";
    expect(rels(loadWorkspace(root).scoped)).toEqual(["services/auth/api", "services/billing/worker"]);
  });

  it("matches every repo sharing an ambiguous basename", () => {
    process.env.ACTIVE_REPOS = "api";
    expect(rels(loadWorkspace(root).scoped)).toEqual(["services/auth/api", "services/billing/api"]);
  });

  it("narrows scope to the current group folder", () => {
    expect(rels(loadWorkspace(root, path.join(root, "services/billing")).scoped)).toEqual([
      "services/billing/api",
      "services/billing/worker",
    ]);
  });
});

describe("topologicalOrder", () => {
  const repo = (relPath: string, dependsOn: string[] = []): Repo => ({
    name: path.basename(relPath),
    relPath,
    absPath: `/${relPath}`,
    gitDir: `/${relPath}/.git`,
    dependsOn,
  });

  it("puts upstream repos first and breaks ties by relPath", () => {
    const order = topologicalOrder([repo("web", ["api", "shared"]), repo("api", ["shared"]), repo("shared"), repo("docs")]);
    expect(rels(order)).toEqual(["docs", "shared", "api", "web"]);
  });

  it("throws a descriptive error on cycles", () => {
    expect(() => topologicalOrder([repo("a", ["b"]), repo("b", ["a"]), repo("c")])).toThrow(GitnextError);
    expect(() => topologicalOrder([repo("a", ["b"]), repo("b", ["a"]), repo("c")])).toThrow("Dependency cycle between: a, b");
  });
});

describe(".gitnext.yaml", () => {
  it("rewrites inferred edges but keeps user depends_on and comments", () => {
    const root = makeWorkspace(["api", "shared", "web"]);
    write(root, ".gitnext.yaml", "# my notes\nrepos:\n  web:\n    depends_on: [api]\n");
    writeInferred(root, new Map([["api", ["shared"]], ["web", ["shared"]]]));
    writeInferred(root, new Map([["api", ["shared"]], ["web", []]]));

    const text = fs.readFileSync(path.join(root, ".gitnext.yaml"), "utf8");
    expect(text).toContain("# my notes");
    expect(readConfig(root).repos).toEqual({
      web: { depends_on: ["api"], inferred: [] },
      api: { depends_on: [], inferred: ["shared"] },
    });
    expect(loadWorkspace(root).repos.find((r) => r.name === "web")?.dependsOn).toEqual(["api"]);
  });
});
