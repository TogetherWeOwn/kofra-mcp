const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const action = readFileSync(join(__dirname, "../actions/ci-changes/action.yml"), "utf8");
const script = /^ {6}run: \|\n((?: {8}.*\n|\n)*)/m.exec(action)[1].replace(/^ {8}/gm, "");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ci",
  GIT_AUTHOR_EMAIL: "ci@example.com",
  GIT_COMMITTER_NAME: "ci",
  GIT_COMMITTER_EMAIL: "ci@example.com",
};
const plugin = (version) =>
  JSON.stringify({ name: "plugin", version, scripts: { test: "vp test" } });

function detect(t, event, changed, before) {
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("remote", "add", "origin", dir);
  const base = commit({
    ".github/scripts/ci-changes.cjs": readFileSync(join(__dirname, "ci-changes.cjs"), "utf8"),
    "pnpm-workspace.yaml": "packages:\n  - plugin\n",
    "plugin/package.json": plugin("1.0.0"),
  });
  if (changed) commit(changed);
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  const run = spawnSync("bash", ["-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...env,
      EVENT_NAME: event,
      BEFORE_SHA: before ?? base,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => /^([^=]+)=(.*)$/.exec(line).slice(1)),
  );
}

const NONE = {
  typecheck: "false",
  build: "false",
  test: "false",
  test_packages: "",
  test_server: "false",
};
const ALL = {
  typecheck: "true",
  build: "true",
  test: "true",
  test_packages: "",
  test_server: "true",
};

test("a docs-only pull request skips every gated job", (t) => {
  assert.deepEqual(detect(t, "pull_request", { "docs/guide.md": "x\n" }), NONE);
});

test("anything the gate cannot place runs every job, the Worker's tests included", (t) => {
  assert.deepEqual(detect(t, "pull_request", { "src/index.ts": "x\n" }), ALL, "unknown path");
  assert.deepEqual(
    detect(t, "pull_request", { "plugin/package.json": plugin("1.0.1") }),
    ALL,
    "manifest",
  );
  assert.deepEqual(detect(t, "pull_request"), ALL, "no base commit to diff against");
  assert.deepEqual(
    detect(t, "push", { "docs/guide.md": "x\n" }, "0".repeat(40)),
    ALL,
    "unfetchable base",
  );
});

test("a push to main runs every job, even for a docs-only change", (t) => {
  assert.deepEqual(detect(t, "push", { "docs/guide.md": "x\n" }), ALL);
});
