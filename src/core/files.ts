// Small filesystem helpers shared by config, harness, and installer writers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Reads and parses a file; undefined when it does not exist. */
export function readParsed<T>(file: string, parse: (text: string) => T): T | undefined {
  const text = readText(file);
  return text === undefined ? undefined : parse(text);
}

/** Like readParsed, but malformed JSON also yields undefined. */
export function readJson<T = Record<string, unknown>>(file: string): T | undefined {
  try {
    return readParsed(file, (text) => JSON.parse(text) as T);
  } catch {
    return undefined;
  }
}

/** Writes only when content changed; returns whether the file was written. */
export function writeText(file: string, content: string, mode?: number): boolean {
  if (readText(file) === content) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  if (mode !== undefined) fs.chmodSync(file, mode);
  return true;
}

export const isWithin = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
};

export const tilde = (file: string) => file.replace(os.homedir(), "~");

export function isExecutable(file: string | undefined): boolean {
  if (!file) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export const samePath = (a: string, b: string) => realpath(a) === realpath(b);

/** Removes empty directories bottom-up below (and including) `dir`. */
export function pruneEmptyDirs(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name));
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

const BLOCK_END = "<!-- gitnext:end -->";

/** Replaces the text between `begin` and the gitnext end marker, or appends the block; text outside it is kept. */
export function upsertManagedBlock(current: string | undefined, body: string, begin: string): string {
  const block = `${begin}\n${body.trim()}\n${BLOCK_END}\n`;
  if (!current?.trim()) return block;
  const start = current.indexOf(begin);
  const end = current.indexOf(BLOCK_END, start);
  if (start === -1 || end === -1) return `${current.trimEnd()}\n\n${block}`;
  return current.slice(0, start) + block + current.slice(end + BLOCK_END.length).replace(/^\n/, "");
}
