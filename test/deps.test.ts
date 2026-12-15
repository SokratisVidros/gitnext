import { describe, expect, it } from "vitest";
import { inferDependencies, parseGoMod } from "../src/core/deps.js";
import { discoverRepos } from "../src/core/workspace.js";
import { makeWorkspace } from "./helpers.js";

const json = (value: object) => JSON.stringify(value);

async function infer(files: Record<string, Record<string, string>>) {
  const root = makeWorkspace(Object.keys(files), files);
  return Object.fromEntries(await inferDependencies(discoverRepos(root)));
}

describe("inferDependencies", () => {
  it("links npm packages, including workspace subpackages, and ignores devDependencies", async () => {
    expect(
      await infer({
        "packages/core/shared": { "package.json": json({ name: "@acme/shared" }) },
        "packages/tooling": { "package.json": json({ name: "@acme/lint" }) },
        "services/billing/api": {
          "package.json": json({ name: "api-root", workspaces: ["clients/*"] }),
          "clients/js/package.json": json({ name: "@acme/api-client", dependencies: { "@acme/shared": "^1" } }),
        },
        "apps/web": {
          "package.json": json({
            name: "web",
            dependencies: { "@acme/api-client": "*" },
            devDependencies: { "@acme/lint": "*" },
          }),
        },
      }),
    ).toEqual({
      "apps/web": ["services/billing/api"],
      "packages/core/shared": [],
      "packages/tooling": [],
      "services/billing/api": ["packages/core/shared"],
    });
  });

  it("links Go modules by module path prefix", async () => {
    expect(
      await infer({
        "libs/go/types": { "go.mod": "module github.com/acme/types\n\ngo 1.22\n" },
        "services/ledger": {
          "go.mod": "module github.com/acme/ledger\n\nrequire (\n\tgithub.com/acme/types/v2 v2.0.0 // indirect\n\tgolang.org/x/sync v0.7.0\n)\n",
        },
      }),
    ).toEqual({ "libs/go/types": [], "services/ledger": ["libs/go/types"] });
  });

  it("links Cargo crates, honouring renamed dependencies", async () => {
    expect(
      await infer({
        "crates/core": { "Cargo.toml": '[package]\nname = "acme-core"\nversion = "0.1.0"\n' },
        "crates/cli": {
          "Cargo.toml": '[package]\nname = "acme-cli"\n\n[dependencies]\ncore = { package = "acme-core", path = "../core" }\n',
        },
        "crates/bench": {
          "Cargo.toml": '[package]\nname = "bench"\n\n[dev-dependencies]\nacme-core = "0.1"\n',
        },
      }),
    ).toEqual({ "crates/bench": [], "crates/cli": ["crates/core"], "crates/core": [] });
  });
});

describe("parseGoMod", () => {
  it("reads single-line and block requires", () => {
    expect(parseGoMod("module example.com/a\nrequire example.com/b v1.0.0\nrequire (\n  example.com/c v1\n)\n")).toEqual({
      provides: ["go:example.com/a"],
      requires: ["go:example.com/b", "go:example.com/c"],
    });
  });
});
