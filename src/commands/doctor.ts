// `gitnext doctor`: is gitnext installed and wired into PATH, is gh ready, and is this workspace healthy?
// Read-only unless --fix, which only reruns what `gitnext init`, `gitnext sync` and `git worktree prune` already do.
import os from "node:os";
import { execa } from "execa";
import pkg from "../../package.json" with { type: "json" };
import { resolveBase, missingBase } from "../core/base.js";
import { configPath, MARKER, readConfig, renderInferred, type Config } from "../core/config.js";
import { inferDependencies } from "../core/deps.js";
import { findOnPath, git, proxyDir, run, type Binary } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { isExecutable, readText, tilde } from "../core/files.js";
import { FOCUS_ENV, inFocus, matchesPattern } from "../core/focus.js";
import type { Report } from "../core/output.js";
import { GitnextError, pc, plural, print, repoCount } from "../core/term.js";
import { findWorkspaceRoot, loadWorkspace, resolveRef, topologicalOrder, type Workspace } from "../core/workspace.js";
import { staleHarnessFiles } from "../harness/index.js";
import {
  BINARIES,
  expectedProxyFiles,
  firstOnPath,
  installedRuntime,
  installRuntime,
  isInProxyDir,
  isProxy,
  launcherPath,
  PATH_LINE,
  proxyDirOnPath,
  proxyPath,
  rcFilesWithPath,
  recorded,
  RECORDED,
  wantedBinaries,
} from "../setup/install.js";
import { syncWorkspace } from "../setup/sync.js";

type Status = "ok" | "warn" | "fail" | "skip";
type Area = "install" | "gh" | "workspace";
/** What --fix runs for a check, in this order. */
const FIXES = ["install", "sync", "worktrees"] as const;
type Fix = (typeof FIXES)[number];

export interface DoctorCheck {
  id: string;
  area: Area;
  status: Status;
  message: string;
  /** How to fix it by hand. */
  hint: string | null;
  /** What `gitnext doctor --fix` would run for it. */
  fix: Fix | null;
}

export interface DoctorData {
  /** No check failed; warnings do not count. */
  ok: boolean;
  workspace: string | null;
  checks: DoctorCheck[];
  /** What --fix ran. */
  fixed: string[];
}

const checker =
  (area: Area) =>
  (id: string, status: Status, message: string, hint?: string, fix?: Fix): DoctorCheck => ({
    id,
    area,
    status,
    message,
    hint: hint ?? null,
    fix: fix ?? null,
  });

const INIT = "Run `gitnext init`.";
const list = (items: string[]) => items.join(", ");

async function runtimeCheck(): Promise<DoctorCheck> {
  const c = checker("install");
  const runtime = installedRuntime();
  if (!runtime) return c("runtime", "fail", "gitnext is not installed in ~/.gitnext/bin", "Run `npx gitnext init` in your workspace folder.", "install");
  if (!isProxy(launcherPath())) return c("runtime", "fail", `No gitnext launcher at ${tilde(launcherPath())}`, INIT, "install");

  const started = await execa(launcherPath(), ["--version"], { reject: false, all: true, timeout: 10_000 });
  if (started.exitCode !== 0) {
    const why = started.all?.trim().split("\n")[0] ?? (started.timedOut ? "timed out" : "no output");
    return c("runtime", "fail", `The installed gitnext does not start: ${why}`, INIT, "install");
  }
  const version = started.stdout.trim();
  const js = runtime.compiled ? undefined : recorded(readText(launcherPath()), RECORDED.js);
  if (js && !isExecutable(js)) {
    return c("runtime", "warn", `The JS runtime gitnext was installed with is gone (${tilde(js)}); falling back to node or bun on PATH`, INIT, "install");
  }
  if (version !== pkg.version) {
    return c(
      "runtime",
      "warn",
      `The installed gitnext is ${version}; this one is ${pkg.version}`,
      "Run `gitnext init` with the version you want, e.g. `npx gitnext@latest init`. --fix installs the one running now.",
      "install",
    );
  }
  return c("runtime", "ok", `gitnext ${version}, ${runtime.compiled ? "compiled binary" : `JS bundle on ${tilde(js ?? process.execPath)}`}`);
}

