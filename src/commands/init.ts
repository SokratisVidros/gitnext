import path from "node:path";
import * as p from "@clack/prompts";
import type { Report } from "../core/output.js";
import { fail, pc } from "../core/term.js";
import { locate } from "../core/workspace.js";
import { installRuntime, printInstallSummary, type InstallSummary } from "../setup/install.js";
import { syncWorkspace } from "../setup/sync.js";
import { syncCommand, syncData, syncText, type SyncData } from "./sync.js";

const CLONE_NOTICE = "Clone with `gh repo clone owner/repo` from the workspace, which adds the repo automatically, or clone with git and run `gitnext sync`.";

export interface InitData extends SyncData {
  /** restartShell: the current shell still resolves `git` to the real binary until it is restarted. */
  install: InstallSummary;
}

export async function initCommand(options: { clone?: boolean } = {}, cwd = process.cwd()): Promise<Report<InitData>> {
  const location = locate(cwd);
  if (location.kind === "repo") {
    fail(
      `${location.root} is a Git repository; gitnext init runs in the folder that contains your repositories.`,
      `cd ${path.dirname(location.root)} && gitnext init`,
    );
  }
  const { pathReady, newProxies, ...install } = installRuntime();
  const sync = syncData(await syncWorkspace(cwd), options.clone ? [CLONE_NOTICE] : []);
  const data = { ...sync, install: { ...install, restartShell: !pathReady || newProxies } };
  return {
    data,
    items: data.repos,
    text: () => {
      p.intro(pc.bold("gitnext init"));
      printInstallSummary(data.install);
      syncText(data);
      p.outro(`Workspace ready. Try ${pc.cyan("gitnext tree")}`);
    },
  };
}

export const addCommand = () => syncCommand([CLONE_NOTICE]);
