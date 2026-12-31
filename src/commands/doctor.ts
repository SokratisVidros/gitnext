// `gitnext doctor`: is gitnext installed and wired into PATH, is gh ready, and is this workspace healthy?
// Read-only unless --fix, which only reruns what `gitnext init`, `gitnext sync` and `git worktree prune` already do.
import os from "node:os";
import { execa } from "execa";
import pkg from "../../package.json" with { type: "json" };
import { missingBase, resolveBase } from "../core/base.js";
import { MARKER } from "../core/config.js";
import { findOnPath, git, run } from "../core/exec.js";
import { mapRepos } from "../core/fanout.js";
import { isExecutable, tilde } from "../core/files.js";
import { FOCUS_ENV, inFocus, unmatchedPatterns } from "../core/focus.js";
import { orderData, type Report } from "../core/output.js";
import { worktrees } from "../core/repo-state.js";
import { firstLine, GitnextError, pc, plural, print, relPaths, repoCount } from "../core/term.js";
import { findWorkspaceRoot, loadWorkspace, resolveRef, type Workspace } from "../core/workspace.js";
import { inspectInstall, installRuntime, PATH_LINE, type InstallState, type ProxyState } from "../setup/install.js";
import { syncWorkspace } from "../setup/sync.js";

type Status = "ok" | "warn" | "fail" | "skip";
type Area = "install" | "gh" | "workspace";

/** What --fix runs, in this order, and how it reports it. */
const FIXES = {
  install: { run: async () => void installRuntime(), done: "Reinstalled the gitnext runtime and proxies (as `gitnext init` does)" },
  sync: { run: (root: string) => syncWorkspace(root), done: "Regenerated .gitnext.yaml and the agent files (`gitnext sync`)" },
  worktrees: {
    run: (root: string) => mapRepos(loadWorkspace(root).repos, (repo) => git(repo.absPath, ["worktree", "prune"])),
    done: "Pruned stale worktree records (`git worktree prune`)",
  },
};
type Fix = keyof typeof FIXES;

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
  (id: string, status: Status, message: string, hint?: string, fix?: Fix): DoctorCheck => ({ id, area, status, message, hint: hint ?? null, fix: fix ?? null });

const install = checker("install");
const workspace = checker("workspace");
/** Problems that `gitnext init` fixes. */
const reinstall = (id: string, status: Status, message: string) => install(id, status, message, "Run `gitnext init`.", "install");
const list = (items: string[]) => items.join(", ");

async function runtimeCheck({ runtime, launcher }: InstallState): Promise<DoctorCheck> {
  if (!runtime) return install("runtime", "fail", "gitnext is not installed in ~/.gitnext/bin", "Run `npx gitnext init` in your workspace folder.", "install");
  if (!launcher.ours) return reinstall("runtime", "fail", `No gitnext launcher at ${tilde(launcher.path)}`);

  const started = await execa(launcher.path, ["--version"], { reject: false, all: true, timeout: 10_000 });
  if (started.exitCode !== 0) {
    return reinstall("runtime", "fail", `The installed gitnext does not start: ${firstLine(started.all ?? "") || (started.timedOut ? "timed out" : "no output")}`);
  }
  if (runtime.js && !isExecutable(runtime.js)) {
    return reinstall("runtime", "warn", `The JS runtime gitnext was installed with is gone (${tilde(runtime.js)}); falling back to node or bun on PATH`);
  }
  const version = started.stdout.trim();
  if (version !== pkg.version) {
    const hint = "Run `gitnext init` with the version you want, e.g. `npx gitnext@latest init`. --fix installs the one running now.";
    return install("runtime", "warn", `The installed gitnext is ${version}; this one is ${pkg.version}`, hint, "install");
  }
  return install("runtime", "ok", `gitnext ${version}, ${runtime.compiled ? "compiled binary" : `JS bundle on ${tilde(runtime.js ?? process.execPath)}`}`);
}

function proxyCheck({ name, path, wanted, present, ours, real, fallback, current }: ProxyState): DoctorCheck | undefined {
  const id = `proxy:${name}`;
  if (!wanted) return ours ? reinstall(id, "warn", `${tilde(path)} proxies ${name}, which is no longer installed`) : undefined;
  if (!present) return reinstall(id, "fail", `No ${name} proxy at ${tilde(path)}`);
  if (!ours) return install(id, "fail", `${tilde(path)} is not a gitnext proxy`, "Move it aside, then run `gitnext init`.");
  if (!isExecutable(real) && !isExecutable(fallback)) return reinstall(id, "fail", `The ${name} proxy runs ${real}, which no longer exists`);
  if (!isExecutable(real)) return reinstall(id, "warn", `The ${name} proxy's ${real} is gone; it falls back to ${fallback}`);
  if (!current) return reinstall(id, "warn", `The ${name} proxy was written by another gitnext version`);
  return install(id, "ok", `${tilde(path)} → ${real}`);
}