function proxyCheck(name: Binary, wanted: Binary[], expected: Map<string, string>): DoctorCheck | undefined {
  const c = checker("install");
  const id = `proxy:${name}`;
  const file = proxyPath(name);
  const script = readText(file);
  if (!wanted.includes(name)) {
    return isProxy(file) ? c(id, "warn", `${tilde(file)} proxies ${name}, which is no longer installed`, INIT, "install") : undefined;
  }
  if (script === undefined) return c(id, "fail", `No ${name} proxy at ${tilde(file)}`, INIT, "install");
  if (!isProxy(file)) return c(id, "fail", `${tilde(file)} is not a gitnext proxy`, "Move it aside, then run `gitnext init`.");

  const real = recorded(script, RECORDED.real);
  const fallback = recorded(script, RECORDED.fallback);
  if (!isExecutable(real) && !isExecutable(fallback)) return c(id, "fail", `The ${name} proxy runs ${real}, which no longer exists`, INIT, "install");
  if (!isExecutable(real)) return c(id, "warn", `The ${name} proxy's ${real} is gone; it falls back to ${fallback}`, INIT, "install");
  if (script !== expected.get(file)) return c(id, "warn", `The ${name} proxy was written by another gitnext version`, INIT, "install");
  return c(id, "ok", `${tilde(file)} → ${real}`);
}

/** PATH as this process sees it. A shell that ran `git` before the proxy existed may still have the old path cached. */
function pathCheck(wanted: Binary[]): DoctorCheck {
  const c = checker("install");
  const dir = tilde(proxyDir());
  const installed = wanted.filter((name) => isProxy(proxyPath(name)));
  if (!installed.length) return c("path", "skip", "No proxies installed, so PATH was not checked");
  const losing = installed.filter((name) => !isInProxyDir(firstOnPath(name)));
  if (!losing.length) return c("path", "ok", `${list(installed.map((n) => `\`${n}\``))} run the proxies in ${dir}`);

  const runs = list(losing.map((name) => `\`${name}\` runs ${firstOnPath(name) ?? "nothing"}`));
  if (proxyDirOnPath()) return c("path", "fail", `${runs}, ahead of ${dir} on PATH`, `Put ${dir} earlier in PATH.`);
  const rcFiles = rcFilesWithPath();
  const hint = rcFiles.length
    ? `${list(rcFiles.map(tilde))} adds it; restart the shell with \`exec $SHELL\`.`
    : `Add \`${PATH_LINE}\` to your shell's startup file, then restart the shell.`;
  return c("path", "fail", `${dir} is not on PATH, so ${runs}`, hint);
}

async function installChecks(): Promise<DoctorCheck[]> {
  const c = checker("install");
  if (!findOnPath("git")) return [c("git", "fail", "git is not installed or not on PATH")];
  const wanted = wantedBinaries();
  const runtime = installedRuntime();
  const expected = runtime ? expectedProxyFiles(runtime) : new Map<string, string>();
  const proxies = BINARIES.map((name) => proxyCheck(name, wanted, expected)).filter((check) => !!check);
  return [await runtimeCheck(), ...proxies, pathCheck(wanted)];
}

async function ghCheck(): Promise<DoctorCheck> {
  const c = checker("gh");
  if (!findOnPath("gh")) {
    return c("gh", "warn", "gh is not installed; pull requests across repositories need it", "Install it from https://cli.github.com, then run `gitnext init`.");
  }
  // `gh auth token` only reads local config; `gh auth status` would also call the API. The token is never printed.
  const { exitCode } = await run("gh", os.homedir(), ["auth", "token"]);
  return exitCode ? c("gh", "warn", "gh is not logged in", "Run `gh auth login`.") : c("gh", "ok", "gh is installed and logged in");
}

function configCheck(ws: Workspace, config: Config): DoctorCheck {
  const c = checker("workspace");
  const known = new Set(ws.repos.map((r) => r.relPath));
  const orphans = Object.entries(config.repos)
    .filter(([rel, entry]) => !known.has(rel) && (entry.depends_on.length || entry.base_branch || entry.setup))
    .map(([rel]) => rel);
  if (orphans.length) {
    return c("config", "warn", `${MARKER} has settings for ${list(orphans)}, which ${orphans.length === 1 ? "is" : "are"} not a repository here`, `Rename or remove ${orphans.length === 1 ? "that entry" : "those entries"} in ${MARKER}.`);
  }
  if (!ws.repos.length) return c("config", "warn", "No repositories found", "Clone some here with `gh repo clone owner/repo`.");
  return c("config", "ok", `${MARKER} is valid; ${repoCount(ws.repos.length)}`);
}

