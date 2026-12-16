// Everything gitnext writes into a workspace root: discover → infer deps → .gitnext.yaml → agent files, and its inverse.
import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import { configPath, MARKER, renderInferred, writeInferred } from "../core/config.js";
import { inferDependencies } from "../core/deps.js";
import { pruneEmptyDirs, readText } from "../core/files.js";
import { FOCUS_FILE } from "../core/focus.js";
import { orderData, repoItem, type OrderData, type RepoItem } from "../core/output.js";
import { pc, repoCount } from "../core/term.js";
import { loadWorkspace, type Workspace } from "../core/workspace.js";
import { HARNESS_TARGETS, syncHarnessFiles } from "../harness/index.js";

export interface SyncResult {
  ws: Workspace;
  /** Files gitnext rewrote, or with `write: false` would rewrite. */
  changed: string[];
}

export async function syncWorkspace(root: string, { write = true } = {}): Promise<SyncResult> {
  const inferred = await inferDependencies(loadWorkspace(root).repos);
  const configChanged = write ? writeInferred(root, inferred) : readText(configPath(root)) !== renderInferred(root, inferred);
  const ws = loadWorkspace(root);
  return { ws, changed: [...(configChanged ? [MARKER] : []), ...syncHarnessFiles(ws, { write })] };
}

/** Deletes what syncWorkspace and `gitnext focus` create, then any folders left empty. */
export function removeWorkspaceFiles(dir: string): void {
  for (const file of [MARKER, FOCUS_FILE, ...HARNESS_TARGETS.map((t) => t.path)]) fs.rmSync(path.join(dir, file), { force: true });
  pruneEmptyDirs(dir);
}

export interface SyncData extends OrderData {
  root: string;
  repos: RepoItem[];
  focus: string[];
  changed: string[];
}

export const syncData = ({ ws, changed }: SyncResult): SyncData => ({
  root: ws.root,
  repos: ws.repos.map(repoItem),
  ...orderData(ws.repos),
  focus: ws.focus.saved,
  changed,
});

export function syncText({ root, repos, mergeOrder, cycle, focus, changed }: SyncData): void {
  if (!repos.length) {
    p.log.warn(`No repositories found under ${root}. Clone some here with ${pc.cyan("gh repo clone owner/repo")}, or with git and then ${pc.cyan("gitnext sync")}.`);
  } else {
    const lines = repos.map((r) => `${r.name}${r.dependsOn.length ? pc.dim(` → ${r.dependsOn.join(", ")}`) : ""}`);
    p.note(lines.join("\n"), repoCount(repos.length));
  }
  if (mergeOrder && repos.length > 1) p.log.info(`Merge order: ${mergeOrder.join(pc.dim(" → "))}`);
  if (cycle) p.log.warn(cycle);
  if (focus.length) p.log.info(`Focus: ${focus.join(", ")}`);
  p.log.success(changed.length ? `Updated ${changed.join(", ")}` : "Harness files already up to date");
}
