const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const uncommented = (path) => readFileSync(path, "utf8").replace(/^\s*#.*\n/gm, "");
const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, text: uncommented(join(dir, f)) }));
const actionsDir = join(__dirname, "..", "actions");
const actions = readdirSync(actionsDir).map((name) => ({
  name,
  text: uncommented(join(actionsDir, name, "action.yml")),
}));

function jobs(text) {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );
const assertPinned = (text) => {
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
  }
};

for (const { file, text } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => assertPinned(text));

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (/^permissions:/m.test(text)) return;
    for (const [name, block] of Object.entries(jobs(text))) {
      assert.match(header(block), /^ {4}permissions:/m, `${name} has no permissions block`);
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    const top = text.split(/^jobs:\n/m)[0];
    assert.doesNotMatch(top, /secrets\./, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue; // reusable workflow call passes secrets: explicitly
      const env = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(header(block))?.[1] ?? "";
      assert.doesNotMatch(env, /secrets\./, `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  if (/^\s*pull_request_target:/m.test(text)) {
    test(`${file}: pull_request_target never checks out the pull request's code`, () => {
      assert.doesNotMatch(
        text,
        /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)/,
        "pull_request_target runs with secrets; checking out the PR head runs untrusted code with them",
      );
    });

    test(`${file}: pull_request_target never installs or runs project code`, () => {
      assert.ok(
        !runsProjectCode(text),
        "pull_request_target runs with secrets; read the PR only as git data, never install or run it",
      );
    });

    test(`${file}: pull_request_target never restores or saves a cache`, () => {
      assert.doesNotMatch(
        text,
        /actions\/cache|cache: true/,
        "pull_request_target shares the base branch's cache; run PR code under pull_request plus workflow_run instead",
      );
    });
  }
}

test("composite actions pin third-party actions to a full commit SHA", () => {
  for (const { text } of actions) assertPinned(text);
});

const workflow = (file) => workflows.find((w) => w.file === file).text;
const condition = (block) => /^ {4}if: (?:>-\n)?([\s\S]*?)^ {4}\w/m.exec(block)?.[1] ?? "";
const literal = (block, key = "run") => {
  const [, indent, body] = new RegExp(`^( *)${key}: \\|\\n((?:\\1 {2}.*\\n|\\n)*)`, "m").exec(
    block,
  );
  return body.replace(new RegExp(`^${indent} {2}`, "gm"), "");
};
const needs = (block) => /^ {4}needs: \[?([^\]\n]*)\]?$/m.exec(block)?.[1].split(/,\s*/) ?? [];
const lock = (block) =>
  /^ {4}concurrency:\n {6}group: (.+)\n {6}cancel-in-progress: false$/m
    .exec(block)?.[1]
    .replace(/\$\{\{ (?:github\.event\.pull_request|matrix)\.number \}\}$/, "<pr>");

function run(step, env) {
  const temp = mkdtempSync(join(tmpdir(), "workflow-step-"));
  const GITHUB_OUTPUT = join(temp, "output");
  writeFileSync(GITHUB_OUTPUT, "");
  try {
    const { status } = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", literal(step)],
      { cwd: join(__dirname, "..", ".."), env: { ...process.env, ...env, GITHUB_OUTPUT } },
    );
    const outputs = Object.fromEntries(
      readFileSync(GITHUB_OUTPUT, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => /^([^=]+)=(.*)$/.exec(line).slice(1)),
    );
    return { status, outputs };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test("the ruleset's required check needs every other CI job", () => {
  const ruleset = require("../ruleset.default-branch.json");
  const required = ruleset.rules
    .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
    .map((check) => check.context);
  const { check, ...rest } = jobs(workflow("ci.yml"));
  assert.ok(check, "ci.yml has no `check` job");
  assert.deepEqual(
    required,
    [/^ {4}name: (.+)$/m.exec(check)?.[1]],
    "rename the ruleset with the job",
  );
  assert.deepEqual(
    needs(check).toSorted(),
    Object.keys(rest).toSorted(),
    "add every CI job to check.needs",
  );
});

const guard = (block) => condition(block).replace(/\s+/g, " ").trim();

test("production deploys only from a production- tag", () => {
  const { deploy_production } = jobs(workflow("deploy-production.yml"));
  assert.equal(
    guard(deploy_production),
    "github.repository == 'TogetherWeOwn/kofra-mcp' && startsWith(github.ref, 'refs/tags/production-')",
  );
});

test("previews, which run PR code with staging secrets, run only for same-repository PRs", () => {
  const { deploy_preview } = jobs(workflow("mcp-preview.yml"));
  assert.equal(
    guard(deploy_preview),
    "github.event.pull_request.head.repo.full_name == github.repository && contains(github.event.pull_request.labels.*.name, 'preview')",
  );
});

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      for (const step of steps(block)) {
        if (!/uses: actions\/checkout@/.test(step)) continue;
        if (/persist-credentials: true/.test(step)) {
          assert.ok(canWrite(block), `${file} ${name} keeps checkout credentials but never writes`);
        }
      }
    }
  }
});

