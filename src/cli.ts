#!/usr/bin/env node
// CLI entry. Proxy calls (`shim`, `git`) skip commander entirely to keep the hot path short.
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { GitnextError, pc } from "./core/term.js";
import { focusCommand } from "./commands/focus.js";
import { addCommand, initCommand } from "./commands/init.js";
import { uninstall } from "./commands/install.js";
import { syncCommand } from "./commands/sync.js";
import { treeCommand } from "./commands/tree.js";
import { verifyCommand } from "./commands/verify.js";
import { worktreeAdd, worktreeList, worktreeRemove } from "./commands/worktree.js";
import { runShim } from "./shim/index.js";

function program(): Command {
  const cli = new Command("gitnext").version(pkg.version).description(pkg.description);

  cli
    .command("init")
    .description("Install the git proxy and set up this folder as a workspace")
    .option("--clone", "pick GitHub repos to clone (v0.2)")
    .option("--no-prompt", "never prompt")
    .action((options) => initCommand(options));
  cli.command("add").description("Clone more repos into the workspace (v0.2)").action(addCommand);
  cli.command("sync").description("Re-discover repositories and regenerate agent config files").action(syncCommand);
  cli.command("tree").alias("status").description("Branch, commit, upstream and changes for every repository").action(treeCommand);
  cli
    .command("focus [targets...]")
    .description("Limit git fan-out and agent edits to some repositories or folders")
    .option("--clear", "remove the focus")
    .option("--reset", "alias for --clear")
    .action(focusCommand);

  const wt = cli.command("worktree").alias("wt").description("Parallel multi-repo workspaces on one branch");
  wt.command("add <branch>")
    .option("--dir <path>", "target folder (default: ../<workspace>--<branch>)")
    .option("--from <ref>", "base ref for a new branch")
    .action(async (branch, options) => void (await worktreeAdd(branch, options)));
  wt.command("list").action(worktreeList);
  wt.command("remove <branch-or-path>").option("--force", "remove even with uncommitted changes").action((t, o) => worktreeRemove(t, o));

  cli.command("verify").description("Preview of cross-repo E2E verification").action(verifyCommand);
  cli.command("git [args...]").description("Run git across the workspace (what the git proxy calls)");
  cli.command("uninstall").description("Remove the proxies and ~/.gitnext").action(uninstall);
  return cli;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "shim") return runShim(rest[0] === "gh" ? "gh" : "git", rest.slice(1));
  if (command === "git") return runShim("git", rest);
  await program().parseAsync(argv, { from: "user" });
  return 0;
}

/** A closed pipe (`gitnext git log | head`) is a normal way to stop reading, as with git itself. */
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(0);
});

/** process.exitCode (not process.exit) so output piped to agents is never cut short. */
main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    if (!(error instanceof GitnextError)) throw error;
    console.error(pc.red(`✗ ${error.message}`));
    if (error.hint) console.error(pc.dim(`  ${error.hint}`));
    process.exitCode = 1;
  },
);
