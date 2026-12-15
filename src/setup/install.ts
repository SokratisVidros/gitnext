// Persist the runtime outside the npx/bunx cache and install the PATH proxies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import { execaSync } from "execa";
import { quote } from "shell-quote";
import which from "which";
import { MARKER } from "../core/config.js";
import { findOnPath, proxyDir, realBinaryEnv, ROOT_ENV, type Binary } from "../core/exec.js";
import { readText, realpath, writeText } from "../core/files.js";
import { fail, pc } from "../core/term.js";
import { GLOBALS_WITH_VALUE, TARGETING_GLOBALS } from "../shim/argv.js";
import { HANDLERS } from "../shim/handlers.js";

/** Binaries gitnext stands in front of, with the subcommands it handles in a workspace. `gh` joins in v0.2. */
const PROXIED: Partial<Record<Binary, string[]>> = { git: Object.keys(HANDLERS) };

const PROXY_TAG = "# gitnext proxy";
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
const PATH_TAG = "# Added by gitnext";
const RC_FILES = [".zshrc", ".bashrc"];

const gitnextHome = () => path.join(os.homedir(), ".gitnext");
export const runtimePath = () => path.join(gitnextHome(), "bin", "gitnext.mjs");
export const shell = () => (fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh");
const tilde = (p: string) => p.replace(os.homedir(), "~");

/** On macOS /usr/bin/git is an xcrun stub that costs ~5ms per call; point at the real one. */
export function resolveRealBinary(name: Binary): { real: string; fallback: string } {
  const fallback = findOnPath(name) ?? fail(`\`${name}\` is not installed or not on PATH.`);
  if (process.platform !== "darwin" || fallback !== `/usr/bin/${name}`) return { real: fallback, fallback };
  const xcrun = execaSync("xcrun", ["-f", name], { reject: false });
  return { real: (xcrun.exitCode === 0 && xcrun.stdout.trim()) || fallback, fallback };
}

/** The runtime that ran `init` (node via npx, bun via bunx); falls back to whichever is on PATH. */
const jsRuntime = (js: string) => `JS=${quote([js])}
[ -x "$JS" ] || JS=$(command -v node || command -v bun)`;

const casePattern = (options: Set<string>, withValue = false) =>
  [...options].flatMap((o) => (withValue ? [o, `${o}=*`] : [o])).join("|");

/**
 * The hot path for every git call on the machine. No forks: inside a repo, outside a workspace, or for a
 * subcommand gitnext doesn't handle, it execs the real binary directly and never starts a JS runtime.
 */
export function proxyScript(name: Binary, real: string, fallback: string, js = process.execPath, runtime = runtimePath()): string {
  const handled = PROXIED[name] ?? [];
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
        ${casePattern(TARGETING_GLOBALS, true)}) break ;;
        ${casePattern(GLOBALS_WITH_VALUE)}) skip=1 ;;
        -*) ;;
        ${handled.join("|") || "''"})
          ${jsRuntime(js).replace("\n", "\n          ")}
          ${ROOT_ENV}=$d ${realBinaryEnv(name)}=$REAL exec "$JS" ${quote([runtime])} shim ${name} "$@" ;;
        *) break ;;
      esac
    done
    exec "$REAL" "$@"
  fi
  [ -z "$d" ] && exec "$REAL" "$@"
  d=\${d%/*}
done
`;
}

const launcherScript = () => `#!/bin/sh
${PROXY_TAG} launcher
${jsRuntime(process.execPath)}
exec "$JS" ${quote([runtimePath()])} "$@"
`;

function ensurePathInRcFiles(): string[] {
  return RC_FILES.map((rc) => path.join(os.homedir(), rc)).filter((file) => {
    const current = readText(file) ?? "";
    if (current.includes(PATH_TAG)) return false;
    fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}\n${PATH_TAG}\n${PATH_LINE}\n`);
    return true;
  });
}

/** True when the current shell already resolves each proxied binary to the proxy. */
const proxiesWinOnPath = () =>
  Object.keys(PROXIED).every((name) => {
    const first = which.sync(name, { nothrow: true });
    return !!first && realpath(path.dirname(first)) === realpath(proxyDir());
  });

export interface InstallResult {
  runtime: string;
  proxies: string[];
  rcFiles: string[];
  pathReady: boolean;
}

export function installRuntime(source = fileURLToPath(import.meta.url)): InstallResult {
  const runtime = runtimePath();
  if (realpath(source) !== realpath(runtime)) writeText(runtime, fs.readFileSync(source, "utf8"), 0o755);

  const launcher = path.join(proxyDir(), "gitnext");
  writeText(launcher, launcherScript(), 0o755);
  const proxies = (Object.keys(PROXIED) as Binary[]).map((name) => {
    const file = path.join(proxyDir(), name);
    const { real, fallback } = resolveRealBinary(name);
    writeText(file, proxyScript(name, real, fallback), 0o755);
    return file;
  });
  return { runtime, proxies: [launcher, ...proxies], rcFiles: ensurePathInRcFiles(), pathReady: proxiesWinOnPath() };
}

export function printInstallSummary({ runtime, proxies, rcFiles, pathReady }: InstallResult): void {
  p.log.success(`Runtime: ${tilde(runtime)}`);
  p.log.success(`Proxies: ${proxies.map(tilde).join(", ")}`);
  if (rcFiles.length) p.log.info(`Added ${tilde(proxyDir())} to PATH in ${rcFiles.map(tilde).join(", ")}`);
  if (!pathReady) p.log.warn(`Run ${pc.cyan("exec $SHELL")} so ${tilde(proxyDir())} comes first on PATH.`);
}

export function uninstall(): void {
  const removed = ["gitnext", ...Object.keys(PROXIED)]
    .map((name) => path.join(proxyDir(), name))
    .filter((file) => readText(file)?.includes(PROXY_TAG));
  removed.forEach((file) => fs.rmSync(file));
  fs.rmSync(gitnextHome(), { recursive: true, force: true });
  p.log.success(`Removed ${[...removed, gitnextHome()].map(tilde).join(", ")}`);
  p.log.info(`The PATH line in ${RC_FILES.join("/")} is left in place; it is harmless without the proxies.`);
}
