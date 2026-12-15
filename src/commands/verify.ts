import * as p from "@clack/prompts";
import type { Report } from "../core/output.js";
import { pc } from "../core/term.js";

const PLANNED = [
  "Resolve depends_on across nested repositories",
  "Build upstream packages first",
  "Boot services and wait on health checks",
  "Run cross-repo E2E suites",
  "Expose a verify_e2e MCP tool for coding agents",
];

export function verifyCommand(): Report<{ implemented: false; planned: string[] }> {
  return {
    data: { implemented: false, planned: PLANNED },
    text: () => {
      p.intro(`${pc.bold("gitnext verify")} ${pc.dim("(preview)")}`);
      p.note(PLANNED.map((step, i) => `${i + 1}. ${step}`).join("\n"), "Coming next");
      p.outro("Nothing was run.");
    },
  };
}
