// Parse a git command line and route path arguments to the repos that own them.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { isWithin } from "../core/files.js";
import { fail } from "../core/term.js";
import type { Repo, Workspace } from "../core/workspace.js";

export interface GitArgv {
  /** Options before the subcommand, e.g. `-c key=value`, `--no-pager`. */
  globals: string[];
  command?: string;
  args: string[];
  /** `-C`, `--git-dir` or `--work-tree`: git was pointed at one specific repository. */
  targetsRepo: boolean;
}

export const TARGETING_GLOBALS = new Set(["-C", "--git-dir", "--work-tree"]);
export const GLOBALS_WITH_VALUE = new Set(["-c", "--namespace", "--config-env", "--super-prefix"]);

export function parseGitArgv(argv: string[]): GitArgv {
  const globals: string[] = [];
  let targetsRepo = false;
  let i = 0;
  for (; i < argv.length && argv[i]!.startsWith("-"); i++) {
    const arg = argv[i]!;
    targetsRepo ||= TARGETING_GLOBALS.has(arg.split("=")[0]!);
    globals.push(arg);
    if (GLOBALS_WITH_VALUE.has(arg)) globals.push(argv[++i] ?? "");
  }
  return { globals, command: argv[i], args: argv.slice(i + 1), targetsRepo };
}

/** Whether any of `flags` is present, alone or as `--flag=value`. */
export const hasFlag = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a.split("=")[0]!));

/** Removes gitnext-only flags so git never sees them. */
export function takeFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index !== -1) args.splice(index, 1);
  return index !== -1;
}

/** Whether the command line asks for help rather than work. */
export function wantsHelp(args: string[]): boolean {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some((a) => a === "-h" || a === "--help");
}

/** Parses the arguments of `git <command>`. An option that isn't supported across repos is refused, never ignored. */
export function parseStrict<T extends NonNullable<ParseArgsConfig["options"]>>(command: string, args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    const reason = (error as Error).message.split(". ")[0];
    return fail(`\`git ${command}\` across repositories: ${reason}`, "Run it inside one repository to use every git option.");
  }
}

/** Commands whose arguments may be paths. Others (switch, branch, fetch...) never route. */
const PATH_COMMANDS = new Set(["add", "status", "diff", "restore", "reset", "checkout", "commit", "log"]);
/** `checkout docs` is far more likely a branch than a folder, so checkout routes only after `--`. */
const PATHS_ONLY_AFTER_SEPARATOR = new Set(["checkout"]);
/** Commits come first in `log feat/x`, so only what exists on disk is a path; as in git, a deleted file needs `--`. */
const PATHS_MUST_EXIST = new Set(["log"]);
const SHORT_VALUE_FLAGS: Record<string, string> = { commit: "mFCct", restore: "s", log: "nSGL" };
const LONG_VALUE_FLAGS = new Set(["--message", "--file", "--author", "--date", "--reuse-message", "--reedit-message",
  "--fixup", "--squash", "--template", "--trailer", "--cleanup", "--source", "--pathspec-from-file"]);
/** `log` shares names with those flags but not their meaning: its `--source` takes no value. */
const LOG_VALUE_FLAGS = new Set(["--author", "--committer", "--grep", "--grep-reflog", "--since", "--after", "--until", "--before",
  "--max-count", "--skip", "--date", "--glob", "--exclude", "--diff-filter"]);

/** Whether `arg` consumes the next argument as its value (`-m msg`, `-am msg`, `--author x`). */
function takesValue(command: string, arg: string): boolean {
  if (arg.startsWith("--")) return (command === "log" ? LOG_VALUE_FLAGS : LONG_VALUE_FLAGS).has(arg);
  const letters = arg.slice(1);
  const valueAt = [...letters].findIndex((c) => SHORT_VALUE_FLAGS[command]?.includes(c));
  return valueAt !== -1 && valueAt === letters.length - 1;
}

interface PathTarget {
  /** "inside": a path within one repo. "repo": a repo's root. "folder": a group folder holding several repos. */
  kind: "inside" | "repo" | "folder";
  routes: Array<[Repo, string]>;
}

function pathTarget(abs: string, ws: Workspace): PathTarget | undefined {
  const owner = ws.repos.filter((r) => isWithin(r.absPath, abs)).sort((a, b) => b.absPath.length - a.absPath.length)[0];
  if (owner) {
    const inner = path.relative(owner.absPath, abs);
    return { kind: inner ? "inside" : "repo", routes: [[owner, inner || "."]] };
  }
  const under = ws.scoped.filter((r) => isWithin(abs, r.absPath));
  return under.length ? { kind: "folder", routes: under.map((r) => [r, "."]) } : undefined;
}

/** Before `--`, an argument is a path only if it exists or points inside a repo (e.g. a deleted file). */
function positionalTarget(command: string, abs: string, ws: Workspace): PathTarget | undefined {
  if (PATHS_ONLY_AFTER_SEPARATOR.has(command)) return undefined;
  const target = pathTarget(abs, ws);
  return fs.existsSync(abs) || (target?.kind === "inside" && !PATHS_MUST_EXIST.has(command)) ? target : undefined;
}

interface Routing {
  routes: Map<Repo, string[]>;
  /** A folder argument covered several repos, so this is effectively a broadcast. */
  spansFolders: boolean;
  /** Repos a path pointed into that are outside the active focus. */
  outOfScope: Repo[];
}

/**
 * Splits `args` per repo when some arguments are paths:
 * `git add services/api/a.ts web` → api: `add a.ts`, web: `add .`.
 * Returns undefined when no argument is a path inside the workspace.
 */
export function routePaths(command: string, args: string[], cwd: string, ws: Workspace): Routing | undefined {
  if (!PATH_COMMANDS.has(command)) return undefined;
  const separator = args.indexOf("--");
  const targets: Array<PathTarget | undefined> = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const abs = path.resolve(cwd, arg);
    if (separator !== -1 && i > separator) targets.push(pathTarget(abs, ws));
    else if (!arg.startsWith("-")) targets.push(positionalTarget(command, abs, ws));
    else {
      targets.push(undefined);
      if (takesValue(command, arg)) {
        targets.push(undefined);
        i++;
      }
    }
  }

  const repoSet = new Set(targets.flatMap((t) => t?.routes.map(([repo]) => repo) ?? []));
  if (!repoSet.size) return undefined;
  const routes = new Map(
    [...repoSet].map((repo) => [
      repo,
      args.flatMap((arg, i) => targets[i]?.routes.filter(([r]) => r === repo).map(([, inner]) => inner) ?? [arg]),
    ]),
  );
  const outOfScope = [...repoSet].filter((r) => !ws.scoped.includes(r));
  return { routes, spansFolders: targets.some((t) => t?.kind === "folder"), outOfScope };
}
