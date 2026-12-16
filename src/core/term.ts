// Terminal output: errors, colors, and the per-repo banner.
import pc from "picocolors";

export { pc };

export class GitnextError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function fail(message: string, hint?: string): never {
  throw new GitnextError(message, hint);
}

export function print(text = ""): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

let machineOutput = false;
/** Set by `-o json|jsonl|name|path`: stdout carries only data, and errors are JSON on stderr. */
export const setMachineOutput = (on: boolean) => void (machineOutput = on);
export const isMachineOutput = () => machineOutput;

/** Progress for people, on stderr. Silent for machine output and when stderr is not a terminal. */
export function progress(text: string): void {
  if (!machineOutput && process.stderr.isTTY) process.stderr.write(`${pc.dim(text)}\n`);
}

export const banner = (relPath: string) => pc.bold(pc.cyan(`=== REPO: ${relPath} ===`));

export const lines = (text: string) => text.split("\n").filter(Boolean);
export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
/** `api, web`: repositories named in a message. */
export const relPaths = (repos: { relPath: string }[]) => repos.map((r) => r.relPath).join(", ");

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
export const repoCount = (n: number) => plural(n, "repository", "repositories");
