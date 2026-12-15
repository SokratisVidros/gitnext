import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never touch the real HOME, global git config, or a real workspace.
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gitnext-home-"));
fs.writeFileSync(
  path.join(home, ".gitconfig"),
  "[user]\n\tname = gitnext test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
);
process.env.HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const key of ["ACTIVE_REPOS", "GITNEXT_ROOT", "GITNEXT_REAL_GIT", "GIT_DIR", "GIT_WORK_TREE"]) delete process.env[key];
