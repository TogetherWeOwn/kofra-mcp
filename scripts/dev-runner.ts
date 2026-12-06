// Starts `wrangler dev` (the local Workers runtime) on a port unique to this worktree,
// so parallel checkouts never collide.
// @effect-diagnostics nodeBuiltinImport:off - standalone Node tooling.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import { vitePlusCommand } from "./check-changed-command.ts";

const offset = NodeCrypto.createHash("sha256").update(process.cwd()).digest().readUInt16BE(0) % 500;
const port = String(8787 + offset);
const [command, args] = vitePlusCommand(["exec", "wrangler", "dev", "--port", port]);
const child = NodeChildProcess.spawn(command, args, { stdio: "inherit" });
console.log(`dev: http://localhost:${port}`);
child.on("exit", (code) => process.exit(code ?? 1));
