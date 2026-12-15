// Persist the runtime outside the npx cache and install the PATH proxies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import { execaSync } from "execa";
import { quote } from "shell-quote";
import { MARKER } from "../core/config.js";
import { findOnPath, proxyDir, realBinaryEnv, type Binary } from "../core/exec.js";
import { readText, realpath, writeText } from "../core/files.js";
import { fail, pc } from "../core/term.js";

/** Binaries gitnext stands in front of. `gh` joins in v0.2. */
export const PROXIED: Binary[] = ["git"];

const PROXY_TAG = "# gitnext proxy";
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';
const PATH_TAG = "# Added by gitnext";
const RC_FILES = [".zshrc", ".bashrc"];

export const runtimePath = () => path.join(os.homedir(), ".gitnext", "bin", "gitnext.mjs");
const shell = () => (fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh");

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

/** The hot path for every git call on the machine: no forks, ~1ms over the real binary. */
export function proxyScript(name: Binary, real: string, fallback: string, js = process.execPath, runtime = runtimePath()): string {
  return `#!${shell()}
${PROXY_TAG} for ${name}. Regenerate with \`gitnext init\`; bypass with GITNEXT_BYPASS=1.
REAL=${quote([real])}
[ -x "$REAL" ] || REAL=${quote([fallback])}
[ -n "$GITNEXT_BYPASS" ] && exec "$REAL" "$@"
d=$PWD
while :; do
  [ -e "$d/.git" ] && exec "$REAL" "$@"
  if [ -f "$d/${MARKER}" ]; then
    ${jsRuntime(js).replace("\n", "\n    ")}
    GITNEXT_ROOT=$d ${realBinaryEnv(name)}=$REAL exec "$JS" ${quote([runtime])} shim ${name} "$@"
  fi
  [ -z "$d" ] && exec "$REAL" "$@"
  d=\${d%/*}
done
`;
}

const launcherScript = (js = process.execPath, runtime = runtimePath()) => `#!/bin/sh
${PROXY_TAG} launcher
${jsRuntime(js)}
exec "$JS" ${quote([runtime])} "$@"
`;

function ensurePathInRcFiles(): string[] {
  return RC_FILES.map((rc) => path.join(os.homedir(), rc)).filter((file) => {
    const current = readText(file) ?? "";
    if (current.includes(PATH_TAG)) return false;
    fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}\n${PATH_TAG}\n${PATH_LINE}\n`);
    return true;
  });
}

/** True when the current shell already resolves `git` to the proxy. */
function proxyWinsOnPath(): boolean {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).map(realpath);
  const ours = dirs.indexOf(realpath(proxyDir()));
  const theirs = dirs.findIndex((dir, i) => i !== ours && fs.existsSync(path.join(dir, "git")));
  return ours !== -1 && (theirs === -1 || ours < theirs);
}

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
  const proxies = PROXIED.map((name) => {
    const file = path.join(proxyDir(), name);
    const { real, fallback } = resolveRealBinary(name);
    writeText(file, proxyScript(name, real, fallback), 0o755);
    return file;
  });
  return { runtime, proxies: [launcher, ...proxies], rcFiles: ensurePathInRcFiles(), pathReady: proxyWinsOnPath() };
}

export function printInstallSummary({ runtime, proxies, rcFiles, pathReady }: InstallResult): void {
  p.log.success(`Runtime: ${runtime}`);
  p.log.success(`Proxies: ${proxies.join(", ")}`);
  if (rcFiles.length) p.log.info(`Added ~/.local/bin to PATH in ${rcFiles.join(", ")}`);
  if (!pathReady) p.log.warn(`Run ${pc.cyan("exec $SHELL")} so ~/.local/bin comes first on PATH.`);
}

export function uninstall(): void {
  const removed = ["gitnext", ...PROXIED]
    .map((name) => path.join(proxyDir(), name))
    .filter((file) => readText(file)?.includes(PROXY_TAG))
    .map((file) => (fs.rmSync(file), file));
  fs.rmSync(path.dirname(path.dirname(runtimePath())), { recursive: true, force: true });
  p.log.success(`Removed ${[...removed, "~/.gitnext"].join(", ")}`);
  p.log.info(`The PATH line in ${RC_FILES.join("/")} is left in place; it is harmless without the proxies.`);
}
