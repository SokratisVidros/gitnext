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

export const banner = (relPath: string) => pc.bold(pc.cyan(`=== REPO: ${relPath} ===`));

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
export const repoCount = (n: number) => plural(n, "repository", "repositories");
