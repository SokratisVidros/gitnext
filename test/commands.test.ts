import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderRules } from "../src/harness/templates.js";
import { setMachineOutput } from "../src/core/term.js";
import { loadWorkspace } from "../src/core/workspace.js";
import { program, runProgram } from "../src/program.js";
import { GH_COMMANDS } from "../src/shim/gh.js";
import { HANDLERS } from "../src/shim/handlers.js";
import { addOrigin, capture, commit, commitUpstream, gitIn, makeRepo, makeWorkspace, read, tempDir, write } from "./helpers.js";

const cwd = process.cwd();
afterEach(() => {
  process.chdir(cwd);
  process.exitCode = undefined;
  setMachineOutput(false);
});

/** `gitnext <args>`, in-process. */
async function gitnext(dir: string, ...args: string[]): Promise<string> {
  process.chdir(dir);
  return (await capture(() => runProgram(args))).raw;
}
const json = async (dir: string, ...args: string[]) => JSON.parse(await gitnext(dir, ...args, "-o", "json"));

describe("gitnext tree", () => {
  it("reports every kind of state, in every format", async () => {
    const root = makeWorkspace(["api", "clash"]);
    const api = path.join(root, "api");
    commitUpstream(addOrigin(api), "theirs.txt", "x");
    gitIn(api, "fetch", "-q");
    commit(api, "mine.txt", "x", "mine");
    write(root, "api/staged.txt", "x");
    gitIn(api, "add", "staged.txt");
    write(root, "api/README.md", "edited");
    write(root, "api/new.txt", "x");
    const clash = path.join(root, "clash");
    gitIn(clash, "switch", "-qc", "side");
    commit(clash, "README.md", "side", "side");
    gitIn(clash, "switch", "-q", "main");
    commit(clash, "README.md", "main", "main");
    expect(() => gitIn(clash, "merge", "side")).toThrow();

    const { repos } = await json(root, "tree");
    expect(repos[0]).toMatchObject({ name: "api", path: api, branch: "main", upstream: "origin/main", ahead: 1, behind: 1, staged: 1, unstaged: 1, untracked: 1, clean: false });
    expect(repos[1]).toMatchObject({ name: "clash", upstream: null, conflicted: 1, operation: "merge" });
    expect(await gitnext(root, "-o", "name", "tree")).toBe("api\nclash\n");
    expect(await gitnext(root, "tree", "-o", "path")).toBe(`${api}\n${clash}\n`);
    expect((await gitnext(root, "tree", "-o", "jsonl")).trim().split("\n").map((l) => JSON.parse(l).name)).toEqual(["api", "clash"]);
    await expect(gitnext(root, "tree", "--nope", "-o", "json")).rejects.toThrow("unknown option '--nope'");
  });
});

describe("gitnext focus", () => {
  it("sets the scope agents are told about, and clears it", async () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    expect(await json(root, "focus", "services", "nope")).toMatchObject({ repos: [{ name: "services/api" }], unmatched: ["nope"], changed: true });
    expect(read(root, "AGENTS.md")).toMatch(/Treat every other one as read-only\.\n\n- `services\/api`\n\n/);
    expect((await json(root, "focus", "--clear")).repos).toHaveLength(2);
    expect(read(root, "AGENTS.md")).toContain("No focus is set");
  });
});

describe("gitnext prune", () => {
  it("previews, then deletes merged and gone branches but never busy or unmerged ones", async () => {
    const root = makeWorkspace(["api"]);
    const api = path.join(root, "api");
    addOrigin(api);
    gitIn(api, "branch", "merged");
    gitIn(api, "worktree", "add", "-q", "-b", "in-worktree", path.join(tempDir(), "wt"));
    for (const branch of ["unmerged", "gone"]) {
      gitIn(api, "switch", "-qc", branch, "main");
      commit(api, `${branch}.txt`, "x", branch);
    }
    gitIn(api, "push", "-q", "-u", "origin", "gone");
    gitIn(api, "push", "-q", "origin", "--delete", "gone");
    gitIn(api, "switch", "-qc", "current", "main");
    const branches = () => gitIn(api, "branch", "--format=%(refname:short)").split("\n").sort();

    expect((await json(root, "prune")).branches).toMatchObject([{ name: "merged", reason: "merged", deleted: false }]);
    expect(branches()).toContain("merged");
    await gitnext(root, "prune", "--gone", "--fetch", "--yes");
    expect(branches()).toEqual(["current", "in-worktree", "main", "unmerged"]);
  });
});

describe("gitnext sync", () => {
  it("keeps what the user wrote and deletes only what gitnext generated", async () => {
    const root = makeWorkspace(["api", "web"], { web: { "package.json": '{"dependencies":{"api":"*"}}' }, api: { "package.json": '{"name":"api"}' } });
    makeRepo(root, "docs");
    write(root, ".gitnext.yaml", "# my notes\nrepos:\n  web:\n    depends_on: [docs]\n");
    write(root, "CLAUDE.md", "# Mine\n");
    const skill = ".claude/skills/cross-repo-git/SKILL.md";
    write(root, skill, "# Cross-repo Git in a gitnext workspace\n");

    expect((await json(root, "sync")).mergeOrder).toEqual(["api", "docs", "web"]);
    expect(read(root, ".gitnext.yaml")).toMatch(/^# my notes\n[^]*depends_on: \[ ?docs ?\][^]*inferred:/);
    expect(read(root, "CLAUDE.md")).toMatch(/^# Mine\n\n<!-- gitnext:begin.*-->\n@AGENTS\.md\n<!-- gitnext:end -->\n$/);
    expect(fs.existsSync(path.join(root, ".claude"))).toBe(false);

    write(root, skill, "my own skill\n");
    write(root, "AGENTS.md", `${read(root, "AGENTS.md").replace("# gitnext workspace", "stale")}after\n`);
    expect((await json(root, "sync")).changed).toEqual(["AGENTS.md"]);
    expect(read(root, "AGENTS.md")).toMatch(/^<!-- gitnext:begin.*\n# gitnext workspace[^]*gitnext:end -->\nafter\n$/);
    expect(read(root, skill)).toBe("my own skill\n");
  });
});

it("AGENTS.md names only commands that work, and calls unsupported only ones that don't", () => {
  const rules = renderRules(loadWorkspace(makeWorkspace(["api"])));
  const named = (pattern: RegExp) => [...rules.matchAll(pattern)].map((m) => m[1]!);
  const unsupported = [.../Any other command\*\* \((.*?)\)/.exec(rules)![1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  const commands = { git: named(/`git ([a-z]+)/g), gh: named(/`gh (\w+ \w+)/g), gitnext: named(/`gitnext (\w+)/g) };
  for (const list of [unsupported, ...Object.values(commands)]) expect(list.length).toBeGreaterThan(1);

  expect(commands.git.filter((c) => !(c in HANDLERS))).toEqual([]);
  expect(commands.gh.filter((c) => !GH_COMMANDS.includes(c))).toEqual([]);
  const own = program().commands.map((c) => c.name());
  expect(commands.gitnext.filter((c) => !own.includes(c))).toEqual([]);
  expect(unsupported.filter((c) => c in HANDLERS)).toEqual([]);
});