test("the required check fails unless every job passed or `changes` let it skip", () => {
  const { check } = jobs(workflow("ci.yml"));
  const passes = (results, gates = {}) => {
    const outputs = {
      typecheck: "true",
      build: "true",
      test: "true",
      test_server: "true",
      ...gates,
    };
    const report = { changes: { result: "success", outputs } };
    for (const job of ["lint", "build", "test", "test_server"]) {
      report[job] = { result: results[job] ?? "success", outputs: {} };
    }
    return run(check, { RESULTS: JSON.stringify(report) }).status === 0;
  };
  assert.ok(passes({}));
  assert.ok(passes({ test: "skipped" }, { test: "false" }));
  assert.ok(passes({ build: "skipped" }, { build: "false", typecheck: "false" }));
  assert.ok(!passes({ test: "skipped" }), "skipped although `changes` needed it");
  assert.ok(
    !passes({ build: "skipped" }, { build: "false" }),
    "skipped although typecheck was needed",
  );
  assert.ok(!passes({ lint: "skipped" }), "lint has no gate");
  assert.ok(!passes({ test_server: "cancelled" }));
  assert.ok(!passes({ lint: "failure" }));
});

test("lint, which runs the F7 deny-list over every tracked file, runs for every change", () => {
  const { lint } = jobs(workflow("ci.yml"));
  assert.doesNotMatch(lint, /^ +if:/m);
  assert.match(lint, /^ {8}run: vp run f7$/m);
});

