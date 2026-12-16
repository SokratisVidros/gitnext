import * as p from "@clack/prompts";
import type { Report } from "../core/output.js";
import { pc } from "../core/term.js";
import { requireWorkspace } from "../core/workspace.js";
import { syncData, syncText, syncWorkspace, type SyncData } from "../setup/sync.js";

export async function syncCommand(): Promise<Report<SyncData>> {
  const data = syncData(await syncWorkspace(requireWorkspace().root));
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
