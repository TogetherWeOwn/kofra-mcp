// Runs the checks a change needs instead of all of them. Base: merge-base with origin/main.
// @effect-diagnostics nodeBuiltinImport:off - standalone Node tooling runs before workspace dependencies resolve.
import * as NodeChildProcess from "node:child_process";

import { vitePlusCommand } from "./check-changed-command.ts";

const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);

const base = process.argv[2] ?? git("merge-base", "HEAD", "origin/main")[0];
const changed = [
  ...new Set([
    ...git("diff", "--name-only", base!),
    ...git("ls-files", "--others", "--exclude-standard"),
  ]),
];
if (changed.every((file) => /\.(md|mdx|txt)$/.test(file) || file.startsWith("docs/"))) {
  console.log("check-changed: nothing to run for these files");
  process.exit(0);
}

const run = (args: string[]) => {
  const [command, commandArgs] = vitePlusCommand(args);
  const result = NodeChildProcess.spawnSync(command, commandArgs, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run(["fmt", "--check"]);
run(["lint"]);
run(["run", "-r", "typecheck"]);
const tests = changed.filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
run(
  tests.length > 0 && tests.length === changed.length
    ? ["test", "run", ...tests]
    : ["run", "-r", "test"],
);