test("a failed build still reports the typecheck, and a failed typecheck the build", () => {
  const all = steps(jobs(workflow("ci.yml")).build);
  for (const step of all.slice(all.findIndex((s) => /id: typecheck/.test(s)))) {
    assert.match(step, /^ {8}if: \$\{\{ !cancelled\(\) /m, step.split("\n")[0]);
  }
});

test("CI runs every pull request's code, so it reads no secrets", () => {
  assert.doesNotMatch(workflow("ci.yml"), /secrets\./);
});

test("every downloaded release binary is checked against its pinned SHA-256 in the same step", () => {
  for (const { file, text } of workflows) {
    for (const step of Object.values(jobs(text)).flatMap(steps)) {
      if (!/releases\/download\//.test(step)) continue;
      assert.match(step, /^ {10}\w+_SHA256: [0-9a-f]{64}$/m, file);
      assert.match(step, /sha256sum --check/, file);
    }
  }
});

test("gitleaks, a required check on main, scans the full history of every PR and main push", () => {
  const text = workflow("gitleaks.yml");
  const { gitleaks } = jobs(text);
  assert.match(gitleaks, /^ {4}name: gitleaks$/m, "the required check is matched by this name");
  assert.match(text, /^ {2}pull_request:$/m);
  assert.match(text, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.doesNotMatch(gitleaks, /^ +if:/m);
  assert.match(
    gitleaks,
    /^ {10}fetch-depth: 0$/m,
    "a shallow clone hides a secret added then removed",
  );
});

test("gitleaks cancels only a superseded PR run, never a main run", () => {
  const text = workflow("gitleaks.yml");
  assert.match(text, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
  assert.match(
    text,
    /^ {2}group: .*\|\| github\.run_id \}\}$/m,
    "GitHub replaces a pending run in a shared group, so every non-PR run needs its own",
  );
});

test("production uploads only the bundle the build checked and the deny-list scanned", () => {
  const { deploy_production } = jobs(workflow("deploy-production.yml"));
  assert.match(
    deploy_production,
    /pnpm run build\n +pnpm run f7:build\n +mv dist release-bundle\n[\s\S]*mcp-release\.mjs deploy/,
  );
});

// The names under `on:`, in any of the forms that GitHub accepts. An inline mapping also returns its inner keys.
function triggers(text) {
  const [, inline, block] = /^["']?on["']?:(.*)\n((?:(?: .*)?\n)*)/m.exec(text);
  const flow = inline.replace(/#.*/, "").trim();
  if (flow) return `${flow}\n${block.replace(/#.*/g, "")}`.match(/\w+/g) ?? [];
  const indent = /^ +/.exec(block)[0];
  return [...block.matchAll(new RegExp(`^${indent}(?:- *)?["']?(\\w+)`, "gm"))].map((m) => m[1]);
}

// A job reaches production through the environment that holds its credentials, or by starting a workflow that does.
const reachesProduction = (text) =>
  Object.values(jobs(text)).some((block) =>
    /production|\$\{\{/.test(/^ {4}environment:(.*\n(?: {6}.*\n)*)/m.exec(block)?.[1] ?? ""),
  ) || /(?:workflow run|workflows\/|workflow_id:) *["']?deploy-[\w-]*production/.test(text);

test("only a manual run starts a workflow that can reach production", () => {
  const reaching = workflows.filter(({ text }) => reachesProduction(text));
  assert.ok(
    reaching.some(({ file }) => file === "deploy-production.yml"),
    "deploy-production.yml is not recognized",
  );
  for (const { file, text } of reaching) {
    assert.deepEqual(
      triggers(text),
      ["workflow_dispatch"],
      `${file} can reach production without a manual run`,
    );
  }
});

test("the manual-run rule sees an automatic trigger in every form", () => {
  for (const on of [
    "on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n",
    'on:\n  workflow_dispatch:\n  schedule:\n    - cron: "17 9 * * *"\n',
    "on:\n  workflow_run: # after CI\n    workflows: [CI]\n",
    "on:\n  - workflow_dispatch\n  - push\n",
    "on: [push, workflow_dispatch]\n",
    "on: [workflow_dispatch,\n  push]\n",
    "on: [\n  workflow_dispatch, push]\n",
    "on: push\n",
    "on: { push: { branches: [main] } }\n",
  ]) {
    assert.notDeepEqual(triggers(`name: x\n\n${on}\njobs:\n`), ["workflow_dispatch"], on);
  }
  assert.deepEqual(
    triggers(
      "on:\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string\n\njobs:\n",
    ),
    ["workflow_dispatch"],
  );
});

test("a release stops unless its commit is the head of main with a passed Check", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "release-gate-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(
    join(bin, "gh"),
    '#!/usr/bin/env bash\ncase $2 in\n  */commits/main) cat "$MAIN" ;;\n  */check-runs\\?check_name=Check*) echo "$CHECKS"; [[ -z $NEXT ]] || echo "$NEXT" > "$MAIN" ;;\n  *) exit 1 ;;\nesac\n',
    { mode: 0o755 },
  );
  const sha = "a".repeat(40);
  // `next` is where main moves to while the gate reads the Check.
  const gateWhile = (next, main, ...check_runs) => {
    writeFileSync(join(bin, "main"), main && JSON.stringify({ sha: main }));
    return spawnSync("bash", [join(__dirname, "release-gate.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_SHA: sha,
        MAIN: join(bin, "main"),
        NEXT: next && JSON.stringify({ sha: next }),
        CHECKS: JSON.stringify({ check_runs }),
      },
    });
  };
  const gate = (...answers) => gateWhile("", ...answers);
  const passed = { status: "completed", conclusion: "success" };
  assert.equal(gate(sha, passed).status, 0);
  const moved = gate("b".repeat(40), passed);
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /main is at b{40}/);
  assert.equal(
    gateWhile("b".repeat(40), sha, passed).status,
    1,
    "main moved while the gate read the Check",
  );
  for (const [name, stopped] of Object.entries({
    failed: gate(sha, { status: "completed", conclusion: "failure" }),
    "still running": gate(sha, { status: "in_progress", conclusion: null }),
    "one of two failed": gate(sha, passed, { status: "completed", conclusion: "failure" }),
    missing: gate(sha),
    "unreadable main": gate("", passed),
  })) {
    assert.notEqual(stopped.status, 0, `a release starts with a Check that is ${name}`);
  }
});

// The gate counts only as a step of its own that always runs and whose failure stops the job.
const gateStep = (step) =>
  /^ {8}run: bash \.github\/scripts\/release-gate\.sh$/m.test(step) &&
  !/^(?: {8})?(?:if|continue-on-error):/m.test(step);

function ungatedJobs(text) {
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const all = steps(block);
      const secret = all.findIndex((step) => /secrets\./.test(step));
      const gate = all.findIndex(gateStep);
      return (
        /^ {4}continue-on-error:/m.test(header(block)) ||
        (secret >= 0 && (gate < 0 || gate >= secret))
      );
    })
    .map(([name]) => name);
}

test("each production job checks its commit before it reads a secret", () => {
  const text = workflow("deploy-production.yml");
  assert.deepEqual(ungatedJobs(text), []);
  const run = "        run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `        if: false\n${run}`,
    `        continue-on-error: true\n${run}`,
  ]) {
    assert.notDeepEqual(ungatedJobs(text.replace(run, broken)), [], broken || "the gate removed");
  }
});

test("a PR's preview deploy, teardown and teardown retry queue on one lock", () => {
  const { deploy_preview } = jobs(workflow("mcp-preview.yml"));
  const { cleanup_pr, sweep_pr } = jobs(workflow("mcp-preview-cleanup.yml"));
  assert.match(lock(deploy_preview), /<pr>$/);
  assert.deepEqual([cleanup_pr, sweep_pr].map(lock), [lock(deploy_preview), lock(deploy_preview)]);
});

test("a preview's teardown marker is cleared only after its Worker is destroyed", () => {
  const { cleanup_pr, sweep_pr } = jobs(workflow("mcp-preview-cleanup.yml"));
  for (const block of [cleanup_pr, sweep_pr]) {
    const all = steps(block);
    const destroy = all.findIndex((s) => /mcp-release\.mjs destroy/.test(s));
    const clear = all.findIndex((s) => /--remove-label preview/.test(s));
    assert.ok(destroy !== -1 && destroy < clear);
    assert.doesNotMatch(
      all[clear],
      /always\(\)|failure\(\)|cancelled\(\)/,
      "a failed destroy keeps the label so the scheduled retry finds the PR",
    );
  }
});

test("setup-ci-deps saves the Vite+ toolchain before it installs project code", () => {
  const action = actions.find((a) => a.name === "setup-ci-deps").text;
  const all = action.split(/^ {4}- /m).slice(1);
  const save = all.findIndex(
    (s) => /actions\/cache\/save@/.test(s) && /^ +path: ~\/\.vite-plus$/m.test(s),
  );
  const install = all.findIndex((s) => /\bvp install\b/.test(s));
  assert.ok(
    save !== -1 && save < install,
    "a toolchain saved after an install may carry its scripts",
  );
  assert.doesNotMatch(
    action,
    /actions\/cache@|cache: true/,
    "these save after the job ran project code",
  );
});

const release = jobs(workflow("release.yml"));

test("release runs queue rather than cancel, so a queued stable tag is never dropped", () => {
  const concurrency = /^concurrency:\n((?: {2}.*\n)*)/m.exec(workflow("release.yml"))[1];
  assert.match(concurrency, /^ {2}cancel-in-progress: false$/m);
  assert.match(
    concurrency,
    /^ {2}queue: max$/m,
    "GitHub otherwise keeps one pending run per group",
  );
});

test("PAUSE_NIGHTLY skips only scheduled runs, and every release job waits on that decision", () => {
  assert.match(
    condition(release.resolve_commit),
    /\(github\.event_name != 'schedule' \|\| vars\.PAUSE_NIGHTLY != 'true'\)/,
  );
  const waits = (name) => name === "resolve_commit" || needs(release[name]).some(waits);
  for (const name of Object.keys(release)) assert.ok(waits(name), `${name} skips the pause`);
});

test("a manual stable release builds the commit the latest nightly shipped", async () => {
  const nightly = { tag: "v1.2.3-nightly.20261210.7", sha: "a".repeat(40), version: "1.2.3" };
  const scripts = {
    assertReleaseSource: async () => {},
    assertCommitOnDefaultBranch: async () => {},
    resolveLatestNightlyCommit: async () => nightly,
  };
  const outputs = {};
  const core = { notice() {}, setOutput: (key, value) => (outputs[key] = value) };
  const context = { eventName: "workflow_dispatch", sha: "b".repeat(40) };
  const script = literal(release.resolve_commit, "script");
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction("require", "process", "github", "context", "core", script)(
    () => scripts,
    { env: { DISPATCH_CHANNEL: "stable" } },
    {},
    context,
    core,
  );
  assert.equal(outputs.ref, nightly.sha);
});

test("a preview release is manual-only and stays an unannounced draft", () => {
  const meta = steps(release.preflight).find((s) => /id: release_meta/.test(s));
  const resolve = (event) => {
    const { status, outputs } = run(meta, {
      GITHUB_EVENT_NAME: event,
      DISPATCH_CHANNEL: "",
      NIGHTLY_DATE: "2026-12-11T09:17:00Z",
      NIGHTLY_SHA: "a".repeat(40),
      NIGHTLY_RUN_NUMBER: "1",
    });
    assert.equal(status, 0);
    return outputs;
  };
  assert.equal(resolve("schedule").release_channel, "nightly");
  const preview = resolve("workflow_dispatch");
  assert.equal(preview.release_channel, "preview");
  assert.equal(preview.is_prerelease, "true");
  const publish = steps(release.release);
  for (const step of publish.filter((s) => /action-gh-release@/.test(s))) {
    assert.match(step, /^ {10}draft: \$\{\{ needs\.preflight\.outputs\.is_prerelease \}\}$/m);
  }
  assert.match(
    publish.find((s) => /--draft=false/.test(s)),
    /release_channel != 'preview'/,
  );
  assert.match(condition(release.announce_discord), /release_channel != 'preview'/);
});

test("a release only names a commit: it deploys and uploads nothing", () => {
  assert.doesNotMatch(
    workflow("release.yml"),
    /mcp-release|wrangler|CLOUDFLARE_|^ +environment:|^ +files:|release upload/m,
  );
});

test("announcing a release never fails the release run", () => {
  assert.match(release.announce_discord, /^ {8}continue-on-error: true$/m);
});
