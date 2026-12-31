// The product as a user runs it: the real bundle, installed by `init`, reached through the proxies on PATH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa, execaSync } from "execa";
import { expect, it } from "vitest";
import { makeRepo, tempDir, write } from "./helpers.js";

const bin = path.join(os.homedir(), ".local", "bin");
const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
const run = (cwd: string, command: string, ...args: string[]) => execa(command, args, { cwd, env, reject: false });

it("installs, ships a change across repos, explains errors and uninstalls", async () => {
  const bundle = path.join(tempDir(), "cli.js");
  execaSync("bun", ["build", "src/cli.ts", "--target=node", `--outfile=${bundle}`], { cwd: path.join(import.meta.dirname, "..") });
  const root = tempDir();
  makeRepo(root, "libs/core", { "package.json": '{"name":"core"}' });
  makeRepo(root, "web", { "package.json": '{"name":"web","dependencies":{"core":"*"}}' });

  expect(await run(root, "node", bundle, "init")).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("Merge order: libs/core → web") });
  expect(JSON.parse((await run(root, "gitnext", "sync", "-o", "json")).stdout).changed).toEqual([]);
  expect(JSON.parse((await run(root, "gitnext", "doctor", "-o", "json")).stdout)).toMatchObject({ ok: true, workspace: root });

  await run(root, "git", "switch", "-c", "feat/x");
  write(root, "libs/core/a.txt", "a");
  write(root, "web/b.txt", "b");
  await run(root, "git", "add", "-A");
  expect((await run(root, "git", "commit", "-m", "feat: x")).exitCode).toBe(0);

  // From inside a repo, gitnext still sees the whole workspace, while git is plain git.
  const inside = path.join(root, "web");
  const tree = JSON.parse((await run(inside, "gitnext", "tree", "-o", "json")).stdout);
  expect(tree.repos.map((r: any) => [r.name, r.branch, r.head.subject, r.clean])).toEqual([
    ["libs/core", "feat/x", "feat: x", true],
    ["web", "feat/x", "feat: x", true],
  ]);
  write(root, "web/c.txt", "c");
  expect((await run(inside, "git", "status", "--porcelain")).stdout).toBe("?? c.txt");
  expect((await run(inside, "gitnext", "git", "status", "--porcelain")).stdout).toBe("?? c.txt");

  expect(await run(root, "git", "init")).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/✗ .* is a gitnext workspace.*\n {2}git already works here/) });
  const failed = await run(root, "gitnext", "focus", "nope", "-o", "json");
  expect(failed).toMatchObject({ exitCode: 1, stdout: "" });
  expect(JSON.parse(failed.stderr).error.message).toBe("No repository matches nope.");

  expect((await run(root, "gitnext", "uninstall")).exitCode).toBe(0);
  expect(["git", "gh", "gitnext"].filter((name) => fs.existsSync(path.join(bin, name)))).toEqual([]);
});