function dependsOnCheck(ws: Workspace, config: Config): DoctorCheck {
  const c = checker("workspace");
  const unresolved = Object.entries(config.repos).flatMap(([rel, entry]) =>
    entry.depends_on
      .filter((ref) => !resolveRef(ws.repos, ref))
      .map((ref) => {
        const matches = ws.repos.filter((r) => r.name === ref).map((r) => r.relPath);
        return `${rel} → ${ref} (${matches.length > 1 ? `ambiguous: ${list(matches)}` : "no such repository"})`;
      }),
  );
  if (unresolved.length) return c("depends-on", "fail", `depends_on is ignored for ${list(unresolved)}`, `Use the repository's path in ${MARKER}.`);
  const { order, error } = topologicalOrder(ws.repos);
  if (!order) return c("depends-on", "fail", error);
  if (!ws.repos.some((r) => r.dependsOn.length)) return c("depends-on", "ok", "No dependencies between repositories");
  return c("depends-on", "ok", `Merge order: ${order.map((r) => r.relPath).join(" → ")}`);
}

function focusCheck(ws: Workspace): DoctorCheck {
  const c = checker("workspace");
  const { patterns, source } = ws.focus;
  if (!patterns.length) return c("focus", "ok", "No focus: every repository is in scope");
  const unmatched = patterns.filter((p) => !ws.repos.some((r) => matchesPattern(r, p)));
  if (unmatched.length) {
    const hint = source === FOCUS_ENV ? `Fix or unset ${FOCUS_ENV}.` : "Run `gitnext focus <repo|folder>...` or `gitnext focus --clear`.";
    const one = unmatched.length === 1;
    return c("focus", "warn", `Focus ${one ? "pattern" : "patterns"} ${list(unmatched)} (from ${source}) ${one ? "matches" : "match"} no repository`, hint);
  }
  return c("focus", "ok", `Focus from ${source}: ${repoCount(inFocus(ws.repos, patterns).length)}`);
}

/** One parallel pass of git reads per repository for the checks below. */
async function probeRepos(ws: Workspace) {
  return mapRepos(ws.repos, async (repo) => {
    const [base, origin, worktrees] = await Promise.all([
      resolveBase(repo),
      git(repo.absPath, ["remote", "get-url", "origin"]),
      git(repo.absPath, ["worktree", "list", "--porcelain"]),
    ]);
    return {
      repo,
      base,
      origin: origin.exitCode ? undefined : origin.stdout.trim(),
      prunable: worktrees.stdout.split("\n\n").some((block) => /^prunable/m.test(block)),
    };
  });
}

type Probe = Awaited<ReturnType<typeof probeRepos>>[number];
const relPaths = (probes: Probe[]) => list(probes.map((p) => p.repo.relPath));

function baseCheck(probes: Probe[]): DoctorCheck {
  const c = checker("workspace");
  const missing = probes.filter((p) => !p.base);
  if (!missing.length) return c("base-branch", "ok", "Every repository has a base branch");
  const hint = missing.map((p) => `${p.repo.relPath}: ${missingBase(p.repo)}`).join("; ");
  return c("base-branch", "warn", `No base branch for ${relPaths(missing)}; update, prune, worktree add and gh pr skip ${missing.length === 1 ? "it" : "them"}`, hint);
}

function remoteCheck(probes: Probe[], ghInstalled: boolean): DoctorCheck {
  const c = checker("workspace");
  const noOrigin = probes.filter((p) => !p.origin);
  const notGitHub = ghInstalled ? probes.filter((p) => p.origin && !/github/i.test(p.origin)) : [];
  const problems = [
    ...(noOrigin.length ? [`no origin remote in ${relPaths(noOrigin)}`] : []),
    ...(notGitHub.length ? [`origin is not on GitHub in ${relPaths(notGitHub)}`] : []),
  ];
  if (!problems.length) return c("remotes", "ok", "Every repository has an origin remote");
  return c("remotes", "warn", problems.join("; "), "`gh pr` across repositories needs a GitHub origin: `git -C <repo> remote add origin <url>`.");
}

async function agentFilesCheck(ws: Workspace): Promise<DoctorCheck> {
  const c = checker("workspace");
  const configStale = readText(configPath(ws.root)) !== renderInferred(ws.root, await inferDependencies(ws.repos));
  const stale = [...(configStale ? [MARKER] : []), ...staleHarnessFiles(ws)];
  if (!stale.length) return c("agent-files", "ok", "Agent files and inferred dependencies are up to date");
  return c("agent-files", "warn", `Out of date: ${list(stale)}`, "Run `gitnext sync`.", "sync");
}

