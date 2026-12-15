// Infer depends_on edges by matching what each repo provides (package/module names) with what others require.
import path from "node:path";
import pMap from "p-map";
import { parse as parseToml } from "smol-toml";
import { glob } from "tinyglobby";
import { parse as parseYaml } from "yaml";
import { readJson, readText } from "./files.js";
import type { Repo } from "./workspace.js";

/** Ids are ecosystem-qualified (`npm:@acme/ui`, `go:github.com/acme/x`, `cargo:core`) so names never collide across languages. */
interface Manifest {
  provides: string[];
  requires: string[];
}

type Reader = (dir: string) => Promise<Manifest | undefined>;

/** Runtime edges only: dev dependencies commonly form cycles and do not affect merge order. */
const NPM_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const CARGO_TABLES = ["dependencies", "build-dependencies"] as const;

async function members(dir: string, patterns: string[], manifest: string): Promise<string[]> {
  const included = patterns.filter((p) => !p.startsWith("!"));
  if (!included.length) return [];
  return glob(included.map((p) => `${p.replace(/\/+$/, "")}/${manifest}`), {
    cwd: dir,
    absolute: true,
    ignore: ["**/node_modules/**", ...patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1))],
  });
}

type PackageJson = { name?: string; workspaces?: string[] | { packages?: string[] } } & Partial<
  Record<(typeof NPM_FIELDS)[number], Record<string, string>>
>;

const readNpm: Reader = async (dir) => {
  const root = readJson<PackageJson>(path.join(dir, "package.json"));
  if (!root) return undefined;
  const workspaces = Array.isArray(root.workspaces) ? root.workspaces : (root.workspaces?.packages ?? []);
  const pnpm = parseYaml(readText(path.join(dir, "pnpm-workspace.yaml")) ?? "") as { packages?: string[] } | null;
  const files = await members(dir, [...workspaces, ...(pnpm?.packages ?? [])], "package.json");
  const pkgs = [root, ...files.map((f) => readJson<PackageJson>(f) ?? {})];
  return {
    provides: pkgs.flatMap((p) => (p.name ? [`npm:${p.name}`] : [])),
    requires: pkgs.flatMap((p) => NPM_FIELDS.flatMap((f) => Object.keys(p[f] ?? {}))).map((n) => `npm:${n}`),
  };
};

export function parseGoMod(text: string): Manifest {
  const lines = text.split("\n").map((l) => l.replace(/\/\/.*/, "").trim());
  const module = lines.find((l) => l.startsWith("module "))?.split(/\s+/)[1];
  const requires: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^require\s*\($/.test(line)) inBlock = true;
    else if (inBlock && line === ")") inBlock = false;
    else if (inBlock && line) requires.push(line.split(/\s+/)[0]!);
    else if (line.startsWith("require ")) requires.push(line.split(/\s+/)[1]!);
  }
  return { provides: module ? [`go:${module}`] : [], requires: requires.map((m) => `go:${m}`) };
}

const readGo: Reader = async (dir) => {
  const text = readText(path.join(dir, "go.mod"));
  return text === undefined ? undefined : parseGoMod(text);
};

type CargoToml = {
  package?: { name?: string };
  workspace?: { members?: string[]; dependencies?: CargoDeps };
} & Partial<Record<(typeof CARGO_TABLES)[number], CargoDeps>>;
type CargoDeps = Record<string, string | { package?: string }>;

const cargoDeps = (deps: CargoDeps = {}) =>
  Object.entries(deps).map(([key, spec]) => (typeof spec === "object" && spec.package) || key);

const readCargo: Reader = async (dir) => {
  const parse = (file: string) => {
    const text = readText(file);
    return text === undefined ? undefined : (parseToml(text) as CargoToml);
  };
  const root = parse(path.join(dir, "Cargo.toml"));
  if (!root) return undefined;
  const files = await members(dir, root.workspace?.members ?? [], "Cargo.toml");
  const crates = [root, ...files.map((f) => parse(f) ?? {})];
  return {
    provides: crates.flatMap((c) => (c.package?.name ? [`cargo:${c.package.name}`] : [])),
    requires: crates
      .flatMap((c) => [...CARGO_TABLES.flatMap((t) => cargoDeps(c[t])), ...cargoDeps(c.workspace?.dependencies)])
      .map((n) => `cargo:${n}`),
  };
};

const READERS: Reader[] = [readNpm, readGo, readCargo];

async function readManifest(dir: string): Promise<Manifest> {
  const found = (await Promise.all(READERS.map((read) => read(dir)))).filter((m) => !!m);
  return { provides: found.flatMap((m) => m.provides), requires: found.flatMap((m) => m.requires) };
}

/** Go imports may name a package inside a module (`example.com/mod/pkg`), so try each parent path. */
function ownerOf(owners: Map<string, string>, id: string): string | undefined {
  for (let candidate = id; ; candidate = candidate.slice(0, candidate.lastIndexOf("/"))) {
    if (owners.has(candidate)) return owners.get(candidate);
    if (!candidate.startsWith("go:") || !candidate.includes("/")) return undefined;
  }
}

export async function inferDependencies(repos: Repo[]): Promise<Map<string, string[]>> {
  const manifests = await pMap(repos, (r) => readManifest(r.absPath), { concurrency: 8 });
  const owners = new Map<string, string>();
  manifests.forEach((m, i) => m.provides.forEach((id) => owners.set(id, repos[i]!.relPath)));

  return new Map(
    repos.map((repo, i) => {
      const edges = manifests[i]!.requires.map((id) => ownerOf(owners, id));
      const unique = new Set(edges.filter((rel): rel is string => !!rel && rel !== repo.relPath));
      return [repo.relPath, [...unique].sort()];
    }),
  );
}
