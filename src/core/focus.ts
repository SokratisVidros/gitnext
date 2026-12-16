// Focus scope: which repos fan-out commands and agents should touch. ACTIVE_REPOS overrides `.gitnext-focus`.
import fs from "node:fs";
import path from "node:path";
import { readText, writeText } from "./files.js";
import type { Repo } from "./workspace.js";

export const FOCUS_FILE = ".gitnext-focus";
export const FOCUS_ENV = "ACTIVE_REPOS";

export interface Focus {
  /** Effective patterns for this process. */
  patterns: string[];
  source?: typeof FOCUS_ENV | typeof FOCUS_FILE;
  /** What `.gitnext-focus` says, which is what agent config files describe. */
  saved: string[];
}

export function readFocus(root: string): Focus {
  const saved = (readText(path.join(root, FOCUS_FILE)) ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
  const fromEnv = process.env[FOCUS_ENV]?.trim();
  if (fromEnv) return { patterns: fromEnv.split(/[\s,]+/).filter(Boolean), source: FOCUS_ENV, saved };
  return { patterns: saved, source: saved.length ? FOCUS_FILE : undefined, saved };
}

/** Empty patterns clear the focus. */
export function writeFocus(root: string, patterns: string[]): void {
  const file = path.join(root, FOCUS_FILE);
  if (!patterns.length) return fs.rmSync(file, { force: true });
  writeText(file, `# Written by \`gitnext focus\`. One repo name, path or folder per line.\n${patterns.join("\n")}\n`);
}

export function matchesPattern(repo: Repo, pattern: string): boolean {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  return repo.name === p || repo.relPath === p || repo.relPath.startsWith(`${p}/`);
}

export const unmatchedPatterns = (repos: Repo[], patterns: string[]) => patterns.filter((p) => !repos.some((r) => matchesPattern(r, p)));

export const inFocus = (repos: Repo[], patterns: string[]) =>
  patterns.length ? repos.filter((r) => patterns.some((p) => matchesPattern(r, p))) : repos;
