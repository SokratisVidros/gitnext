// Persist the runtime outside the npx/bunx cache and install the PATH proxies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import { execaSync } from "execa";
import { parse, quote } from "shell-quote";
import which from "which";
import { MARKER } from "../core/config.js";
import { findOnPath, isProxyDir, pathDirs, proxyDir, realBinaryEnv, ROOT_ENV, type Binary } from "../core/exec.js";
import { readText, samePath, tilde, writeText } from "../core/files.js";
import type { Report } from "../core/output.js";
import { fail, pc } from "../core/term.js";
import { GLOBALS_WITH_VALUE, TARGETING_GLOBALS } from "../shim/argv.js";
import { GH_TOPICS } from "../shim/gh.js";
import { HANDLERS } from "../shim/handlers.js";

interface ProxySpec {
  /** First words the proxy hands to gitnext at a workspace root; anything else runs the real binary. */
  handled: string[];
  /** Options that point the binary at one specific repository, so it is never fanned out. */
  targeting: Set<string>;
  /** Options before the first word that take a separate value. */
  withValue: Set<string>;
}

/** Binaries gitnext stands in front of. git is required; gh is proxied only when it is installed. */
const PROXIED: Record<Binary, ProxySpec> = {
  git: { handled: Object.keys(HANDLERS), targeting: TARGETING_GLOBALS, withValue: GLOBALS_WITH_VALUE },
  gh: { handled: GH_TOPICS, targeting: new Set(), withValue: new Set() },
};
const BINARIES = Object.keys(PROXIED) as Binary[];

const PROXY_TAG = "# gitnext proxy";
export const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
const PATH_TAG = "# Added by gitnext";
const RC_FILES = [".zshrc", ".bashrc"];

const gitnextHome = () => path.join(os.homedir(), ".gitnext");
/** True inside a `bun build --compile` binary, whose entry point lives in its embedded /$bunfs/ filesystem. */
const isCompiled = () => !!process.argv[1]?.startsWith("/$bunfs/");
export const runtimePath = (compiled = isCompiled()) => path.join(gitnextHome(), "bin", compiled ? "gitnext" : "gitnext.mjs");
const launcherPath = () => path.join(proxyDir(), "gitnext");
export const proxyPath = (name: Binary) => path.join(proxyDir(), name);
/** git always; gh only when it is installed. */
const wantedBinaries = () => BINARIES.filter((name) => name === "git" || findOnPath(name));
export const shell = () => (fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh");

/** On macOS /usr/bin/git is an xcrun stub that costs ~5ms per call; point at the real one. */
export function resolveRealBinary(name: Binary): { real: string; fallback: string } {
  const fallback = findOnPath(name) ?? fail(`\`${name}\` is not installed or not on PATH.`);
  if (process.platform !== "darwin" || fallback !== `/usr/bin/${name}`) return { real: fallback, fallback };
  const xcrun = execaSync("xcrun", ["-f", name], { reject: false });
  return { real: (xcrun.exitCode === 0 && xcrun.stdout.trim()) || fallback, fallback };
}

/** How the proxies start gitnext: shell lines to run first, then the command to exec. */
interface Launch {
  setup: string[];
  command: string;
}

/**
 * A compiled binary runs itself. A JS bundle runs on the runtime that ran `init` (node via npx, bun via bunx),
 * falling back to whichever is on PATH.
 */
export function launch(compiled = isCompiled(), runtime = runtimePath(compiled), js = process.execPath): Launch {
  if (compiled) return { setup: [], command: quote([runtime]) };
  return { setup: [`JS=${quote([js])}`, `[ -x "$JS" ] || JS=$(command -v node || command -v bun)`], command: `"$JS" ${quote([runtime])}` };
}

const casePattern = (options: Set<string>, withValue = false) =>
  [...options].flatMap((o) => (withValue ? [o, `${o}=*`] : [o])).join("|");

/**
 * The hot path for every git call on the machine. No forks: inside a repo, outside a workspace, or for a
 * subcommand gitnext doesn't handle, it execs the real binary directly and never starts a JS runtime.
 */
export function proxyScript(name: Binary, real: string, fallback: string, { setup, command } = launch()): string {
  const { handled, targeting, withValue } = PROXIED[name];
  const start = [...setup, `${ROOT_ENV}=$d ${realBinaryEnv(name)}=$REAL exec ${command} shim ${name} "$@" ;;`];
  const cases = [
    targeting.size ? `${casePattern(targeting, true)}) break ;;` : "",
    withValue.size ? `${casePattern(withValue)}) skip=1 ;;` : "",
    "-*) ;;",
    `${handled.join("|")})\n          ${start.join("\n          ")}`,
    "*) break ;;",
  ].filter(Boolean);
  return `#!${shell()}
${PROXY_TAG} for ${name}. Regenerate with \`gitnext init\`; bypass with GITNEXT_BYPASS=1.
REAL=${quote([real])}
[ -x "$REAL" ] || REAL=${quote([fallback])}
[ -n "$GITNEXT_BYPASS$GIT_DIR$GIT_WORK_TREE" ] && exec "$REAL" "$@"
d=$PWD
while :; do
  [ -e "$d/.git" ] && exec "$REAL" "$@"
  if [ -f "$d/${MARKER}" ]; then
    skip=
    for a in "$@"; do
      if [ -n "$skip" ]; then skip=; continue; fi
      case $a in
        ${cases.join("\n        ")}
      esac
    done
    exec "$REAL" "$@"
  fi
  [ -z "$d" ] && exec "$REAL" "$@"
  d=\${d%/*}
done
`;
}

const launcherScript = ({ setup, command }: Launch) => [`#!/bin/sh`, `${PROXY_TAG} launcher`, ...setup, `exec ${command} "$@"`, ""].join("\n");

/** Copies via a temp file and rename, so a running gitnext binary is never overwritten in place. */
function persist(source: string, target: string): void {
  if (samePath(source, target)) return;
  const temp = `${target}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, temp, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(temp, 0o755);
  fs.renameSync(temp, target);
}

/** What `gitnext init` writes to the proxy folder, by path: the launcher, then one proxy per binary. */
function proxyFiles(how: Launch, binaries: Binary[], real = resolveRealBinary): Map<string, string> {
  const proxies = binaries.map((name): [string, string] => {
    const { real: binary, fallback } = real(name);
    return [proxyPath(name), proxyScript(name, binary, fallback, how)];
  });
  return new Map([[launcherPath(), launcherScript(how)], ...proxies]);
}

/** A value an install script recorded, e.g. `REAL=` or `JS=`, unquoted. */
function recorded(script: string | undefined, assignment: RegExp): string | undefined {
  const value = script && assignment.exec(script)?.[1];
  const word = value ? parse(value)[0] : undefined;
  return typeof word === "string" ? word : undefined;
}
const RECORDED = { js: /^JS=(.+)$/m, real: /^REAL=(.+)$/m, fallback: /\|\| REAL=(.+)$/m };

const rcPaths = () => RC_FILES.map((rc) => path.join(os.homedir(), rc));

function ensurePathInRcFiles(): string[] {
  return rcPaths().filter((file) => {
    const current = readText(file) ?? "";
    if (current.includes(PATH_TAG)) return false;
    fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}\n${PATH_TAG}\n${PATH_LINE}\n`);
    return true;
  });
}

