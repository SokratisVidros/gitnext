// Only logic whose edge cases are too many, or too costly, to reach through a command.
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inferDependencies } from "../src/core/deps.js";
import { discoverRepos, loadWorkspace, topologicalOrder, type Repo } from "../src/core/workspace.js";
import { parseGitArgv, routePaths } from "../src/shim/argv.js";
import { gitIn, makeRepo, makeWorkspace, tempDir, write } from "./helpers.js";

const rels = (repos: Repo[]) => repos.map((r) => r.relPath);

it("parseGitArgv separates global options and notices when git is pointed at one repo", () => {
  expect(parseGitArgv(["-c", "color.ui=never", "--no-pager", "log", "-1"])).toEqual({
    globals: ["-c", "color.ui=never", "--no-pager"],
    command: "log",
    args: ["-1"],
    targetsRepo: false,
  });
  for (const args of [["-C", "x"], ["--git-dir=x"], ["--work-tree", "x"]]) expect(parseGitArgv([...args, "status"]).targetsRepo).toBe(true);
});

describe("routePaths", () => {
  const root = makeWorkspace(["feat", "services/api", "services/api-gateway"]);
  const ws = loadWorkspace(root);
  it.each<[string, Record<string, string> | undefined]>([
    ["add -p services/api/a.ts feat", { "services/api": "-p a.ts", feat: "-p ." }],
    ["add services/api-gateway/b.ts", { "services/api-gateway": "b.ts" }],
    ["add services", { "services/api": ".", "services/api-gateway": "." }],
    ["add feat/deleted.ts", { feat: "deleted.ts" }],
    ["add -A", undefined],
    ["commit -m feat", undefined],
    ["commit -am feat", undefined],
    ["switch -c feat", undefined],
    ["checkout feat", undefined],
    ["checkout -- feat/a.ts", { feat: "-- a.ts" }],
    ["reset HEAD~1", undefined],
    ["log --source feat/README.md", { feat: "--source README.md" }],
    ["log -- feat/deleted.ts", { feat: "-- deleted.ts" }],
    ["log feat/x", undefined],
    ["log main..HEAD --author feat -S feat", undefined],
  ])("%s", (line, expected) => {
    const [command, ...args] = line.split(" ");
    const routing = routePaths(command!, args, root, ws);
    expect(routing && Object.fromEntries([...routing.routes].map(([repo, a]) => [repo.relPath, a.join(" ")]))).toEqual(expected);
  });
});

it("discoverRepos looks 5 levels deep, stops at a repo, and skips dependencies, hidden folders and duplicate worktrees", () => {
  const root = makeWorkspace(["a/b/c/d/deep", "web"]);
  for (const rel of ["a/b/c/d/e/too-deep", "web/nested", "node_modules/pkg", ".cache/thing"]) makeRepo(root, rel);
  gitIn(path.join(root, "web"), "worktree", "add", "-q", path.join(root, "web-copy"));
  expect(rels(discoverRepos(root))).toEqual(["a/b/c/d/deep", "web"]);
});

describe("focus", () => {
  const root = makeWorkspace(["apps/web", "services/auth/api", "services/billing/api", "services/billing/worker"]);
  afterEach(() => void delete process.env.ACTIVE_REPOS);

  it("matches names, paths and folders; ACTIVE_REPOS wins over the file; the current folder narrows it", () => {
    write(root, ".gitnext-focus", "# comment\nweb\nservices/billing\n");
    expect(rels(loadWorkspace(root).scoped)).toEqual(["apps/web", "services/billing/api", "services/billing/worker"]);
    expect(rels(loadWorkspace(root, path.join(root, "services")).scoped)).toEqual(["services/billing/api", "services/billing/worker"]);
    process.env.ACTIVE_REPOS = "api, apps/web";
    expect(rels(loadWorkspace(root).scoped)).toEqual(["apps/web", "services/auth/api", "services/billing/api"]);
  });
});

it("topologicalOrder puts upstream first, breaks ties by path and names the repos in a cycle", () => {
  const repo = (relPath: string, ...dependsOn: string[]) => ({ relPath, dependsOn }) as Repo;
  expect(rels(topologicalOrder([repo("web", "api", "shared"), repo("api", "shared"), repo("shared"), repo("docs")]).order!)).toEqual(["docs", "shared", "api", "web"]);
  expect(topologicalOrder([repo("a", "b"), repo("b", "a"), repo("c")]).error).toMatch(/^Dependency cycle between: a, b\./);
});

it("inferDependencies reads npm, Go and Cargo manifests and ignores dev dependencies", async () => {
  const root = tempDir();
  const files: Record<string, Record<string, string>> = {
    "npm/shared": { "package.json": '{"name":"@acme/shared"}' },
    "npm/lint": { "package.json": '{"name":"@acme/lint"}' },
    "npm/api": {
      "package.json": '{"name":"api-root","workspaces":["clients/*"]}',
      "clients/js/package.json": '{"name":"@acme/client","dependencies":{"@acme/shared":"^1"}}',
    },
    "npm/web": { "package.json": '{"name":"web","dependencies":{"@acme/client":"*"},"devDependencies":{"@acme/lint":"*"}}' },
    "go/types": { "go.mod": "module github.com/acme/types\n" },
    "go/log": { "go.mod": "module github.com/acme/log\n" },
    "go/ledger": { "go.mod": "module github.com/acme/ledger\nrequire github.com/acme/log v1.0.0\nrequire (\n\tgithub.com/acme/types/v2 v2.0.0 // indirect\n)\n" },
    "rust/core": { "Cargo.toml": '[package]\nname = "acme-core"\n' },
    "rust/cli": { "Cargo.toml": '[package]\nname = "cli"\n[dependencies]\ncore = { package = "acme-core", path = "../core" }\n' },
    "rust/bench": { "Cargo.toml": '[package]\nname = "bench"\n[dev-dependencies]\nacme-core = "0.1"\n' },
  };
  for (const [rel, contents] of Object.entries(files)) makeRepo(root, rel, contents);
  const inferred = [...(await inferDependencies(discoverRepos(root)))].filter(([, deps]) => deps.length);
  expect(Object.fromEntries(inferred)).toEqual({
    "npm/api": ["npm/shared"],
    "npm/web": ["npm/api"],
    "go/ledger": ["go/log", "go/types"],
    "rust/cli": ["rust/core"],
  });
});
