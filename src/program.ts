// The commander CLI. Loaded lazily so the git proxy's hot path never pays for it.
import { Command, CommanderError, Option } from "commander";
import pkg from "../package.json" with { type: "json" };
import { doctorCommand } from "./commands/doctor.js";
import { focusCommand } from "./commands/focus.js";
import { initCommand } from "./commands/init.js";
import { pruneCommand } from "./commands/prune.js";
import { syncCommand } from "./commands/sync.js";
import { treeCommand } from "./commands/tree.js";
import { updateCommand } from "./commands/update.js";
import { verifyCommand } from "./commands/verify.js";
import { worktreeAdd, worktreeList, worktreeRemove } from "./commands/worktree.js";
import { emit, FORMATS, type Format, type Report } from "./core/output.js";
import { fail, isMachineOutput, setMachineOutput } from "./core/term.js";
import { uninstall } from "./setup/install.js";

const outputOption = () =>
  new Option("-o, --output <format>", "text for people; json, jsonl, name or path for agents and scripts")
    .choices(FORMATS)
    .env("GITNEXT_OUTPUT");

// Commander hands actions untyped positional arguments followed by the options object.
type Run = (...args: any[]) => Report | Promise<Report>;

/** Every command takes -o (before or after its name) and returns a Report; this is the one place that renders it. */
function reporting(cmd: Command, run: Run): Command {
  return cmd.addOption(outputOption()).action(async (...args: unknown[]) => {
    const output: Format = (args.pop() as Command).optsWithGlobals().output ?? "text";
    setMachineOutput(output !== "text");
    process.exitCode = emit(await run(...args), output);
  });
}

/** The -o value as typed, read before commander parses so its own usage errors can be JSON too. */
function requestedFormat(argv: string[]): string {
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg === "-o" || arg === "--output") return argv[i + 1] ?? "text";
    if (arg.startsWith("--output=")) return arg.slice("--output=".length);
    if (arg.startsWith("-o")) return arg.slice(2);
  }
  return process.env.GITNEXT_OUTPUT ?? "text";
}

/** Parses and runs a gitnext command. Usage errors become GitnextErrors, so with -o they are JSON on stderr. */
export async function runProgram(argv: string[]): Promise<number> {
  setMachineOutput(requestedFormat(argv) !== "text");
  try {
    await program().parseAsync(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.exitCode === 0) return 0;
    if (isMachineOutput()) fail(error.message.replace(/^error: /, ""), "Run `gitnext <command> --help`.");
    return error.exitCode;
  }
  return Number(process.exitCode ?? 0);
}

export function program(): Command {
  const cli = new Command("gitnext")
    .version(pkg.version)
    .description(pkg.description)
    .addOption(outputOption())
    .exitOverride()
    .configureOutput({ outputError: (text, write) => (isMachineOutput() ? undefined : write(text)) });

  reporting(cli.command("init").description("Install the git and gh proxies and set up this folder as a workspace"), () => initCommand());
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
      .option("--no-setup", "skip each repo's setup command")
      .option("--no-fetch", "branch from the base as already fetched"),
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

  reporting(
    cli
      .command("doctor")
      .description("Check the install, PATH, gh and this workspace; exits 1 if anything is broken")
      .option("--fix", "rerun init, sync and git worktree prune where they would fix a problem"),
    (options) => doctorCommand(options),
  );
  reporting(cli.command("verify").description("Preview of cross-repo E2E verification"), verifyCommand);
  cli.command("git [args...]").description("Run git across the workspace (what the git proxy calls)");
  cli.command("gh [args...]").description("Run gh across the workspace (what the gh proxy calls)");
  reporting(cli.command("uninstall").description("Remove the proxies and ~/.gitnext"), uninstall);
  return cli;
}