const rcFilesWithPath = () => rcPaths().filter((file) => readText(file)?.includes(PATH_TAG));

/** What the shell runs for `name`: the first match on PATH, proxy or not. */
const firstOnPath = (name: Binary) => which.sync(name, { nothrow: true }) ?? undefined;
const winsOnPath = (name: Binary) => {
  const first = firstOnPath(name);
  return !!first && isProxyDir(path.dirname(first));
};

/** True when the current shell already resolves each installed proxy's binary to the proxy. */
const proxiesWinOnPath = (binaries: Binary[]) => binaries.every(winsOnPath);

export interface ProxyState {
  name: Binary;
  path: string;
  /** git always; gh when it is installed. */
  wanted: boolean;
  present: boolean;
  /** Written by gitnext, so safe to replace. */
  ours: boolean;
  real?: string;
  fallback?: string;
  /** Exactly what this version of `gitnext init` would write, given the paths it recorded. */
  current: boolean;
}

export interface InstallState {
  /** Under ~/.gitnext/bin; may differ from the gitnext that is running. `js` is the runtime a bundle was installed with. */
  runtime?: { path: string; compiled: boolean; js?: string };
  launcher: { path: string; ours: boolean };
  proxies: ProxyState[];
  path: {
    dir: string;
    dirOnPath: boolean;
    /** Installed proxies whose binary resolves to something else first, and what. */
    losing: { name: Binary; runs?: string }[];
    checked: Binary[];
    rcFiles: string[];
  };
}

