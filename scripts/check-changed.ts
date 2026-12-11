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
const run = (command: string, args: string[]) => {
  const result = NodeChildProcess.spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const vp = (args: string[]) => run(...vitePlusCommand(args));
vp(["fmt", "--check"]);
vp(["run", "f7"]);
run(process.execPath, ["tools/generate.mjs", "--check"]);
if (changed.every((file) => /\.(md|mdx|txt)$/.test(file) || file.startsWith("docs/"))) {
  console.log("check-changed: prose only, skipping lint, typecheck and tests");
  process.exit(0);
}
vp(["lint"]);
vp(["run", "-r", "typecheck"]);
const tests = changed.filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
vp(
  tests.length > 0 && tests.length === changed.length
    ? ["test", "run", ...tests]
    : ["run", "-r", "test"],
);
