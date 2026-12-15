import path from "node:path";
import * as p from "@clack/prompts";
import { fail, pc } from "../core/term.js";
import { locate } from "../core/workspace.js";
import { installRuntime, printInstallSummary } from "../setup/install.js";
import { syncWorkspace } from "../setup/sync.js";
import { printSyncSummary, syncCommand } from "./sync.js";

const CLONE_NOTICE = "Interactive cloning arrives in v0.2; clone repos here yourself, then run `gitnext sync`.";

export async function initCommand(options: { clone?: boolean } = {}, cwd = process.cwd()): Promise<void> {
  const location = locate(cwd);
  if (location.kind === "repo") {
    fail(
      `${location.root} is a Git repository; gitnext init runs in the folder that contains your repositories.`,
      `cd ${path.dirname(location.root)} && gitnext init`,
    );
  }
  p.intro(pc.bold("gitnext init"));
  if (options.clone) p.log.warn(CLONE_NOTICE);
  printInstallSummary(installRuntime());
  printSyncSummary(await syncWorkspace(cwd));
  p.outro(`Workspace ready. Try ${pc.cyan("gitnext tree")}`);
}

export async function addCommand(): Promise<void> {
  p.log.warn(CLONE_NOTICE);
  await syncCommand();
}
