import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { execaSync } from "execa";
import { temporaryDirectory } from "tempy";
import { vi } from "vitest";
import { MARKER } from "../src/core/config.js";
import { writeText } from "../src/core/files.js";

export const tempDir = () => fs.realpathSync(temporaryDirectory());

export const gitIn = (cwd: string, ...args: string[]) => execaSync("git", args, { cwd }).stdout.trim();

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

/** A workspace root with the marker and one committed repo per relPath. */
export function makeWorkspace(rels: string[], files: Record<string, Record<string, string>> = {}): string {
  const root = tempDir();
  fs.writeFileSync(path.join(root, MARKER), "repos: {}\n");
  for (const rel of rels) makeRepo(root, rel, files[rel]);
  return root;
}

/** Captures what gitnext prints through process.stdout (not what child processes inherit). */
export async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    return { result: await fn(), out: stripVTControlCharacters(out) };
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
