// Every gitnext command returns a Report: data for scripts and agents (-o json|jsonl|name|path), text for people.
import { Option } from "commander";
import { fail, print } from "./term.js";
import { topologicalOrder, type Repo } from "./workspace.js";

export const FORMATS = ["text", "json", "jsonl", "name", "path"] as const;
export type Format = (typeof FORMATS)[number];

export const outputOption = () =>
  new Option("-o, --output <format>", "text for people; json, jsonl, name or path for agents and scripts")
    .choices(FORMATS)
    .default("text")
    .env("GITNEXT_OUTPUT");

/** One entry of -o jsonl; `name` and `path` are what -o name and -o path print. */
export interface Item {
  name: string;
  path: string;
}

export interface Report<T extends object = object> {
  /** Everything the command knows, as plain JSON: what -o json prints. */
  data: T;
  /** The list -o jsonl, name and path print. Commands without one support only -o json. */
  items?: Item[];
  text: () => void;
  exitCode?: number;
}

export interface RepoItem extends Item {
  dependsOn: string[];
}

export const repoItem = (repo: Repo): RepoItem => ({ name: repo.relPath, path: repo.absPath, dependsOn: repo.dependsOn });

export interface OrderData {
  /** Upstream first; null when depends_on has a cycle. */
  mergeOrder: string[] | null;
  cycle: string | null;
}

export function orderData(repos: Repo[]): OrderData {
  const { order, error } = topologicalOrder(repos);
  return { mergeOrder: order?.map((r) => r.relPath) ?? null, cycle: error ?? null };
}

/** Compact JSON for pipes and agents, indented for a terminal. Returns the exit code. */
export function emit({ data, items, text, exitCode = 0 }: Report, format: Format): number {
  if (format === "text") text();
  else if (format === "json") print(JSON.stringify(data, null, process.stdout.isTTY ? 2 : undefined));
  else if (!items) fail(`This command has no list to print as -o ${format}.`, "Use -o json.");
  else for (const item of items) print(format === "jsonl" ? JSON.stringify(item) : item[format]);
  return exitCode;
}
