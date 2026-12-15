import * as p from "@clack/prompts";
import { inFocus, matchesPattern, writeFocus } from "../core/focus.js";
import { fail, pc } from "../core/term.js";
import { requireWorkspace } from "../core/workspace.js";
import { syncWorkspace } from "../setup/sync.js";

const listRepos = (repos: { relPath: string }[]) => repos.map((r) => r.relPath).join("\n");

export async function focusCommand(targets: string[], options: { clear?: boolean; reset?: boolean }): Promise<void> {
  const ws = requireWorkspace();

  if (options.clear || options.reset) {
    writeFocus(ws.root, []);
    await syncWorkspace(ws.root);
    p.log.success("Focus cleared: every repository is in scope.");
    return;
  }

  if (!targets.length) {
    const { patterns, source } = ws.focus;
    if (!patterns.length) return p.log.info("No focus set: every repository is in scope.");
    p.note(listRepos(inFocus(ws.repos, patterns)), `Focus from ${source}: ${patterns.join(", ")}`);
    return;
  }

  const unmatched = targets.filter((t) => !ws.repos.some((r) => matchesPattern(r, t)));
  if (unmatched.length === targets.length) fail(`No repository matches ${targets.join(", ")}.`, "Run `gitnext tree` to list repositories.");
  if (unmatched.length) p.log.warn(`No match for: ${unmatched.join(", ")}`);

  writeFocus(ws.root, targets);
  await syncWorkspace(ws.root);
  p.note(listRepos(inFocus(ws.repos, targets)), pc.bold("In focus"));
}
