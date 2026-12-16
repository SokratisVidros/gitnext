import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspace } from "../src/core/workspace.js";
import { upsertManagedBlock } from "../src/core/files.js";
import { syncHarnessFiles } from "../src/harness/index.js";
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

  it("replaces only the managed block", () => {
    const first = upsertManagedBlock("before\n", "one", BEGIN);
    expect(upsertManagedBlock(`${first}after\n`, "two", BEGIN)).toBe(first.replace("one", "two") + "after\n");
  });
});
