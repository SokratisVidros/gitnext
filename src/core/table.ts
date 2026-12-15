// Borderless aligned tables. Kept apart from term.ts so the git shim never loads cli-table3.
import Table from "cli-table3";
import { pc } from "./term.js";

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
