// The only place that spawns processes. Always targets the real binaries, never the proxies.
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import which from "which";
import { samePath } from "./files.js";
import { fail } from "./term.js";

export type Binary = "git" | "gh";

export const proxyDir = () => path.join(os.homedir(), ".local", "bin");

/** Handoff from the proxy script: the workspace root it found, and the real binary it resolved. */
export const ROOT_ENV = "GITNEXT_ROOT";
export const realBinaryEnv = (name: Binary) => `GITNEXT_REAL_${name.toUpperCase()}`;

/** Children re-detect their own workspace, so the proxy's root handoff stops here. */
const childEnv = () => {
  const { [ROOT_ENV]: _root, ...env } = process.env;
  return env;
};

export const isProxyDir = (dir: string) => samePath(dir, proxyDir());
export const pathDirs = () => (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);

/** First `name` on PATH that is not a gitnext proxy. */
export function findOnPath(name: Binary): string | undefined {
  const dirs = pathDirs().filter((dir) => !isProxyDir(dir));
  return which.sync(name, { path: dirs.join(path.delimiter), nothrow: true }) ?? undefined;
}

const resolved = new Map<Binary, string>();

function realBinary(name: Binary): string {
  const cached = resolved.get(name) ?? process.env[realBinaryEnv(name)] ?? findOnPath(name);
  if (!cached) fail(`Could not find the real \`${name}\` binary on PATH.`);
  resolved.set(name, cached);
  return cached;
}

interface RunResult {
  exitCode: number;
  stdout: string;
  output: string;
}

/** Non-interactive env for fan-out: no editors, prompts, pagers or spinners that would hang or garble captured output. */
const FAN_OUT_ENV: Record<Binary, Record<string, string>> = {
  git: { GIT_MERGE_AUTOEDIT: "no", GIT_TERMINAL_PROMPT: "0" },
  gh: { GH_PROMPT_DISABLED: "1", GH_SPINNER_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat" },
};

/** Captured output that a person reads on a terminal keeps the colors and layout each tool would use there. */
const TERMINAL_ENV: Record<Binary, () => Record<string, string>> = {
  git: () => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "color.ui", GIT_CONFIG_VALUE_0: "always" }),
  gh: () => ({ GH_FORCE_TTY: String(process.stdout.columns || 100), CLICOLOR_FORCE: "1" }),
};

/** Captured, never interactive, and with only the environment given. */
const CAPTURED = { reject: false, all: true, stdin: "ignore", extendEnv: false } as const;
const toResult = (r: { exitCode?: number; stdout: string; all: string }): RunResult => ({ exitCode: r.exitCode ?? 1, stdout: r.stdout, output: r.all });

/** `display`: the output is shown to the user rather than parsed. */
export async function run(bin: Binary, cwd: string, args: string[], { display = false } = {}): Promise<RunResult> {
  const env = { ...childEnv(), ...FAN_OUT_ENV[bin], ...(display && process.stdout.isTTY ? TERMINAL_ENV[bin]() : {}) };
  return toResult(await execa(realBinary(bin), args, { ...CAPTURED, cwd, env }));
}

export const git = (cwd: string, args: string[]) => run("git", cwd, args);
export const gh = (cwd: string, args: string[]) => run("gh", cwd, args);

export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.exitCode !== 0) fail(`git ${args.join(" ")} failed in ${cwd}:\n${result.output}`);
  return result.stdout.trim();
}

/** Runs a user-configured shell command, such as a repo's `setup`. */
export async function shell(cwd: string, command: string): Promise<RunResult> {
  return toResult(await execa(command, { ...CAPTURED, shell: true, cwd, env: childEnv() }));
}

/** Hands the terminal to the real binary unchanged and returns its exit code. */
export function passthrough(name: Binary, args: string[], cwd = process.cwd()): number {
  const result = spawnSync(realBinary(name), args, { cwd, stdio: "inherit", env: childEnv() });
  return result.status ?? 1;
}
