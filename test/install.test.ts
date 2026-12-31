import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { installRuntime, launch, proxyPath, proxyScript, runtimePath } from "../src/setup/install.js";
import { fakeRuntime, makeWorkspace, read, tempDir, write } from "./helpers.js";

function executable(content: string): string {
  const file = write(tempDir(), "bin", content);
  fs.chmodSync(file, 0o755);
  return file;
}

/** Runs a script and returns its output, parsed when the fake gitnext runtime answered. */
async function run(script: string, cwd: string, ...args: string[]) {
  const { stdout } = await execa(script, args, { cwd });
  return stdout.startsWith("{") ? JSON.parse(stdout) : stdout;
}

describe("proxies", () => {
  it("start gitnext only for handled git commands at a workspace root or group folder", async () => {
    installRuntime({ compiled: false, source: fakeRuntime() });
    const git = proxyPath("git");
    const root = makeWorkspace(["svc/api"]);
    const repo = path.join(root, "svc/api");

    expect(await run(git, path.join(root, "svc"), "-c", "color.ui=never", "status", "-s")).toEqual({ argv: ["shim", "git", "-c", "color.ui=never", "status", "-s"], root });
    expect(await run(git, repo, "rev-parse", "--show-toplevel")).toBe(repo);
    expect(await run(git, repo, "status", "--porcelain")).toBe("");
    expect(await run(git, root, "-C", repo, "status", "--porcelain")).toBe("");
    expect(await run(git, root, "-c", "core.pager=cat", "config", "--get", "core.pager")).toBe("cat");
    expect(await run(git, tempDir(), "--version")).toMatch(/^git version/);
  });

  it("start gitnext only for gh pr and gh repo at a workspace root", async () => {
    const realGh = executable('#!/bin/sh\necho "real-gh $*"\n');
    const gh = executable(proxyScript("gh", realGh, realGh, launch(false, fakeRuntime())));
    const root = makeWorkspace(["api"]);
    expect(await run(gh, root, "pr", "status")).toEqual({ argv: ["shim", "gh", "pr", "status"], root });
    expect(await run(gh, root, "auth", "status")).toBe("real-gh auth status");
    expect(await run(gh, path.join(root, "api"), "pr", "status")).toBe("real-gh pr status");
  });
});

describe("installRuntime", () => {
  it("adds PATH to rc files once, and swaps a bundle for a compiled binary that needs no JS runtime", async () => {
    installRuntime({ compiled: false, source: fakeRuntime() });
    const binary = executable('#!/bin/sh\necho "compiled $*"\n');
    const { rcFiles, newProxies } = installRuntime({ compiled: true, source: binary });
    expect({ rcFiles, newProxies }).toEqual({ rcFiles: [], newProxies: false });
    for (const rc of [".zshrc", ".bashrc"]) expect(read(os.homedir(), rc).match(/\.local\/bin/g)).toHaveLength(1);
    expect(fs.existsSync(runtimePath(false))).toBe(false);
    expect(await run(proxyPath("git"), makeWorkspace(["api"]), "status")).toBe("compiled shim git status");
  });
});
