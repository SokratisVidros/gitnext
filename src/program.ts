// The commander CLI. Loaded lazily so the git proxy's hot path never pays for it.
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { focusCommand } from "./commands/focus.js";
import { addCommand, initCommand } from "./commands/init.js";
import { pruneCommand } from "./commands/prune.js";
import { syncCommand } from "./commands/sync.js";
import { treeCommand } from "./commands/tree.js";
import { updateCommand } from "./commands/update.js";
import { verifyCommand } from "./commands/verify.js";
import { worktreeAdd, worktreeList, worktreeRemove } from "./commands/worktree.js";
import { emit, outputOption, type Format, type Report } from "./core/output.js";
import { setMachineOutput } from "./core/term.js";
import { uninstall } from "./setup/install.js";

// Commander hands actions untyped positional arguments followed by the options object.
type Run = (...args: any[]) => Report | Promise<Report>;

/** Every command takes -o and returns a Report; this is the one place that renders it. */
function reporting(cmd: Command, run: Run): Command {
  return cmd.addOption(outputOption()).action(async (...args: unknown[]) => {
    const { output } = (args.pop() as Command).opts<{ output: Format }>();
    setMachineOutput(output !== "text");
    process.exitCode = emit(await run(...args), output);
  });
}

export function program(): Command {
  const cli = new Command("gitnext").version(pkg.version).description(pkg.description);

  reporting(
    cli
      .command("init")
      .description("Install the git proxy and set up this folder as a workspace")
      .option("--clone", "pick GitHub repos to clone (v0.2)"),
    (options) => initCommand(options),
  );
  reporting(cli.command("add").description("Clone more repos into the workspace (v0.2)"), () => addCommand());
  reporting(cli.command("sync").description("Re-discover repositories and regenerate agent config files"), () => syncCommand());
  reporting(cli.command("tree").alias("status").description("Branch, commit, upstream and changes for every repository"), treeCommand);
  reporting(
    cli
      .command("update")
      .description("Rebase each in-scope repository onto its base branch; skips dirty repos, aborts conflicts")
      .option("--no-fetch", "use the base branch as already fetched"),
    updateCommand,
  );
  reporting(
    cli
      .command("prune")
      .description("Delete local branches merged into each repository's base branch (preview unless --yes)")
      .option("--yes", "delete them")
      .option("--gone", "also branches whose upstream was deleted, even if unmerged")
      .option("--fetch", "run git fetch --prune first"),
    pruneCommand,
  );
  reporting(
    cli
      .command("focus [targets...]")
      .description("Limit git fan-out and agent edits to some repositories or folders")
      .option("--clear", "remove the focus")
      .option("--reset", "alias for --clear"),
    focusCommand,
  );

  const wt = cli.command("worktree").alias("wt").description("Parallel multi-repo workspaces on one branch");
  reporting(
    wt
      .command("add <branch>")
      .description("Create a linked worktree of every in-scope repository on <branch>")
      .option("--dir <path>", "target folder (default: ../<workspace>--<branch>)")
      .option("--from <ref>", "start point for a new branch (default: each repo's base branch)")
      .option("--no-setup", "skip each repo's setup command"),
    (branch, options) => worktreeAdd(branch, options),
  );
  reporting(wt.command("list").description("Worktree workspaces created from this workspace"), worktreeList);
  reporting(
    wt
      .command("remove <branch-or-path>")
      .description("Remove a worktree workspace")
      .option("--force", "remove even with uncommitted changes"),
    (target, options) => worktreeRemove(target, options),
  );

  reporting(cli.command("verify").description("Preview of cross-repo E2E verification"), verifyCommand);
  cli.command("git [args...]").description("Run git across the workspace (what the git proxy calls)");
  reporting(cli.command("uninstall").description("Remove the proxies and ~/.gitnext"), uninstall);
  return cli;
}
