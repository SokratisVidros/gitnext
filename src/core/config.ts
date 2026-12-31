// `.gitnext.yaml`: the workspace marker and its optional overrides.
import path from "node:path";
import { Document, isMap, parseDocument } from "yaml";
import { z } from "zod";
import { readText, writeText } from "./files.js";
import { fail } from "./term.js";

export const MARKER = ".gitnext.yaml";

const HEADER = [
  " gitnext workspace. This file marks the workspace root.",
  " repos.<path>.depends_on, base_branch and setup are yours to edit; repos.<path>.inferred is rewritten by `gitnext sync`.",
].join("\n");

const RepoEntry = z.preprocess(
  (entry) => entry ?? {},
  z.object({
    depends_on: z.array(z.string()).default([]),
    inferred: z.array(z.string()).default([]),
    /** Branch new work starts from and `git rebase origin/HEAD` rebases onto. Default: origin's default branch. */
    base_branch: z.string().min(1).optional(),
    /** Shell command run in each new worktree, e.g. `pnpm install`. */
    setup: z.string().min(1).optional(),
  }),
);

const ConfigSchema = z.object({
  maxDepth: z.number().int().min(1).max(10).default(5),
  repos: z.record(z.string(), RepoEntry).default({}),
});

export type Config = z.infer<typeof ConfigSchema>;
export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export const configPath = (root: string) => path.join(root, MARKER);

function loadDocument(root: string): Document {
  const text = readText(configPath(root));
  if (text === undefined) {
    const doc = new Document(DEFAULT_CONFIG);
    doc.commentBefore = HEADER;
    return doc;
  }
  const doc = parseDocument(text);
  if (doc.errors.length) fail(`Cannot parse ${configPath(root)}: ${doc.errors[0]?.message}`);
  return doc;
}

export function readConfig(root: string): Config {
  const parsed = ConfigSchema.safeParse(loadDocument(root).toJS() ?? {});
  if (!parsed.success) fail(`Invalid ${configPath(root)}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The config with every discovered repo and its inferred edges recorded, preserving user edits and comments. */
export function renderInferred(root: string, inferred: Map<string, string[]>): string {
  const doc = loadDocument(root);
  if (!isMap(doc.get("repos"))) doc.set("repos", doc.createNode({}));

  const known = Object.keys((doc.toJS()?.repos ?? {}) as Record<string, unknown>);
  for (const relPath of new Set([...known, ...inferred.keys()])) {
    const edges = inferred.get(relPath) ?? [];
    if (!isMap(doc.getIn(["repos", relPath]))) doc.setIn(["repos", relPath], doc.createNode({}));
    if (edges.length) doc.setIn(["repos", relPath, "inferred"], doc.createNode(edges, { flow: true }));
    else doc.deleteIn(["repos", relPath, "inferred"]);
  }
  return doc.toString();
}

export const writeInferred = (root: string, inferred: Map<string, string[]>) => writeText(configPath(root), renderInferred(root, inferred));
