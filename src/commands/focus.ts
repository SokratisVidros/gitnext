import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import { fail, pc } from "../core/term.js";
import { FOCUS_FILE, inFocus, matchesPattern, requireWorkspace } from "../core/workspace.js";
import { syncWorkspace } from "./sync.js";

export async function focusCommand(targets: string[], options: { clear?: boolean; reset?: boolean }): Promise<void> {
  const ws = requireWorkspace();
  const file = path.join(ws.root, FOCUS_FILE);

  if (options.clear || options.reset) {
    fs.rmSync(file, { force: true });
    await syncWorkspace(ws.root);
    p.log.success("Focus cleared: every repository is in scope.");
    return;
  }

  if (!targets.length) {
    if (!ws.focus.length) return p.log.info("No focus set: every repository is in scope.");
    const source = process.env.ACTIVE_REPOS?.trim() ? "ACTIVE_REPOS" : FOCUS_FILE;
    p.note(inFocus(ws.repos, ws.focus).map((r) => r.relPath).join("\n"), `Focus from ${source}: ${ws.focus.join(", ")}`);
    return;
  }

  const unmatched = targets.filter((t) => !ws.repos.some((r) => matchesPattern(r, t)));
  if (unmatched.length === targets.length) fail(`No repository matches ${targets.join(", ")}.`, "Run `gitnext tree` to list repositories.");
  if (unmatched.length) p.log.warn(`No match for: ${unmatched.join(", ")}`);

  fs.writeFileSync(file, `# Written by \`gitnext focus\`. One repo name, path or folder per line.\n${targets.join("\n")}\n`);
  const { ws: updated } = await syncWorkspace(ws.root);
  p.note(inFocus(updated.repos, targets).map((r) => r.relPath).join("\n"), pc.bold("In focus"));
}