/** PATH as this process sees it. A shell that ran `git` before the proxy existed may still have the old path cached. */
function pathCheck({ path: { dir, dirOnPath, losing, checked, rcFiles } }: InstallState): DoctorCheck {
  if (!checked.length) return install("path", "skip", "No proxies installed, so PATH was not checked");
  if (!losing.length) return install("path", "ok", `${list(checked.map((n) => `\`${n}\``))} run the proxies in ${tilde(dir)}`);

  const runs = list(losing.map(({ name, runs }) => `\`${name}\` runs ${runs ?? "nothing"}`));
  if (dirOnPath) return install("path", "fail", `${runs}, ahead of ${tilde(dir)} on PATH`, `Put ${tilde(dir)} earlier in PATH.`);
  const hint = rcFiles.length
    ? `${list(rcFiles.map(tilde))} adds it; restart the shell with \`exec $SHELL\`.`
    : `Add \`${PATH_LINE}\` to your shell's startup file, then restart the shell.`;
  return install("path", "fail", `${tilde(dir)} is not on PATH, so ${runs}`, hint);
}

async function installChecks(): Promise<DoctorCheck[]> {
  if (!findOnPath("git")) return [install("git", "fail", "git is not installed or not on PATH")];
  const state = inspectInstall();
  const proxies = state.proxies.map(proxyCheck).filter((check) => !!check);
  return [await runtimeCheck(state), ...proxies, pathCheck(state)];
}

async function ghCheck(): Promise<DoctorCheck> {
  const gh = checker("gh");
  if (!findOnPath("gh")) {
    return gh("gh", "warn", "gh is not installed; pull requests across repositories need it", "Install it from https://cli.github.com, then run `gitnext init`.");
  }
  // `gh auth token` only reads local config; `gh auth status` would also call the API. The token is never printed.
  const { exitCode } = await run("gh", os.homedir(), ["auth", "token"]);
  return exitCode ? gh("gh", "warn", "gh is not logged in", "Run `gh auth login`.") : gh("gh", "ok", "gh is installed and logged in");
}

function configCheck(ws: Workspace): DoctorCheck {
  const known = new Set(ws.repos.map((r) => r.relPath));
  const orphans = Object.entries(ws.config.repos)
    .filter(([rel, entry]) => !known.has(rel) && (entry.depends_on.length || entry.base_branch || entry.setup))
    .map(([rel]) => rel);
  if (orphans.length) {
    const one = orphans.length === 1;
    return workspace("config", "warn", `${MARKER} has settings for ${list(orphans)}, which ${one ? "is" : "are"} not a repository here`, `Rename or remove ${one ? "that entry" : "those entries"} in ${MARKER}.`);
  }
  if (!ws.repos.length) return workspace("config", "warn", "No repositories found", "Clone some here with `gh repo clone owner/repo`.");
  return workspace("config", "ok", `${MARKER} is valid; ${repoCount(ws.repos.length)}`);
}

function dependsOnCheck(ws: Workspace): DoctorCheck {
  const unresolved = Object.entries(ws.config.repos).flatMap(([rel, entry]) =>
    entry.depends_on
      .filter((ref) => !resolveRef(ws.repos, ref))
      .map((ref) => {
        const matches = ws.repos.filter((r) => r.name === ref);
        return `${rel} → ${ref} (${matches.length > 1 ? `ambiguous: ${relPaths(matches)}` : "no such repository"})`;
      }),
  );
  if (unresolved.length) return workspace("depends-on", "fail", `depends_on is ignored for ${list(unresolved)}`, `Use the repository's path in ${MARKER}.`);
  const { mergeOrder, cycle } = orderData(ws.repos);
  if (cycle) return workspace("depends-on", "fail", cycle);
  if (!ws.repos.some((r) => r.dependsOn.length)) return workspace("depends-on", "ok", "No dependencies between repositories");
  return workspace("depends-on", "ok", `Merge order: ${mergeOrder!.join(" → ")}`);
}

function focusCheck({ repos, focus: { patterns, source } }: Workspace): DoctorCheck {
  if (!patterns.length) return workspace("focus", "ok", "No focus: every repository is in scope");
  const unmatched = unmatchedPatterns(repos, patterns);
  if (!unmatched.length) return workspace("focus", "ok", `Focus from ${source}: ${repoCount(inFocus(repos, patterns).length)}`);
  const one = unmatched.length === 1;
  const hint = source === FOCUS_ENV ? `Fix or unset ${FOCUS_ENV}.` : "Run `gitnext focus <repo|folder>...` or `gitnext focus --clear`.";
  return workspace("focus", "warn", `Focus ${one ? "pattern" : "patterns"} ${list(unmatched)} (from ${source}) ${one ? "matches" : "match"} no repository`, hint);
}

