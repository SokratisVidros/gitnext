import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { execaSync } from "execa";
import { temporaryDirectory } from "tempy";
import { vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { configPath } from "../src/core/config.js";
import { writeText } from "../src/core/files.js";
import { runShim } from "../src/shim/index.js";

export const tempDir = () => fs.realpathSync(temporaryDirectory());

/** Real git, even when a test puts the proxies on PATH. */
export const gitIn = (cwd: string, ...args: string[]) => execaSync("git", args, { cwd, env: { GITNEXT_BYPASS: "1" } }).stdout.trim();

export function write(root: string, rel: string, content: string): string {
  const file = path.join(root, rel);
  writeText(file, content);
  return file;
}

export function makeRepo(root: string, rel: string, files: Record<string, string> = {}): string {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, "init", "-q");
  for (const [name, content] of Object.entries({ "README.md": `# ${rel}\n`, ...files })) write(dir, name, content);
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "init");
  return dir;
}

export const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
export const branchOf = (...dir: string[]) => gitIn(path.join(...dir), "branch", "--show-current");
export const lastCommit = (...dir: string[]) => gitIn(path.join(...dir), "log", "-1", "--format=%s");

/** `git <args>` as gitnext handles it, in-process. `gitIn` is the real git. */
export const git = (cwd: string, ...args: string[]) => capture(() => runShim("git", args, cwd));

/** A workspace root with the marker and one committed repo per relPath. */
export function makeWorkspace(rels: string[], files: Record<string, Record<string, string>> = {}): string {
  const root = tempDir();
  fs.writeFileSync(configPath(root), "repos: {}\n");
  for (const rel of rels) makeRepo(root, rel, files[rel]);
  return root;
}

/** Writes a file and commits everything in the repo. */
export function commit(repo: string, file: string, content: string, message: string): void {
  write(repo, file, content);
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-qm", message);
}

/** Pushes a commit to origin from a separate clone, so the workspace repo falls behind. */
export function commitUpstream(origin: string, file: string, content: string): void {
  const clone = path.join(tempDir(), "clone");
  execaSync("git", ["clone", "-q", origin, clone]);
  commit(clone, file, content, `upstream ${file}`);
  gitIn(clone, "push", "-q");
}

/** A stand-in gitnext JS bundle: answers --version, otherwise prints how it was started. */
export const fakeRuntime = (version = pkg.version) =>
  write(
    tempDir(),
    "gitnext.mjs",
    `const argv = process.argv.slice(2);
console.log(argv[0] === "--version" ? ${JSON.stringify(version)} : JSON.stringify({ argv, root: process.env.GITNEXT_ROOT }));
`,
  );

/** Captures what gitnext prints through process.stdout (not what child processes inherit); `raw` keeps ANSI codes. */
export async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string; raw: string }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    const result = await fn();
    return { result, out: stripVTControlCharacters(out), raw: out };
  } finally {
    spy.mockRestore();
  }
}

/** Gives a repo an `origin` (a local bare repo) with its branch pushed and origin/HEAD set. Returns the bare repo. */
export function addOrigin(repo: string): string {
  const bare = path.join(tempDir(), "origin.git");
  execaSync("git", ["init", "-q", "--bare", bare]);
  gitIn(repo, "remote", "add", "origin", bare);
  gitIn(repo, "push", "-q", "-u", "origin", "HEAD");
  gitIn(repo, "remote", "set-head", "origin", "--auto");
  return bare;
}