function worktreeCheck(probes: Probe[]): DoctorCheck {
  const c = checker("workspace");
  const stale = probes.filter((p) => p.prunable);
  if (!stale.length) return c("worktrees", "ok", "No stale worktree records");
  return c("worktrees", "warn", `Worktree records point at deleted folders in ${relPaths(stale)}`, "Run `git worktree prune` in each.", "worktrees");
}

async function workspaceChecks(root: string | undefined, ghInstalled: boolean): Promise<DoctorCheck[]> {
  const c = checker("workspace");
  if (!root) return [c("workspace", "skip", "Not inside a gitnext workspace; workspace checks skipped")];
  let config: Config;
  let ws: Workspace;
  try {
    config = readConfig(root);
    ws = loadWorkspace(root);
  } catch (error) {
    if (!(error instanceof GitnextError)) throw error;
    return [c("config", "fail", error.message, `Fix ${MARKER}; the other workspace checks need it.`)];
  }
  const probes = await probeRepos(ws);
  return [
    configCheck(ws, config),
    dependsOnCheck(ws, config),
    focusCheck(ws),
    baseCheck(probes),
    remoteCheck(probes, ghInstalled),
    await agentFilesCheck(ws),
    worktreeCheck(probes),
  ];
}

async function runChecks(root: string | undefined): Promise<DoctorCheck[]> {
  const ghInstalled = !!findOnPath("gh");
  const groups = await Promise.all([installChecks(), ghCheck(), workspaceChecks(root, ghInstalled)]);
  return groups.flat();
}

async function applyFix(fix: Fix, root: string | undefined): Promise<string> {
  if (fix === "install") {
    installRuntime();
    return "Reinstalled the gitnext runtime and proxies (as `gitnext init` does)";
  }
  if (fix === "sync") {
    await syncWorkspace(root!);
    return "Regenerated .gitnext.yaml and the agent files (`gitnext sync`)";
  }
  await mapRepos(loadWorkspace(root!).repos, (repo) => git(repo.absPath, ["worktree", "prune"]));
  return "Pruned stale worktree records (`git worktree prune`)";
}

const SYMBOL: Record<Status, string> = { ok: pc.green("✓"), warn: pc.yellow("!"), fail: pc.red("✗"), skip: pc.dim("-") };

function doctorText({ workspace, checks, fixed }: DoctorData): void {
  const heading: Record<Area, string> = { install: "Install", gh: "GitHub CLI", workspace: workspace ? `Workspace ${tilde(workspace)}` : "Workspace" };
  for (const area of Object.keys(heading) as Area[]) {
    print(pc.bold(heading[area]));
    for (const check of checks.filter((c) => c.area === area)) {
      print(`  ${SYMBOL[check.status]} ${check.message}`);
      if (check.hint && check.status !== "ok") print(pc.dim(`    ${check.hint}`));
    }
    print();
  }
  fixed.forEach((line) => print(`${pc.green("✓")} Fixed: ${line}`));
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  if (!failed && !warned) return print(pc.green("Everything looks good."));
  const summary = [failed && plural(failed, "problem"), warned && plural(warned, "warning")].filter(Boolean).join(", ");
  print(failed ? pc.red(summary) : pc.yellow(summary));
  const fixable = checks.filter((c) => c.fix && c.status !== "ok").length;
  if (fixable && !fixed.length) print(pc.dim(`Run \`gitnext doctor --fix\` to fix ${fixable === failed + warned ? "them" : `${fixable} of them`}.`));
}

export async function doctorCommand(options: { fix?: boolean }, cwd = process.cwd()): Promise<Report<DoctorData>> {
  const root = findWorkspaceRoot(cwd);
  let checks = await runChecks(root);
  const fixed: string[] = [];
  if (options.fix) {
    const needed = new Set(checks.filter((c) => c.fix && c.status !== "ok").map((c) => c.fix));
    for (const fix of FIXES.filter((f) => needed.has(f))) fixed.push(await applyFix(fix, root));
    if (fixed.length) checks = await runChecks(root);
  }
  const data: DoctorData = { ok: !checks.some((c) => c.status === "fail"), workspace: root ?? null, checks, fixed };
  return { data, text: () => doctorText(data), exitCode: data.ok ? 0 : 1 };
}
