// Everything gitnext writes into a workspace root: discover → infer deps → .gitnext.yaml → agent files, and its inverse.
import fs from "node:fs";
import path from "node:path";
import { MARKER, writeInferred } from "../core/config.js";
import { inferDependencies } from "../core/deps.js";
import { pruneEmptyDirs } from "../core/files.js";
import { FOCUS_FILE } from "../core/focus.js";
import { loadWorkspace, topologicalOrder, type Ordering, type Workspace } from "../core/workspace.js";
import { HARNESS_TARGETS, syncHarnessFiles } from "../harness/index.js";

export type SyncResult = { ws: Workspace; changed: string[] } & Ordering;

export async function syncWorkspace(root: string): Promise<SyncResult> {
  const configChanged = writeInferred(root, await inferDependencies(loadWorkspace(root).repos));
  const ws = loadWorkspace(root);
  const changed = [...(configChanged ? [MARKER] : []), ...syncHarnessFiles(ws)];
  return { ws, changed, ...topologicalOrder(ws.repos) };
}

/** Deletes what syncWorkspace and `gitnext focus` create, then any folders left empty. */
export function removeWorkspaceFiles(dir: string): void {
  for (const file of [MARKER, FOCUS_FILE, ...HARNESS_TARGETS.map((t) => t.path)]) fs.rmSync(path.join(dir, file), { force: true });
  pruneEmptyDirs(dir);
}
