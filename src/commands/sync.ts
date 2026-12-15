// discover → infer deps → write .gitnext.yaml → regenerate harness files. Reused by init, focus and worktree.
import * as p from "@clack/prompts";
import { MARKER, writeInferred } from "../core/config.js";
import { inferDependencies } from "../core/deps.js";
import { pc, plural } from "../core/term.js";
import { loadWorkspace, requireWorkspace, safeTopologicalOrder, type Repo, type Workspace } from "../core/workspace.js";
import { syncHarnessFiles } from "../harness/index.js";

export interface SyncResult {
  ws: Workspace;
  changed: string[];
  order?: Repo[];
  error?: string;
}

export async function syncWorkspace(root: string): Promise<SyncResult> {
  const before = loadWorkspace(root);
  const configChanged = writeInferred(root, await inferDependencies(before.repos));
  const ws = loadWorkspace(root);
  const changed = [...(configChanged ? [MARKER] : []), ...syncHarnessFiles(ws)];
  return { ws, changed, ...safeTopologicalOrder(ws.repos) };
}

export function printSyncSummary({ ws, changed, order, error }: SyncResult): void {
  if (!ws.repos.length) {
    p.log.warn(`No repositories found under ${ws.root}. Clone some here, then run ${pc.cyan("gitnext sync")}.`);
  } else {
    const lines = ws.repos.map((r) => `${r.relPath}${r.dependsOn.length ? pc.dim(` → ${r.dependsOn.join(", ")}`) : ""}`);
    p.note(lines.join("\n"), plural(ws.repos.length, "repository", "repositories"));
  }
  if (order && ws.repos.length > 1) p.log.info(`Merge order: ${order.map((r) => r.relPath).join(pc.dim(" → "))}`);
  if (error) p.log.warn(error);
  if (ws.focus.length) p.log.info(`Focus: ${ws.focus.join(", ")}`);
  p.log.success(changed.length ? `Updated ${changed.join(", ")}` : "Harness files already up to date");
}

export async function syncCommand(): Promise<void> {
  const ws = requireWorkspace();
  p.intro(pc.bold("gitnext sync"));
  printSyncSummary(await syncWorkspace(ws.root));
  p.outro("Done");
}
