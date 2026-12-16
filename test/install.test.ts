import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { installRuntime, launch, proxyScript, resolveRealBinary, runtimePath, shell } from "../src/setup/install.js";
import { findOnPath } from "../src/core/exec.js";
import { writeText } from "../src/core/files.js";
import { makeWorkspace, tempDir, write } from "./helpers.js";

/** A stand-in JS bundle that reports how the proxy invoked it. */
function fakeRuntime(): string {
  return write(tempDir(), "gitnext.mjs", "console.log(JSON.stringify({ argv: process.argv.slice(2), root: process.env.GITNEXT_ROOT }));\n");
}

/** A stand-in compiled binary that reports how the proxy invoked it. */
function fakeBinary(): string {
  const script = `#!/bin/sh
out=; for a in "$@"; do out="$out\${out:+,}\\"$a\\""; done
printf '{"argv":[%s],"root":"%s"}\\n' "$out" "$GITNEXT_ROOT"
`;
  const file = write(tempDir(), "gitnext", script);
  fs.chmodSync(file, 0o755);
  return file;
}

async function runProxy(cwd: string, args: string[], how = launch(false, fakeRuntime())) {
  const { real, fallback } = resolveRealBinary("git");
  const script = path.join(tempDir(), "git");
  writeText(script, proxyScript("git", real, fallback, how), 0o755);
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
    expect(await runProxy(path.join(root, "svc/api/src"), ["rev-parse", "--show-toplevel"])).toBe(path.join(root, "svc/api"));
    expect(await runProxy(tempDir(), ["--version"])).toMatch(/^git version/);
  });

  it("never starts the runtime for subcommands gitnext doesn't handle", async () => {
    const root = makeWorkspace(["svc/api"]);
    expect(await runProxy(root, ["--version"])).toMatch(/^git version/);
    expect(await runProxy(root, ["-c", "core.pager=cat", "config", "--get", "core.pager"])).toBe("cat");
    expect(await runProxy(root, ["-C", path.join(root, "svc/api"), "status", "--porcelain"])).toBe("");
    expect(JSON.parse(await runProxy(root, ["-c", "color.ui=never", "status"])).argv).toEqual(["shim", "git", "-c", "color.ui=never", "status"]);
  });

  it("starts the runtime with the workspace root when a marker comes first", async () => {
    const root = makeWorkspace(["svc/api"]);
    const expected = { argv: ["shim", "git", "status", "-s"], root };
    expect(JSON.parse(await runProxy(path.join(root, "svc"), ["status", "-s"]))).toEqual(expected);
    expect(JSON.parse(await runProxy(path.join(root, "svc"), ["status", "-s"], launch(true, fakeBinary())))).toEqual(expected);
  });
});

describe("gh proxy script", () => {
  it("hands `gh pr` and `gh repo` to gitnext at a workspace root and runs real gh everywhere else", async () => {
    const realGh = write(tempDir(), "gh", '#!/bin/sh\necho "real-gh $*"\n');
    fs.chmodSync(realGh, 0o755);
    const script = path.join(tempDir(), "gh");
    writeText(script, proxyScript("gh", realGh, realGh, launch(false, fakeRuntime())), 0o755);
    await expect(execa(shell(), ["-n", script])).resolves.toMatchObject({ exitCode: 0 });

    const root = makeWorkspace(["api"]);
    const proxy = async (cwd: string, ...args: string[]) => (await execa(script, args, { cwd })).stdout.trim();
    expect(JSON.parse(await proxy(root, "pr", "status"))).toEqual({ argv: ["shim", "gh", "pr", "status"], root });
    expect(await proxy(root, "auth", "status")).toBe("real-gh auth status");
    expect(await proxy(root, "--version")).toBe("real-gh --version");
    expect(await proxy(path.join(root, "api"), "pr", "status")).toBe("real-gh pr status");
  });
});

describe("installRuntime", () => {
  it("copies the runtime, writes proxies, and adds PATH to rc files once", () => {
    const source = write(tempDir(), "cli.js", "// bundle\n");
    const first = installRuntime({ compiled: false, source });
    const second = installRuntime({ compiled: false, source });

    expect(fs.readFileSync(runtimePath(false), "utf8")).toBe("// bundle\n");
    expect(first.proxies.map((p) => path.basename(p))).toEqual(["gitnext", "git", ...(findOnPath("gh") ? ["gh"] : [])]);
    expect(fs.statSync(first.proxies[1]!).mode & 0o111).toBeTruthy();
    expect(first.rcFiles.map((f) => path.basename(f))).toEqual([".zshrc", ".bashrc"]);
    expect(second.rcFiles).toEqual([]);
    expect([first.newProxies, second.newProxies]).toEqual([true, false]);
    expect(fs.readFileSync(path.join(os.homedir(), ".zshrc"), "utf8").match(/\.local\/bin/g)).toHaveLength(1);
  });

  it("installs a compiled binary in place of the bundle and runs it without a JS runtime", async () => {
    installRuntime({ compiled: false, source: write(tempDir(), "cli.js", "// bundle\n") });
    const { runtime, proxies } = installRuntime({ compiled: true, source: fakeBinary() });

    expect(runtime).toBe(runtimePath(true));
    expect(fs.existsSync(runtimePath(false))).toBe(false);
    for (const proxy of proxies) expect(fs.readFileSync(proxy, "utf8")).not.toContain("$JS");
    const root = makeWorkspace(["svc/api"]);
    expect(JSON.parse((await execa(proxies[1]!, ["status"], { cwd: root })).stdout)).toMatchObject({ argv: ["shim", "git", "status"], root });
    expect((await execa(proxies[0]!, ["a", "b", "c", "d"])).stdout).toContain('"argv":["a","b","c","d"]');
  });
});
