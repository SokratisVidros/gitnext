#!/usr/bin/env node
// A stand-in for gh in tests. Pull requests live in one JSON file per repo under $FAKE_GH_DIR; every call is
// appended to calls.jsonl. FAKE_GH_FAIL=<repo> makes create and merge fail there; FAKE_GH_MERGE_STATE sets
// mergeStateStatus for new pull requests; FAKE_GH_PENDING=<repo> makes `pr checks` report pending (exit 8).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
const repo = path.basename(process.cwd());
fs.appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ repo, args })}\n`);

const file = path.join(dir, `${repo}.json`);
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const value = (...names) => {
  const i = args.findIndex((a) => names.includes(a));
  return i === -1 ? undefined : args[i + 1];
};
const done = (text, code = 0) => {
  fs.writeFileSync(file, JSON.stringify(prs));
  if (text) (code ? process.stderr : process.stdout).write(`${text}\n`);
  process.exit(code);
};
const branch = () => execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim();
const byNumber = () => prs.find((pr) => pr.number === Number(args[2]));
const [topic, sub] = args;

if (topic === "pr" && sub === "view" && args.includes("--json")) {
  const pr = prs.findLast((p) => p.headRefName === branch());
  pr ? done(JSON.stringify(pr)) : done(`no pull requests found for branch "${branch()}"`, 1);
}
if (topic === "pr" && sub === "create") {
  if (process.env.FAKE_GH_FAIL === repo) done("pull request create failed", 1);
  const number = prs.length + 1;
  prs.push({
    number,
    url: `https://github.com/acme/${repo}/pull/${number}`,
    state: "OPEN",
    title: value("-t", "--title") ?? "from commits",
    body: value("-b", "--body") ?? "",
    headRefName: value("-H", "--head"),
    baseRefName: value("-B", "--base"),
    isDraft: args.includes("--draft"),
    mergeStateStatus: process.env.FAKE_GH_MERGE_STATE ?? "CLEAN",
  });
  done(prs.at(-1).url);
}
if (topic === "pr" && sub === "edit") {
  byNumber().body = value("-b", "--body");
  done(byNumber().url);
}
if (topic === "pr" && sub === "merge") {
  if (process.env.FAKE_GH_FAIL === repo) done("merge failed", 1);
  byNumber().state = "MERGED";
  done(`✓ Merged pull request acme/${repo}#${args[2]}`);
}
if (topic === "pr" && sub === "checks" && process.env.FAKE_GH_PENDING === repo) done("some checks are still pending", 8);
if (topic === "pr") done(`${args.join(" ")} (${repo})`);
if (topic === "repo" && sub === "clone") {
  execFileSync("git", ["init", "-q", args[3] ?? path.basename(args[2])]);
  done("");
}
done(`unhandled: ${args.join(" ")}`, 1);
