import * as p from "@clack/prompts";
import { orderData, repoItem, type OrderData, type RepoItem, type Report } from "../core/output.js";
import { pc, repoCount } from "../core/term.js";
import { requireWorkspace } from "../core/workspace.js";
import { syncWorkspace, type SyncResult } from "../setup/sync.js";

export interface SyncData extends OrderData {
  root: string;
  repos: RepoItem[];
  focus: string[];
  /** Files gitnext rewrote. */
  changed: string[];
  warnings: string[];
}

export const syncData = ({ ws, changed }: SyncResult, warnings: string[] = []): SyncData => ({
  root: ws.root,
  repos: ws.repos.map(repoItem),
  ...orderData(ws.repos),
  focus: ws.focus.saved,
  changed,
  warnings,
});

export function syncText({ root, repos, mergeOrder, cycle, focus, changed, warnings }: SyncData): void {
  warnings.forEach((w) => p.log.warn(w));
  if (!repos.length) {
    p.log.warn(`No repositories found under ${root}. Clone some here, then run ${pc.cyan("gitnext sync")}.`);
  } else {
    const lines = repos.map((r) => `${r.name}${r.dependsOn.length ? pc.dim(` → ${r.dependsOn.join(", ")}`) : ""}`);
    p.note(lines.join("\n"), repoCount(repos.length));
  }
  if (mergeOrder && repos.length > 1) p.log.info(`Merge order: ${mergeOrder.join(pc.dim(" → "))}`);
  if (cycle) p.log.warn(cycle);
  if (focus.length) p.log.info(`Focus: ${focus.join(", ")}`);
  p.log.success(changed.length ? `Updated ${changed.join(", ")}` : "Harness files already up to date");
}

export async function syncCommand(warnings: string[] = []): Promise<Report<SyncData>> {
  const data = syncData(await syncWorkspace(requireWorkspace().root), warnings);
  return {
    data,
    items: data.repos,
    text: () => {
      p.intro(pc.bold("gitnext sync"));
      syncText(data);
      p.outro("Done");
    },
  };
}
