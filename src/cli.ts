#!/usr/bin/env node
// CLI entry. Proxy calls (`shim`, `git`) load only the shim; everything else loads commander on demand.
import { GitnextError, isMachineOutput, pc } from "./core/term.js";
import { runShim } from "./shim/index.js";

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "shim") return runShim(rest[0] === "gh" ? "gh" : "git", rest.slice(1));
  if (command === "git") return runShim("git", rest);
  const { program } = await import("./program.js");
  await program().parseAsync(argv, { from: "user" });
  return Number(process.exitCode ?? 0);
}

/** A closed pipe (`gitnext git log | head`) is a normal way to stop reading, as with git itself. */
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(0);
});

/** process.exitCode (not process.exit) so output piped to agents is never cut short. */
main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (error: unknown) => {
    if (!(error instanceof GitnextError)) throw error;
    if (isMachineOutput()) {
      console.error(JSON.stringify({ error: { message: error.message, hint: error.hint ?? null } }));
    } else {
      console.error(pc.red(`✗ ${error.message}`));
      if (error.hint) console.error(pc.dim(`  ${error.hint}`));
    }
    process.exitCode = 1;
  },
);
