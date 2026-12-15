import * as p from "@clack/prompts";
import { pc, repoCount } from "../core/term.js";
import { requireWorkspace } from "../core/workspace.js";
import { syncWorkspace, type SyncResult } from "../setup/sync.js";

export function printSyncSummary({ ws, changed, order, error }: SyncResult): void {
  if (!ws.repos.length) {
    p.log.warn(`No repositories found under ${ws.root}. Clone some here, then run ${pc.cyan("gitnext sync")}.`);
  } else {
    const lines = ws.repos.map((r) => `${r.relPath}${r.dependsOn.length ? pc.dim(` → ${r.dependsOn.join(", ")}`) : ""}`);
    p.note(lines.join("\n"), repoCount(ws.repos.length));
  }
  if (order && ws.repos.length > 1) p.log.info(`Merge order: ${order.map((r) => r.relPath).join(pc.dim(" → "))}`);
  if (error) p.log.warn(error);
  if (ws.focus.saved.length) p.log.info(`Focus: ${ws.focus.saved.join(", ")}`);
  p.log.success(changed.length ? `Updated ${changed.join(", ")}` : "Harness files already up to date");
}

export async function syncCommand(): Promise<void> {
  const ws = requireWorkspace();
  p.intro(pc.bold("gitnext sync"));
  printSyncSummary(await syncWorkspace(ws.root));
  p.outro("Done");
}
