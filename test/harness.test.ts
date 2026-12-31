import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspace } from "../src/core/workspace.js";
import { upsertManagedBlock } from "../src/core/files.js";
import { syncHarnessFiles } from "../src/harness/index.js";
import { renderRules } from "../src/harness/templates.js";
import { program } from "../src/program.js";
import { GH_COMMANDS } from "../src/shim/gh.js";
import { HANDLERS } from "../src/shim/handlers.js";
import { makeWorkspace, write } from "./helpers.js";

const BEGIN = "<!-- gitnext:begin test -->";

describe("harness files", () => {
  it("keeps the full rules in AGENTS.md and imports them elsewhere", () => {
    const root = makeWorkspace(["services/api"]);
    write(root, "CLAUDE.md", "# My notes\n\nAlways run tests.\n");
    syncHarnessFiles(loadWorkspace(root));

    const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
    expect(read("AGENTS.md")).toContain("`services/api`");
    expect(read("CLAUDE.md")).toMatch(/^# My notes\n\nAlways run tests\.\n\n<!-- gitnext:begin.*-->\n@AGENTS\.md\n<!-- gitnext:end -->\n$/);
    expect(read("GEMINI.md")).toContain("\n@AGENTS.md\n");
    expect(syncHarnessFiles(loadWorkspace(root))).toEqual([]);
  });

  it("tells agents only about commands that exist, and lists as unsupported only ones that don't", () => {
    const rules = renderRules(loadWorkspace(makeWorkspace(["api"])));
    const spans = [...rules.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    const named = (pattern: RegExp) => [...new Set(spans.flatMap((s) => pattern.exec(s)?.[1] ?? []))];

    const git = named(/^git ([a-z-]+)/).filter((c) => !c.startsWith("-"));
    expect(git).toContain("rebase");
    expect(git.filter((c) => !(c in HANDLERS))).toEqual([]);
    const gh = named(/^gh (\w+ \w+)/);
    expect(gh).toContain("pr create");
    expect(gh.filter((c) => !GH_COMMANDS.includes(c))).toEqual([]);
    const own = program().commands.map((c) => c.name());
    expect(named(/^gitnext (\w+)/).filter((c) => !own.includes(c))).toEqual([]);

    const unsupported = [.../Any other command\*\* \((.*?)\)/.exec(rules)![1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    expect(unsupported).toContain("stash");
    expect(unsupported.filter((c) => c in HANDLERS)).toEqual([]);
  });

  it("gives a merge order only when repositories depend on each other", () => {
    const root = makeWorkspace(["api", "web"]);
    expect(renderRules(loadWorkspace(root))).not.toContain("Merge order");
    write(root, ".gitnext.yaml", "repos:\n  api:\n    depends_on: [web]\n");
    expect(renderRules(loadWorkspace(root))).toContain("Merge order (upstream first): `web` → `api`");
  });

  it("deletes the skill earlier versions generated, but not one the user rewrote", () => {
    const root = makeWorkspace(["api"]);
    const skill = ".claude/skills/cross-repo-git/SKILL.md";
    const sync = (write = true) => syncHarnessFiles(loadWorkspace(root), { write });
    sync();
    write(root, skill, "---\nname: cross-repo-git\n---\n\n# Cross-repo Git in a gitnext workspace\n");
    expect(sync(false)).toEqual([skill]);
    expect(fs.existsSync(path.join(root, skill))).toBe(true);
    expect(sync()).toEqual([skill]);
    expect(fs.existsSync(path.join(root, ".claude"))).toBe(false);

    write(root, skill, "my own skill\n");
    expect(sync()).toEqual([]);
    expect(fs.existsSync(path.join(root, skill))).toBe(true);
  });

  it("replaces only the managed block", () => {
    const first = upsertManagedBlock("before\n", "one", BEGIN);
    expect(upsertManagedBlock(`${first}after\n`, "two", BEGIN)).toBe(first.replace("one", "two") + "after\n");
  });
});