/** One parallel pass of git reads per repository for the checks below. */
const probeRepos = (ws: Workspace) =>
  mapRepos(ws.repos, async (repo) => {
    const [base, origin, trees] = await Promise.all([resolveBase(repo), git(repo.absPath, ["remote", "get-url", "origin"]), worktrees(repo)]);
    return { repo, base, origin: origin.exitCode ? undefined : origin.stdout.trim(), prunable: trees.some((w) => w.prunable) };
  });

type Probe = Awaited<ReturnType<typeof probeRepos>>[number];
const reposOf = (probes: Probe[]) => relPaths(probes.map((p) => p.repo));

function baseCheck(probes: Probe[]): DoctorCheck {
  const missing = probes.filter((p) => !p.base);
  if (!missing.length) return workspace("base-branch", "ok", "Every repository has a base branch");
  const hint = missing.map((p) => `${p.repo.relPath}: ${missingBase(p.repo)}`).join("; ");
  return workspace("base-branch", "warn", `No base branch for ${reposOf(missing)}; git rebase origin/HEAD, prune and gh pr skip ${missing.length === 1 ? "it" : "them"}`, hint);
}

function remoteCheck(probes: Probe[], ghInstalled: boolean): DoctorCheck {
  const noOrigin = probes.filter((p) => !p.origin);
  const notGitHub = ghInstalled ? probes.filter((p) => p.origin && !/github/i.test(p.origin)) : [];
  const problems = [
    ...(noOrigin.length ? [`no origin remote in ${reposOf(noOrigin)}`] : []),
    ...(notGitHub.length ? [`origin is not on GitHub in ${reposOf(notGitHub)}`] : []),
  ];
  if (!problems.length) return workspace("remotes", "ok", "Every repository has an origin remote");
  return workspace("remotes", "warn", problems.join("; "), "`gh pr` across repositories needs a GitHub origin: `git -C <repo> remote add origin <url>`.");
}

async function agentFilesCheck(root: string): Promise<DoctorCheck> {
  const { changed } = await syncWorkspace(root, { write: false });
  if (!changed.length) return workspace("agent-files", "ok", "Agent files and inferred dependencies are up to date");
  return workspace("agent-files", "warn", `Out of date: ${list(changed)}`, "Run `gitnext sync`.", "sync");
}

function worktreeCheck(probes: Probe[]): DoctorCheck {
  const stale = probes.filter((p) => p.prunable);
  if (!stale.length) return workspace("worktrees", "ok", "No stale worktree records");
  return workspace("worktrees", "warn", `Worktree records point at deleted folders in ${reposOf(stale)}`, "Run `git worktree prune` at the workspace root.", "worktrees");
}

async function workspaceChecks(root: string | undefined, ghInstalled: boolean): Promise<DoctorCheck[]> {
  if (!root) return [workspace("workspace", "skip", "Not inside a gitnext workspace; workspace checks skipped")];
  let ws: Workspace;
  try {
    ws = loadWorkspace(root);
  } catch (error) {
    if (!(error instanceof GitnextError)) throw error;
    return [workspace("config", "fail", error.message, `Fix ${MARKER}; the other workspace checks need it.`)];
  }
  const [probes, agentFiles] = await Promise.all([probeRepos(ws), agentFilesCheck(root)]);
  return [configCheck(ws), dependsOnCheck(ws), focusCheck(ws), baseCheck(probes), remoteCheck(probes, ghInstalled), agentFiles, worktreeCheck(probes)];
}

async function runChecks(root: string | undefined): Promise<DoctorCheck[]> {
  const groups = await Promise.all([installChecks(), ghCheck(), workspaceChecks(root, !!findOnPath("gh"))]);
  return groups.flat();
}

const SYMBOL: Record<Status, string> = { ok: pc.green("✓"), warn: pc.yellow("!"), fail: pc.red("✗"), skip: pc.dim("-") };

function doctorText({ workspace: root, checks, fixed }: DoctorData): void {
  const heading: Record<Area, string> = { install: "Install", gh: "GitHub CLI", workspace: root ? `Workspace ${tilde(root)}` : "Workspace" };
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
    for (const fix of (Object.keys(FIXES) as Fix[]).filter((f) => needed.has(f))) {
      await FIXES[fix].run(root!);
      fixed.push(FIXES[fix].done);
    }
    if (fixed.length) checks = await runChecks(root);
  }
  const data: DoctorData = { ok: !checks.some((c) => c.status === "fail"), workspace: root ?? null, checks, fixed };
  return { data, text: () => doctorText(data), exitCode: data.ok ? 0 : 1 };
}
