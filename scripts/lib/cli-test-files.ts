import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

export async function cliTestFiles(argv = process.argv, cwd = process.cwd()) {
  const vitest = argv.findIndex((arg) => /[\\/]vitest(\.mjs)?$/.test(arg));
  if (vitest === -1 || argv[vitest + 1] !== "run") return undefined;
  const { parseCLI } = await import("vite-plus/test/node");
  const { filter, options } = parseCLI(["vitest", ...argv.slice(vitest + 1)]);
  if (options.root !== undefined || filter.length === 0) return undefined;
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const files: string[] = [];
  for (const arg of filter) {
    const file = NodePath.resolve(cwd, arg.replace(/:\d+$/, ""));
    if (!TEST_FILE.test(file)) return undefined;
    const info = await NodeFSP.stat(file).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    files.push(NodePath.relative(repoRoot, file).replaceAll("\\", "/"));
  }
  return files;
}
