import * as p from "@clack/prompts";
import { inFocus, matchesPattern, readFocus, writeFocus } from "../core/focus.js";
import { repoItem, type RepoItem, type Report } from "../core/output.js";
import { fail, pc } from "../core/term.js";
import { requireWorkspace } from "../core/workspace.js";
import { syncWorkspace } from "../setup/sync.js";

export interface FocusData {
  /** Effective patterns: ACTIVE_REPOS when set, otherwise .gitnext-focus. Empty means every repository. */
  patterns: string[];
  source: string | null;
  /** Repositories in scope. */
  repos: RepoItem[];
  unmatched: string[];
  changed: boolean;
}

function focusText({ patterns, source, repos, unmatched, changed }: FocusData): void {
  if (unmatched.length) p.log.warn(`No match for: ${unmatched.join(", ")}`);
  if (!patterns.length) return p.log.info(`${changed ? "Focus cleared" : "No focus set"}: every repository is in scope.`);
  const title = changed ? pc.bold("In focus") : `Focus from ${source}: ${patterns.join(", ")}`;
  p.note(repos.map((r) => r.name).join("\n"), title);
}

export async function focusCommand(targets: string[], options: { clear?: boolean; reset?: boolean }): Promise<Report<FocusData>> {
  const ws = requireWorkspace();
  const clear = !!(options.clear || options.reset);
  const unmatched = clear ? [] : targets.filter((t) => !ws.repos.some((r) => matchesPattern(r, t)));
  if (targets.length && unmatched.length === targets.length) {
    fail(`No repository matches ${targets.join(", ")}.`, "Run `gitnext tree` to list repositories.");
  }

  const changed = clear || targets.length > 0;
  if (changed) {
    writeFocus(ws.root, clear ? [] : targets);
    await syncWorkspace(ws.root);
  }
  const focus = changed ? readFocus(ws.root) : ws.focus;
  const data = {
    patterns: focus.patterns,
    source: focus.source ?? null,
    repos: inFocus(ws.repos, focus.patterns).map(repoItem),
    unmatched,
    changed,
  };
  return { data, items: data.repos, text: () => focusText(data) };
}