/** Everything `gitnext doctor` needs to judge the install, read without changing anything. */
export function inspectInstall(): InstallState {
  const runtime = [true, false].map((compiled) => ({ path: runtimePath(compiled), compiled })).find((r) => fs.existsSync(r.path));
  const launcher = readText(launcherPath());
  const js = recorded(launcher, RECORDED.js);
  const wanted = wantedBinaries();
  const scripts = new Map(BINARIES.map((name) => [name, readText(proxyPath(name))]));
  const recordedReal = (name: Binary) => {
    const real = recorded(scripts.get(name), RECORDED.real);
    return real ? { real, fallback: recorded(scripts.get(name), RECORDED.fallback) ?? real } : resolveRealBinary(name);
  };
  const expected = runtime && proxyFiles(launch(runtime.compiled, runtime.path, js ?? process.execPath), wanted, recordedReal);

  const proxies = BINARIES.map((name): ProxyState => {
    const script = scripts.get(name);
    const real = recorded(script, RECORDED.real);
    return {
      name,
      path: proxyPath(name),
      wanted: wanted.includes(name),
      present: script !== undefined,
      ours: !!script?.includes(PROXY_TAG),
      real,
      fallback: recorded(script, RECORDED.fallback) ?? real,
      current: script === expected?.get(proxyPath(name)),
    };
  });
  const checked = proxies.filter((p) => p.wanted && p.ours).map((p) => p.name);
  const losing = checked.filter((name) => !winsOnPath(name)).map((name) => ({ name, runs: firstOnPath(name) }));
  return {
    runtime: runtime && { ...runtime, js: runtime.compiled ? undefined : js },
    launcher: { path: launcherPath(), ours: !!launcher?.includes(PROXY_TAG) },
    proxies,
    path: { dir: proxyDir(), dirOnPath: pathDirs().some(isProxyDir), losing, checked, rcFiles: rcFilesWithPath() },
  };
}

interface InstallResult {
  runtime: string;
  proxies: string[];
  rcFiles: string[];
  pathReady: boolean;
  /** A proxy was just created: shells that already ran `git` keep the real path cached until restarted. */
  newProxies: boolean;
}

export type InstallSummary = Pick<InstallResult, "runtime" | "proxies" | "rcFiles"> & { restartShell: boolean };

/** Persists the running gitnext (binary or JS bundle) to ~/.gitnext/bin and points the proxies at it. */
export function installRuntime({
  compiled = isCompiled(),
  source = compiled ? process.execPath : fileURLToPath(import.meta.url),
}: { compiled?: boolean; source?: string } = {}): InstallResult {
  const runtime = runtimePath(compiled);
  persist(source, runtime);
  fs.rmSync(runtimePath(!compiled), { force: true });
  const how = launch(compiled);

  const binaries = wantedBinaries();
  for (const name of BINARIES.filter((b) => !binaries.includes(b))) {
    if (isProxy(proxyPath(name))) fs.rmSync(proxyPath(name));
  }
  const newProxies = binaries.some((name) => !fs.existsSync(proxyPath(name)));
  const files = proxyFiles(how, binaries);
  for (const [file, content] of files) writeText(file, content, 0o755);
  return { runtime, proxies: [...files.keys()], rcFiles: ensurePathInRcFiles(), pathReady: proxiesWinOnPath(binaries), newProxies };
}

export function printInstallSummary({ runtime, proxies, rcFiles, restartShell }: InstallSummary): void {
  p.log.success(`Runtime: ${tilde(runtime)}`);
  p.log.success(`Proxies: ${proxies.map(tilde).join(", ")}`);
  if (rcFiles.length) p.log.info(`Added ${tilde(proxyDir())} to PATH in ${rcFiles.map(tilde).join(", ")}`);
  if (restartShell) p.log.warn(`Run ${pc.cyan("exec $SHELL")} so this shell uses the proxies in ${tilde(proxyDir())}. Restart open coding agent sessions too.`);
}

/** Only files gitnext wrote are ever deleted. */
const isProxy = (file: string) => !!readText(file)?.includes(PROXY_TAG);

export function uninstall(): Report<{ removed: string[]; untouched: string[] }> {
  const removed = [launcherPath(), ...BINARIES.map(proxyPath)].filter(isProxy);
  removed.forEach((file) => fs.rmSync(file));
  fs.rmSync(gitnextHome(), { recursive: true, force: true });
  removed.push(gitnextHome());

  const untouched = rcFilesWithPath();
  return {
    data: { removed, untouched },
    items: removed.map((file) => ({ name: path.basename(file), path: file })),
    text: () => {
      p.log.success(`Removed ${removed.map(tilde).join(", ")}`);
      if (untouched.length) p.log.info(`The PATH line in ${untouched.map(tilde).join(", ")} is left in place; it is harmless without the proxies.`);
    },
  };
}
