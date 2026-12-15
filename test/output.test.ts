import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setMachineOutput } from "../src/core/term.js";
import { program, runProgram } from "../src/program.js";
import { makeRepo, makeWorkspace, tempDir, write } from "./helpers.js";

const cwd = process.cwd();
afterEach(() => {
  process.chdir(cwd);
  process.exitCode = undefined;
  setMachineOutput(false);
});

/** Runs `gitnext <args>` in-process from `dir` and returns raw stdout, ANSI codes included. */
async function gitnext(dir: string, ...args: string[]): Promise<string> {
  process.chdir(dir);
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    await program().exitOverride().parseAsync(args, { from: "user" });
    return out;
  } finally {
    spy.mockRestore();
  }
}

/** Parses stdout as one JSON document, failing on anything else: colors, clack boxes, stray lines. */
async function json<T = Record<string, any>>(dir: string, ...args: string[]): Promise<T> {
  const out = await gitnext(dir, ...args, "-o", "json");
  expect(out).not.toMatch(/\x1b\[/);
  return JSON.parse(out) as T;
}

const lines = async (dir: string, ...args: string[]) => (await gitnext(dir, ...args)).trim().split("\n");

describe("-o placement and usage errors", () => {
  it("accepts -o before the command name", async () => {
    const root = makeWorkspace(["api"]);
    process.chdir(root);
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => ((out += String(chunk)), true));
    try {
      expect(await runProgram(["-o", "json", "status"])).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(out).repos[0].name).toBe("api");
  });

  it("turns commander's own errors into GitnextErrors when -o asks for machine output", async () => {
    const root = makeWorkspace(["api"]);
    process.chdir(root);
    await expect(runProgram(["status", "-o", "yaml"])).rejects.toThrow("argument 'yaml' is invalid");
    await expect(runProgram(["wt", "add", "--output=json"])).rejects.toThrow("missing required argument 'branch'");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await runProgram(["wt", "add"])).toBe(1);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("-o json on every command", () => {
  it("status reports raw per-repo state, focus and merge order", async () => {
    const root = makeWorkspace(["libs/core", "apps/web"], {
      "apps/web": { "package.json": JSON.stringify({ name: "web", dependencies: { core: "1" } }) },
      "libs/core": { "package.json": JSON.stringify({ name: "core" }) },
    });
    await gitnext(root, "sync", "-o", "json");
    write(root, "apps/web/new.txt", "x");

    const status = await json(root, "status");
    expect(status.mergeOrder).toEqual(["libs/core", "apps/web"]);
    expect(status.cycle).toBeNull();
    const web = status.repos.find((r: { name: string }) => r.name === "apps/web");
    expect(web).toMatchObject({ path: path.join(root, "apps/web"), dependsOn: ["libs/core"], inFocus: true, upstream: null, untracked: 1, clean: false });
    expect(web.head).toMatchObject({ subject: "init" });
    expect(web.head.oid).toMatch(/^[0-9a-f]{40,64}$/);

    expect(await lines(root, "tree", "-o", "name")).toEqual(["apps/web", "libs/core"]);
    expect(await lines(root, "tree", "-o", "path")).toEqual([path.join(root, "apps/web"), path.join(root, "libs/core")]);
    expect((await lines(root, "tree", "-o", "jsonl")).map((l) => JSON.parse(l).name)).toEqual(["apps/web", "libs/core"]);
  });

  it("focus shows, sets and clears with the same shape", async () => {
    const root = makeWorkspace(["apps/web", "services/api"]);
    expect(await json(root, "focus")).toMatchObject({ patterns: [], source: null, changed: false });
    const set = await json(root, "focus", "services", "nope");
    expect(set).toMatchObject({ patterns: ["services", "nope"], source: ".gitnext-focus", unmatched: ["nope"], changed: true });
    expect(set.repos.map((r: { name: string }) => r.name)).toEqual(["services/api"]);
    expect((await json(root, "focus", "--clear")).repos).toHaveLength(2);
  });

  it("init and sync report install details, repos and changed files", async () => {
    const root = tempDir();
    makeRepo(root, "svc/api");
    const init = await json(root, "init");
    expect(init.install).toMatchObject({ restartShell: true });
    expect(init.repos.map((r: { name: string }) => r.name)).toEqual(["svc/api"]);
    expect(init.changed).toContain("AGENTS.md");
    expect((await json(root, "sync")).changed).toEqual([]);
  });

  it("worktree add prints just the new folder for -o path", async () => {
    const root = makeWorkspace(["api", "web"]);
    const [target] = await lines(root, "wt", "add", "feat/x", "-o", "path");
    expect(fs.existsSync(path.join(target!, "api"))).toBe(true);

    const list = await json(root, "wt", "list");
    expect(list.workspaces).toEqual([{ name: "feat/x", path: target, branches: ["feat/x"], repos: 2 }]);
    expect(await json(root, "wt", "remove", "feat/x")).toEqual({ path: target, removed: ["api", "web"], kept: false });
  });

  it("verify and uninstall have JSON too; list formats need a list", async () => {
    const root = makeWorkspace(["api"]);
    expect(await json(root, "verify")).toMatchObject({ implemented: false });
    await expect(gitnext(root, "verify", "-o", "name")).rejects.toThrow("no list to print as -o name");
    expect((await json(root, "uninstall")).removed).toContain(path.join(os.homedir(), ".gitnext"));
  });
});
