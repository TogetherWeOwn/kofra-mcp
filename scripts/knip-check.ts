import * as NodeChildProcess from "node:child_process";

import { vitePlusCommand } from "./check-changed-command.ts";

for (const flags of [[], ["--production"]]) {
  const [command, args] = vitePlusCommand(["exec", "knip", ...flags]);
  const result = NodeChildProcess.spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
