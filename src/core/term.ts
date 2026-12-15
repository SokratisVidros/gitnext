// Terminal output: errors, colors, tables, and the per-repo banner.
import pc from "picocolors";
import Table from "cli-table3";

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

const NO_BORDERS = Object.fromEntries(
  ["top", "top-mid", "top-left", "top-right", "bottom", "bottom-mid", "bottom-left", "bottom-right",
    "left", "left-mid", "mid", "mid-mid", "right", "right-mid", "middle"].map((key) => [key, ""]),
);

export function table(head: string[], rows: string[][]): string {
  const t = new Table({
    head: head.map((h) => pc.dim(h)),
    chars: NO_BORDERS,
    style: { head: [], border: [], "padding-left": 0, "padding-right": 3 },
  });
  t.push(...rows);
  return t.toString();
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
