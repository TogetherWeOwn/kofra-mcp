import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { referenceRepos } from "./lib/reference-repos.ts";

for (const repo of referenceRepos) {
  if (NodeFS.existsSync(repo.prefix)) {
    NodeChildProcess.execFileSync("git", ["-C", repo.prefix, "pull", "--ff-only"], {
      stdio: "inherit",
    });
  } else {
    NodeChildProcess.execFileSync(
      "git",
      ["clone", "--depth", "1", "--branch", repo.latestRef, repo.repository, repo.prefix],
      { stdio: "inherit" },
    );
  }
}
