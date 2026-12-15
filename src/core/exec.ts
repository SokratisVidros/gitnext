// The only place that spawns processes. Always targets the real binaries, never the proxies.
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import which from "which";
import { realpath } from "./files.js";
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

/** First `name` on PATH that is not a gitnext proxy. */
export function findOnPath(name: Binary): string | undefined {
  const proxies = realpath(proxyDir());
  const dirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir && realpath(dir) !== proxies);
  return which.sync(name, { path: dirs.join(path.delimiter), nothrow: true }) ?? undefined;
}

const resolved = new Map<Binary, string>();

function realBinary(name: Binary): string {
  const cached = resolved.get(name) ?? process.env[realBinaryEnv(name)] ?? findOnPath(name);
  if (!cached) fail(`Could not find the real \`${name}\` binary on PATH.`);
  resolved.set(name, cached);
  return cached;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  output: string;
}

/** Non-interactive env for fan-out: no editors, no credential prompts that would hang. */
const FAN_OUT_ENV = { GIT_MERGE_AUTOEDIT: "no", GIT_TERMINAL_PROMPT: "0" };

export async function git(cwd: string, args: string[]): Promise<RunResult> {
  const result = await execa(realBinary("git"), args, {
    cwd,
    reject: false,
    all: true,
    stdin: "ignore",
    extendEnv: false,
    env: { ...childEnv(), ...FAN_OUT_ENV },
  });
  return { exitCode: result.exitCode ?? 1, stdout: result.stdout, output: result.all };
}

export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.exitCode !== 0) fail(`git ${args.join(" ")} failed in ${cwd}:\n${result.output}`);
  return result.stdout.trim();
}

/** Runs a user-configured shell command, such as a repo's `setup`. */
export async function shell(cwd: string, command: string): Promise<RunResult> {
  const result = await execa(command, { shell: true, cwd, reject: false, all: true, stdin: "ignore", env: childEnv(), extendEnv: false });
  return { exitCode: result.exitCode ?? 1, stdout: result.stdout, output: result.all };
}

/** Hands the terminal to the real binary unchanged and returns its exit code. */
export function passthrough(name: Binary, args: string[], cwd = process.cwd()): number {
  const result = spawnSync(realBinary(name), args, { cwd, stdio: "inherit", env: childEnv() });
  return result.status ?? 1;
}
