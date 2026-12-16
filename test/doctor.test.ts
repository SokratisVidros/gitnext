import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { doctorCommand, type DoctorCheck } from "../src/commands/doctor.js";
import { proxyDir } from "../src/core/exec.js";
import { installRuntime, proxyPath } from "../src/setup/install.js";
import { syncWorkspace } from "../src/setup/sync.js";
import { addOrigin, gitIn, makeRepo, makeWorkspace, tempDir, write } from "./helpers.js";

/** A stand-in JS bundle that answers --version like gitnext does. */
const fakeRuntime = (version = pkg.version) =>
  write(tempDir(), "cli.js", `if (process.argv[2] === "--version") console.log(${JSON.stringify(version)});\n`);

async function doctor(cwd: string, fix = false) {
  const report = await doctorCommand({ fix }, cwd);
  const byId = Object.fromEntries(report.data.checks.map((c) => [c.id, c])) as Record<string, DoctorCheck>;
  return { ...report, byId, status: (id: string) => byId[id]?.status };
}

const originalPath = process.env.PATH;
beforeEach(() => {
  installRuntime({ compiled: false, source: fakeRuntime() });
  process.env.PATH = `${proxyDir()}${path.delimiter}${originalPath}`;
});
afterEach(() => void (process.env.PATH = originalPath));

describe("gitnext doctor", () => {
  it("reports a healthy install and workspace, and exits 0", async () => {
    const root = makeWorkspace(["core", "web"], { web: { "package.json": '{"dependencies":{"core":"*"}}' }, core: { "package.json": '{"name":"core"}' } });
    for (const repo of ["core", "web"]) addOrigin(path.join(root, repo));
    await syncWorkspace(root);

    const { data, exitCode, status, byId } = await doctor(path.join(root, "web"));
    for (const id of ["runtime", "proxy:git", "path", "config", "depends-on", "focus", "base-branch", "agent-files", "worktrees"]) {
      expect([id, status(id)]).toEqual([id, "ok"]);
    }
    expect(byId["depends-on"]!.message).toBe("Merge order: core → web");
    expect(data).toMatchObject({ ok: true, workspace: root, fixed: [] });
    expect(exitCode).toBe(0);
  });

  it("finds workspace problems and --fix repairs the ones sync and worktree prune can", async () => {
    const root = makeWorkspace(["core", "web"]);
    write(root, ".gitnext.yaml", "repos:\n  web:\n    depends_on: [cor]\n  gone:\n    base_branch: main\n");
    write(root, ".gitnext-focus", "web\nnope\n");
    await syncWorkspace(root);
    makeRepo(root, "later");
    const linked = path.join(tempDir(), "linked");
    gitIn(path.join(root, "core"), "worktree", "add", "-q", "-b", "side", linked);
    fs.rmSync(linked, { recursive: true });

    const before = await doctor(root);
    expect(before.byId["depends-on"]).toMatchObject({ status: "fail", message: "depends_on is ignored for web → cor (no such repository)" });
    expect(before.byId.config).toMatchObject({ status: "warn", message: expect.stringContaining("settings for gone") });
    expect(before.byId.focus).toMatchObject({ status: "warn", message: expect.stringContaining("nope") });
    expect(before.byId["agent-files"]).toMatchObject({ status: "warn", fix: "sync", message: expect.stringContaining(".gitnext.yaml") });
    expect(before.byId.worktrees).toMatchObject({ status: "warn", fix: "worktrees", message: expect.stringContaining("core") });
    expect(before.byId.remotes!.status).toBe("warn");
    expect(before.exitCode).toBe(1);

    const after = await doctor(root, true);
    expect(after.data.fixed).toHaveLength(2);
    expect([after.status("agent-files"), after.status("worktrees"), after.status("depends-on")]).toEqual(["ok", "ok", "fail"]);
    expect(gitIn(path.join(root, "core"), "worktree", "list")).not.toContain("linked");
  });

  it("reports a broken config instead of crashing, and skips workspace checks outside one", async () => {
    const root = makeWorkspace(["api"]);
    write(root, ".gitnext.yaml", "repos: [unclosed\n");
    const broken = await doctor(root);
    expect(broken.byId.config).toMatchObject({ status: "fail", message: expect.stringContaining("Cannot parse") });
    expect(broken.data.checks.filter((c) => c.area === "workspace")).toHaveLength(1);

    const outside = await doctor(tempDir());
    expect(outside.byId.workspace!.status).toBe("skip");
    expect(outside.data.workspace).toBeNull();
  });

  it("finds install problems: missing or edited proxies, PATH order, another installed version", async () => {
    const cwd = tempDir();
    fs.appendFileSync(proxyPath("git"), "# edited\n");
    expect((await doctor(cwd)).byId["proxy:git"]).toMatchObject({ status: "warn", message: expect.stringContaining("another gitnext version") });

    fs.rmSync(proxyPath("git"));
    expect((await doctor(cwd)).byId["proxy:git"]).toMatchObject({ status: "fail", fix: "install", hint: "Run `gitnext init`." });

    installRuntime({ compiled: false, source: fakeRuntime("0.0.1") });
    expect((await doctor(cwd)).byId.runtime).toMatchObject({ status: "warn", message: `The installed gitnext is 0.0.1; this one is ${pkg.version}` });

    process.env.PATH = originalPath;
    const { byId, exitCode } = await doctor(cwd);
    expect(byId.path).toMatchObject({ status: "fail", message: expect.stringContaining("is not on PATH"), hint: expect.stringContaining("exec $SHELL") });
    expect(exitCode).toBe(1);
  });
});
