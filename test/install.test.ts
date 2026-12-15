import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { installRuntime, proxyScript, resolveRealBinary, runtimePath, shell } from "../src/setup/install.js";
import { writeText } from "../src/core/files.js";
import { makeWorkspace, tempDir, write } from "./helpers.js";

/** A stand-in runtime that reports how the proxy invoked it. */
function fakeRuntime(): string {
  return write(tempDir(), "gitnext.mjs", "console.log(JSON.stringify({ argv: process.argv.slice(2), root: process.env.GITNEXT_ROOT }));\n");
}

async function runProxy(cwd: string, ...args: string[]) {
  const { real, fallback } = resolveRealBinary("git");
  const script = path.join(tempDir(), "git");
  writeText(script, proxyScript("git", real, fallback, process.execPath, fakeRuntime()), 0o755);
  return (await execa(script, args, { cwd })).stdout.trim();
}

describe("proxy script", () => {
  it("is valid POSIX shell", async () => {
    const { real, fallback } = resolveRealBinary("git");
    const script = write(tempDir(), "git", proxyScript("git", real, fallback));
    await expect(execa(shell(), ["-n", script])).resolves.toMatchObject({ exitCode: 0 });
  });

  it("hands off to real git inside a repo and outside any workspace", async () => {
    const root = makeWorkspace(["svc/api"]);
    fs.mkdirSync(path.join(root, "svc/api/src"));
    expect(await runProxy(path.join(root, "svc/api/src"), "rev-parse", "--show-toplevel")).toBe(path.join(root, "svc/api"));
    expect(await runProxy(tempDir(), "--version")).toMatch(/^git version/);
  });

  it("never starts the runtime for subcommands gitnext doesn't handle", async () => {
    const root = makeWorkspace(["svc/api"]);
    expect(await runProxy(root, "--version")).toMatch(/^git version/);
    expect(await runProxy(root, "-c", "core.pager=cat", "config", "--get", "core.pager")).toBe("cat");
    expect(await runProxy(root, "-C", path.join(root, "svc/api"), "status", "--porcelain")).toBe("");
    expect(JSON.parse(await runProxy(root, "-c", "color.ui=never", "status")).argv).toEqual(["shim", "git", "-c", "color.ui=never", "status"]);
  });

  it("starts the runtime with the workspace root when a marker comes first", async () => {
    const root = makeWorkspace(["svc/api"]);
    expect(JSON.parse(await runProxy(path.join(root, "svc"), "status", "-s"))).toEqual({
      argv: ["shim", "git", "status", "-s"],
      root,
    });
  });
});

describe("installRuntime", () => {
  it("copies the runtime, writes proxies, and adds PATH to rc files once", () => {
    const source = write(tempDir(), "cli.js", "// bundle\n");
    const first = installRuntime(source);
    const second = installRuntime(source);

    expect(fs.readFileSync(runtimePath(), "utf8")).toBe("// bundle\n");
    expect(first.proxies.map((p) => path.basename(p))).toEqual(["gitnext", "git"]);
    expect(fs.statSync(first.proxies[1]!).mode & 0o111).toBeTruthy();
    expect(first.rcFiles.map((f) => path.basename(f))).toEqual([".zshrc", ".bashrc"]);
    expect(second.rcFiles).toEqual([]);
    expect(fs.readFileSync(path.join(os.homedir(), ".zshrc"), "utf8").match(/\.local\/bin/g)).toHaveLength(1);
  });
});
