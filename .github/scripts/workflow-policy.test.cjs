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

function workflowTop(text) {
  const match = /^jobs:\s*(?:#.*)?\n/m.exec(text);
  if (!match) return text;
  const before = text.slice(0, match.index);
  const afterJobs = text.slice(match.index + match[0].length);
  const nextTop = afterJobs.search(/^[^\s#]/m);
  return nextTop === -1 ? before : before + afterJobs.slice(nextTop);
}

function jobs(text) {
  const match = /^jobs:\s*(?:#.*)?\n/m.exec(text);
  if (!match) return {};
  const after = text.slice(match.index + match[0].length);
  const nextTop = after.search(/^[^\s#]/m);
  const body = nextTop === -1 ? after : after.slice(0, nextTop);
  const found = {};
  for (const block of body.split(/^(?=  ["']?[\w-]+["']?:\s*(?:#.*)?\n)/m)) {
    const name = /^  ["']?([\w-]+)["']?:\s*(?:#.*)?\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

// Return every job-level line outside `steps:`, regardless of whether keys appear before or after `steps:`.
function jobConfig(block) {
  const lines = block.split("\n");
  const out = [];
  let inSteps = false;
  for (const line of lines) {
    if (/^ {4}["']?steps["']?:\s*(?:#.*)?$/.test(line)) {
      inSteps = true;
      continue;
    }
    if (inSteps && /^ {4}["']?[\w-]+["']?:/.test(line)) {
      inSteps = false;
    }
    if (!inSteps) out.push(line);
  }
  return out.join("\n");
}

const header = jobConfig;

function steps(block) {
  const match = /^ {4}["']?steps["']?:\s*(?:#.*)?\n/m.exec(block);
  if (!match) {
    return /^ {6}- /m.test(block) ? block.split(/^ {6}- /m).slice(1) : [];
  }
  const rest = block.slice(match.index + match[0].length);
  const end = rest.search(/^ {4}["']?[\w-]+["']?:/m);
  const body = end === -1 ? rest : rest.slice(0, end);
  return body.split(/^ {6}- /m).slice(1);
}

function indentedBlocks(text, keyName, indent) {
  const lines = text.split("\n");
  const keyRe = new RegExp(`^(?: {${indent}})?["']?${keyName}["']?:\\s*(?:#.*)?$`);
  const exactRe = new RegExp(`^ {${indent}}["']?${keyName}["']?:\\s*(?:#.*)?$`);
  const matcher = indent === 8 ? keyRe : exactRe;
  const results = [];
  for (let i = 0; i < lines.length; i++) {
    if (!matcher.test(lines[i])) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === "" || lines[j].startsWith(" ".repeat(indent + 1))) {
        body.push(lines[j]);
      } else {
        break;
      }
    }
    results.push(body.join("\n"));
  }
  return results;
}

const secretReference =
  /(?<!\.)\bsecrets(?:\.|\s*\[)|\$\{\{(?:[^}]|\}(?!\}))*(?<!\.)\bsecrets\b|\btoJSON\s*\(\s*secrets\s*\)|^(?: {4,8})?["']?if["']?:[^\n]*(?<!\.)\bsecrets\b/im;
const checkout = (step) => /(?:^ *|[{,] *)["']?uses["']?: *["']?actions\/checkout@/im.test(step);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const pushesWithGit = (block) => /\bgit\s+push\b/.test(block);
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
    const top = workflowTop(text);
    assert.doesNotMatch(top, secretReference, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}["']?uses["']?: /m.test(header(block))) continue; // reusable workflow call passes secrets: explicitly
      assert.doesNotMatch(
        header(block),
        secretReference,
        `${name} puts a secret in job-level config`,
      );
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

function flowWithBodies(step) {
  const bodies = [];
  for (const m of step.matchAll(/(?:^ *|[{,]\s*)["']?with["']?:\s*\{/gim)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < step.length && depth > 0) {
      if (step[i] === "{") depth++;
      else if (step[i] === "}") depth--;
      i++;
    }
    if (depth === 0) bodies.push(step.slice(start, i - 1));
  }
  return bodies;
}

function optsOutOfCheckoutToken(step) {
  for (const body of indentedBlocks(step, "with", 8)) {
    if (
      /^ {10,}["']?persist-credentials["']?:\s*(?:"false"|'false'|false)\s*(?:#.*)?$/im.test(body)
    ) {
      return true;
    }
  }
  return flowWithBodies(step).some((body) =>
    /(?:^|,)\s*["']?persist-credentials["']?:\s*(?:"false"|'false'|false)\s*(?=$|,)/im.test(body),
  );
}

function keepsCheckoutToken(block) {
  return steps(block).some((step) => checkout(step) && !optsOutOfCheckoutToken(step));
}

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (!(canWrite(block) && pushesWithGit(block))) {
        assert.ok(
          !keepsCheckoutToken(block),
          `${file} ${name} keeps checkout credentials but never pushes with git`,
        );
      }
    }
  }
});

test("checkout persists credentials by default and each checkout must opt out", () => {
  const use = "      - uses: actions/checkout@v4\n";
  const safe = use + "        with:\n          persist-credentials: false\n";
  assert.ok(!keepsCheckoutToken(safe));
  assert.ok(!keepsCheckoutToken(safe + "          fetch-depth: 0\n"));
  assert.ok(
    !keepsCheckoutToken(
      use + '        with:\n          persist-credentials: "false"\n          fetch-depth: 0\n',
    ),
  );
  assert.ok(
    !keepsCheckoutToken(
      use + "        with:\n          fetch-depth: 0\n          persist-credentials: 'false'\n",
    ),
  );
  assert.ok(keepsCheckoutToken(use));
  assert.ok(keepsCheckoutToken(safe + use + "        with:\n          fetch-depth: 0\n"));
  assert.ok(keepsCheckoutToken(safe.replace("false", "true")));
  const sha = "d23441a48e516b6c34aea4fa41551a30e30af803";
  assert.ok(
    keepsCheckoutToken(
      `      - {uses: actions/checkout@${sha}, with: {persist-credentials: true}}\n`,
    ),
  );
  assert.ok(keepsCheckoutToken(`      - {uses: actions/checkout@${sha}}\n`));
  assert.ok(
    !keepsCheckoutToken(
      `      - {uses: actions/checkout@${sha}, with: {persist-credentials: false}}\n`,
    ),
  );
  assert.ok(
    !keepsCheckoutToken(
      `      - {uses: actions/checkout@${sha}, with: {persist-credentials: "false", fetch-depth: 0}}\n`,
    ),
  );
  assert.ok(
    !keepsCheckoutToken(
      `      - {uses: actions/checkout@${sha}, with: {fetch-depth: 0,\n          persist-credentials: 'false'}}\n`,
    ),
  );
  assert.ok(
    !keepsCheckoutToken(
      `      - {uses: actions/checkout@${sha}, with: {ref: "\${{ github.sha }}", persist-credentials: "false"}}\n`,
    ),
  );
  const nonCheckoutFlow = `      - {uses: actions/setup-node@${sha}}\n`;
  assert.ok(!checkout(steps(nonCheckoutFlow)[0]));
  assert.ok(!keepsCheckoutToken(nonCheckoutFlow));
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
  assert.doesNotMatch(workflow("ci.yml"), secretReference);
});

test("codex-agent.yml matches the reviewed upstream workflow", () => {
  const raw = readFileSync(join(dir, "codex-agent.yml"));
  assert.equal(
    require("node:crypto").createHash("sha256").update(raw).digest("hex"),
    "ad9820480751e2f577904ee97ca8aa669cb0b64580c6f2f8070a5923d9b2ef83",
  );
});

test("every downloaded release binary is checked against its pinned SHA-256 in the same step", () => {
  for (const { file, text } of workflows) {
    for (const step of Object.values(jobs(text)).flatMap(steps)) {
      if (!/releases\/download\//.test(step)) continue;
      if (file === "codex-agent.yml") {
        // This vendored workflow declares its three pins at workflow scope.
        const env = text.split(/^jobs:/m)[0].split(/^env:\n/m)[1];
        for (const [tool, dest] of [
          ["NETBIRD", "netbird.tgz"],
          ["SWITCHER", "switcher"],
          ["CODEX", "codex.tgz"],
        ]) {
          assert.match(env, new RegExp("^  " + tool + "_SHA256: [0-9a-f]{64}$", "m"));
          assert.ok(step.includes("$" + tool + "_SHA256  $tools/" + dest + "\n"), dest);
        }
      } else {
        assert.match(step, /^ {10}\w+_SHA256: [0-9a-f]{64}$/m, file);
      }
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

const productionName = /^name: *(.+)$/m
  .exec(workflow("deploy-production.yml"))[1]
  .trim()
  .replace(/^["']|["']$/g, "");

function tokenizeShellCommand(str) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /[ \t]/.test(str[i])) i++;
    if (i >= str.length || str[i] === "\n" || str[i] === ";" || str[i] === "|") break;
    if (str[i] === "&" && str[i + 1] === "&") break;
    let value = "";
    let quoted = false;
    while (i < str.length && !/[ \t\n;|]/.test(str[i])) {
      if (str[i] === "&" && str[i + 1] === "&") break;
      if (str[i] === "'" || str[i] === '"') {
        const quote = str[i++];
        quoted = true;
        while (i < str.length && str[i] !== quote) {
          if (quote === '"' && str[i] === "\\" && i + 1 < str.length) i++;
          value += str[i++];
        }
        if (i < str.length && str[i] === quote) i++;
      } else {
        value += str[i++];
      }
    }
    tokens.push({ value, quoted });
  }
  return tokens;
}

function isProductionTarget(raw, { quoted = true } = {}) {
  const target = raw.trim().replace(/^["']|["']$/g, "");
  if (!target) return true; // fail closed on empty or unparseable dispatch target
  if (/^deploy-[\w-]*production/i.test(target) || target.startsWith(productionName)) return true;
  if (/^\d+$/.test(target)) return true; // numeric workflow ID
  if (/\$/.test(target)) return true; // shell variable or GitHub expression
  if (!quoted && !/^[\w.-]+\.ya?ml$/i.test(target)) return true; // unquoted JS/dynamic identifier
  return false;
}

function workflowRunTarget(afterRun) {
  const valueFlags = new Set(["-R", "--repo", "-r", "--ref", "-f", "--raw-field", "-F", "--field"]);
  const boolFlags = new Set(["--json", "-h", "--help"]);
  const parseTokens = (tokens) => {
    for (let i = 0; i < tokens.length; i++) {
      const { value, quoted } = tokens[i];
      if (!quoted && value === "--") return tokens[i + 1] ?? null;
      if (!quoted && valueFlags.has(value)) {
        i++;
        continue;
      }
      if (
        !quoted &&
        (/^(?:--repo|--ref|--raw-field|--field)=/.test(value) ||
          /^-[RrfF].+/.test(value) ||
          boolFlags.has(value))
      ) {
        continue;
      }
      return tokens[i];
    }
    return null;
  };
  const sameLine = parseTokens(tokenizeShellCommand(afterRun));
  if (sameLine) return sameLine;
  // Support YAML plain-scalar continuations like `run: gh workflow run\n          deploy-production.yml`.
  const continuation = /^[ \t]*\n[ \t]+/.exec(afterRun);
  if (continuation)
    return parseTokens(tokenizeShellCommand(afterRun.slice(continuation[0].length)));
  return null;
}

function startsProduction(text) {
  const folded = text.replace(/\\\r?\n[ \t]*/g, " ");
  for (const match of folded.matchAll(/\bgh\s+workflow\s+run\b/g)) {
    const target = workflowRunTarget(folded.slice(match.index + match[0].length));
    if (!target || isProductionTarget(target.value, { quoted: true })) return true;
  }
  for (const match of folded.matchAll(/workflows\/([^/\s"'`)]+)\/dispatches\b/g)) {
    if (isProductionTarget(match[1], { quoted: true })) return true;
  }
  for (const match of folded.matchAll(/\bworkflow_id:\s*("[^"]*"|'[^']*'|[^,\s}\n]+)/g)) {
    const raw = match[1];
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    if (isProductionTarget(raw, { quoted })) return true;
  }
  return false;
}

const directProductionDeploy = (text) =>
  /\bmcp-release\.mjs\s+deploy\b|\bwrangler\b[^\n]*\bdeploy\b|cloudflare\/wrangler-action@/i.test(
    text,
  );

// A job reaches production through the environment that holds its credentials, by starting a workflow that does,
// or by running a direct production deploy command.
const reachesProduction = (text) =>
  Object.values(jobs(text)).some((block) =>
    /production|\$\{\{/i.test(
      /^ {4}["']?environment["']?:(.*(?:\n {6}.*)*)/m.exec(jobConfig(block))?.[1] ?? "",
    ),
  ) ||
  startsProduction(text) ||
  directProductionDeploy(text);

const reaching = workflows.filter(({ text }) => reachesProduction(text));

test("dispatches by filename, display name, options, numeric ID, or variable reach production", () => {
  for (const command of [
    "gh workflow run deploy-production.yml",
    "gh workflow run -R owner/repo deploy-production.yml",
    "gh workflow run --repo owner/repo deploy-production.yml",
    "gh workflow run --ref main deploy-production.yml",
    "gh workflow run -f env=prod deploy-production.yml",
    "gh workflow run --field env=prod --raw-field ref=main deploy-production.yml",
    "gh workflow run -F env=prod -r main --json deploy-production.yml",
    "gh workflow run\n          deploy-production.yml",
    "gh workflow run --repo owner/repo --ref main \\\n          deploy-production.yml",
    'gh workflow run "Deploy production"',
    `gh workflow run -R owner/repo '${productionName}'`,
    "gh workflow run 12345678",
    'gh workflow run "$TARGET"',
    "gh workflow run ${{ inputs.workflow }}",
    "gh api repos/owner/repo/actions/workflows/deploy-production.yml/dispatches",
    "gh api repos/owner/repo/actions/workflows/12345678/dispatches",
    "gh api repos/owner/repo/actions/workflows/$TARGET/dispatches",
    'workflow_id: "deploy-production.yml"',
    "workflow_id: 12345678",
    "workflow_id: targetWorkflow",
  ]) {
    const text = `on: push\njobs:\n  start:\n    steps:\n      - run: ${command}\n`;
    assert.ok(reachesProduction(text), command);
  }
  const directScheduled =
    "on: schedule\njobs:\n  ship:\n    steps:\n      - run: node tools/release/mcp-release.mjs deploy\n";
  assert.ok(reachesProduction(directScheduled), "direct deploy without production environment");
  const quotedJob =
    'on: push\njobs:\n  "deploy":\n    environment: production\n    steps:\n      - run: echo ok\n';
  assert.ok(reachesProduction(quotedJob), "quoted job ID with production environment");
  assert.ok(!reachesProduction("gh workflow run --ref main ci.yml"));
  assert.ok(!reachesProduction("gh workflow run -f foo=bar --field a=b ci.yml"));
  assert.ok(!reachesProduction('workflow_id: "ci.yml"'));
});

function automaticActionsWrite(text) {
  const events = triggers(text);
  if (events.length === 1 && events[0] === "workflow_dispatch") return false;
  if (/(?:^|[ {,])["']?actions["']?: *["']?write\b|permissions: *["']?write-all\b/im.test(text)) {
    return true;
  }
  if (/(?:^|[ {,])["']?permission-actions["']?: *["']?write\b/im.test(text)) return true;
  return Object.values(jobs(text))
    .flatMap(steps)
    .some(
      (step) =>
        /actions\/create-github-app-token@/i.test(step) &&
        !/(?:^|[ {,])["']?permission-actions["']?:\s*["']?(?:none|read)\b/im.test(step),
    );
}

function writePermissions(section, indent) {
  const pad = " ".repeat(indent);
  const scopes = [];
  if (new RegExp(`^${pad}["']?permissions["']?:\\s*["']?write-all\\b`, "im").test(section)) {
    scopes.push("write-all");
  }
  for (const inline of section.matchAll(
    new RegExp(`^${pad}["']?permissions["']?:\\s*\\{([^}]*)\\}`, "gim"),
  )) {
    for (const m of inline[1].matchAll(/["']?([\w-]+)["']?:\s*["']?write\b/gi)) scopes.push(m[1]);
  }
  for (const body of indentedBlocks(section, "permissions", indent)) {
    for (const m of body.matchAll(/^ +["']?([\w-]+)["']?:\s*["']?write\b/gim)) {
      scopes.push(m[1]);
    }
  }
  return scopes;
}

function isAllowedStaleActionsCache(file, text) {
  if (file !== "stale-needs-more-info.yml") return false;
  const code = text.replace(/#.*/g, "");
  if (writePermissions(workflowTop(code), 0).length > 0) return false;
  const jobList = Object.values(jobs(code));
  if (jobList.length === 0) return false;
  const allowedWrites = new Set(["actions", "issues"]);
  return jobList.every((block) => {
    const cfg = jobConfig(block);
    if (/^ {4}["']?uses["']?:/m.test(cfg)) return false;
    if (writePermissions(cfg, 4).some((scope) => !allowedWrites.has(scope.toLowerCase()))) {
      return false;
    }
    const jobSteps = steps(block);
    return (
      jobSteps.length > 0 &&
      jobSteps.every(
        (step) =>
          !/^(?: {8})?["']?run["']?:/m.test(step) &&
          /^(?: {8})?["']?uses["']?: *["']?actions\/stale@[0-9a-f]{40}\b/m.test(step),
      )
    );
  });
}

test("no automatic workflow holds actions: write", () => {
  for (const { file, text } of workflows) {
    if (isAllowedStaleActionsCache(file, text)) continue;
    assert.ok(!automaticActionsWrite(text), file);
  }
  const stale = workflow("stale-needs-more-info.yml");
  assert.ok(isAllowedStaleActionsCache("stale-needs-more-info.yml", stale));
  assert.ok(
    !isAllowedStaleActionsCache(
      "stale-needs-more-info.yml",
      `${stale}\n      - run: gh workflow run deploy-production.yml\n`,
    ),
  );
  assert.ok(
    !isAllowedStaleActionsCache(
      "stale-needs-more-info.yml",
      `${stale}\n  extra:\n    uses: ./.github/workflows/ci.yml\n    permissions:\n      actions: write\n`,
    ),
    "reusable job in stale workflow must not inherit exemption",
  );
  assert.ok(
    !isAllowedStaleActionsCache(
      "stale-needs-more-info.yml",
      stale.replace("issues: write", "issues: write\n      contents: write"),
    ),
    "excess write permissions in stale workflow must not inherit exemption",
  );
});

test("actions write is restricted at workflow and job scope even with a manual trigger", () => {
  const mixed = "on: [push, workflow_dispatch]\n";
  assert.ok(automaticActionsWrite(mixed + "permissions:\n  actions: write\n"));
  const job = "jobs:\n  start:\n    permissions:\n      actions: write\n";
  assert.ok(automaticActionsWrite(mixed + job));
  assert.ok(automaticActionsWrite(mixed + "permissions: write-all\n"));
  const appToken =
    mixed +
    "jobs:\n  start:\n    steps:\n      - uses: actions/create-github-app-token@0000000000000000000000000000000000000000\n        with:\n          permission-actions: write\n";
  assert.ok(automaticActionsWrite(appToken));
  assert.ok(!automaticActionsWrite("on: workflow_dispatch\npermissions: { actions: write }\n"));
});

test("only a manual run starts a workflow that can reach production", () => {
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
  !/^(?: {8})?["']?(?:if|continue-on-error|shell)["']?:/m.test(step);

function hasDefaultsShell(section, indent) {
  const pad = " ".repeat(indent);
  for (const body of indentedBlocks(section, "defaults", indent)) {
    if (/\bshell["']?\s*:/i.test(body)) return true;
  }
  return new RegExp(`^${pad}["']?defaults["']?:[^\\n]*\\bshell["']?\\s*:`, "im").test(section);
}

function githubScriptStatusOnly(step) {
  const script = /^(?: {10})script:(.*(?:\n(?: {12}.*|$))*)/m.exec(step)?.[1] ?? "";
  if (!/\.createCommitStatus\(/.test(script)) return false;
  if (
    /(?:\b(?:child_process|mcp-release|wrangler|createWorkflowDispatch)\b|\b(?:exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|fork|require|fetch)\s*\(|\bimport\s*(?:\(|[\w*{"']))/i.test(
      script,
    )
  ) {
    return false;
  }
  return !secretReference.test(step);
}

function stripBenignWrappers(cmd) {
  let rest = cmd.trim();
  while (true) {
    const envM =
      /^env(?:\s+(?:-u\s+\S+|--unset=\S+|-C\s+\S+|-[i0]|[A-Za-z_]\w*=\S+))*(?:\s+--)?\s+/.exec(
        rest,
      );
    if (envM) {
      rest = rest.slice(envM[0].length);
      continue;
    }
    const niceM = /^nice(?:\s+(?:-n\s*-?\d+|--adjustment=-?\d+|-\d+))*(?:\s+--)?\s+/.exec(rest);
    if (niceM) {
      rest = rest.slice(niceM[0].length);
      continue;
    }
    const timeoutM =
      /^timeout(?:\s+(?:--foreground|--preserve-status|-v|--verbose|-k\s+\S+|--kill-after=\S+|-s\s+\S+|--signal=\S+))*\s+\S+(?:\s+--)?\s+/.exec(
        rest,
      );
    if (timeoutM) {
      rest = rest.slice(timeoutM[0].length);
      continue;
    }
    break;
  }
  return rest;
}

// Inspect the exact operation so unrelated commands containing support keywords cannot exempt themselves.
function supportStep(step) {
  const runMatch = /^(?: {8})?["']?run["']?:\s*(?:[>|][-+]?\n((?: {10}.*\n?)*)|([^\n]*))/m.exec(
    step,
  );
  if (runMatch) {
    const cmd = stripBenignWrappers(runMatch[1] ?? runMatch[2] ?? "");
    if (!cmd || /[\n;&|`$<>]/.test(cmd)) return false;
    return /^node\s+tools\/release\/mcp-release\.mjs\s+(?:rollback|maintenance|clean-?up|status|alert|notify)(?:\s+[\w.:/@=-]+)*$/i.test(
      cmd,
    );
  }
  const usesMatch = /^(?: {8})?["']?uses["']?:\s*([^\n#]+)/m.exec(step);
  if (usesMatch && /^actions\/github-script@[0-9a-f]{40}\s*$/i.test(usesMatch[1].trim())) {
    return githubScriptStatusOnly(step);
  }
  return false;
}

function isDeployStep(step) {
  if (supportStep(step)) return false;
  const op = /^(?: {8})?["']?(?:run|uses)["']?:\s*(?:[>|][-+]?\n((?: {10}.*\n?)*)|([^\n]*))/m.exec(
    step,
  );
  const opText = (op?.[1] ?? op?.[2] ?? "").trim();
  return /\bdeploy\b|cloudflare\/wrangler-action@/i.test(opText) || startsProduction(step);
}

function runsAfterFailure(step) {
  const m = /^(?: {8})?["']?if["']?:\s*(?:[>|][-+]?\n((?: {10}.*\n?)*)|([^\n]*))/m.exec(step);
  if (!m) return false;
  const expr = (m[1] ?? m[2] ?? "").replace(/\s+/g, " ");
  if (/\balways\s*\(\s*\)/i.test(expr)) return true;
  const withoutNegatedFailure = expr.replace(/!\s*failure\s*\(\s*\)/gi, "");
  if (/\bfailure\s*\(\s*\)/i.test(withoutNegatedFailure)) return true;
  if (
    /\bcancelled\s*\(\s*\)/i.test(expr) &&
    !/(?:\bsuccess\s*\(\s*\)|!\s*failure\s*\(\s*\))/i.test(expr)
  ) {
    return true;
  }
  return false;
}

const checkoutWithRef = (step) => checkout(step) && /(?:^ +|[{,] *)["']?ref["']?:/im.test(step);

const rollbackOrMaintenanceWorkflow = (file) =>
  /^(?:rollback|maintenance)(?:[-_.]|\.ya?ml$)|-(?:rollback|maintenance)\.ya?ml$/i.test(file);

const hasAnyDeploy = (text) =>
  Object.values(jobs(text)).some((block) => steps(block).some(isDeployStep)) ||
  startsProduction(text);

function ungatedJobs(text, file = "") {
  const top = workflowTop(text);
  const topShellOverride = hasDefaultsShell(top, 0);
  const allowUngatedSupport = rollbackOrMaintenanceWorkflow(file) && !hasAnyDeploy(text);
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const cfg = jobConfig(block);
      const all = steps(block);
      const gate = all.findIndex(gateStep);
      if (secretReference.test(cfg)) return true;
      if (/^ {4}["']?continue-on-error["']?:/m.test(cfg)) return true;
      if (gate >= 0 && (topShellOverride || hasDefaultsShell(cfg, 4))) return true;
      if (gate >= 0 && all.some(checkoutWithRef)) return true;
      return all.some((step, index) => {
        if (isDeployStep(step) && (gate < 0 || index <= gate)) return true;
        if (secretReference.test(step)) {
          if (gate < 0) return !(allowUngatedSupport && supportStep(step));
          if (index <= gate) return true;
        }
        return runsAfterFailure(step) && !supportStep(step) && (gate >= 0 || isDeployStep(step));
      });
    })
    .map(([name]) => name);
}

test("each workflow reaching production checks its commit before it reads a secret", () => {
  for (const { file, text } of reaching) assert.deepEqual(ungatedJobs(text, file), [], file);
});

test("the release gate must run and stop deployment on failure", () => {
  const text = workflow("deploy-production.yml");
  const run = "        run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `        if: false\n${run}`,
    `        continue-on-error: true\n${run}`,
    `        shell: bash -n {0}\n${run}`,
  ]) {
    assert.notDeepEqual(
      ungatedJobs(text.replace(run, broken), "deploy-production.yml"),
      [],
      broken || "the gate removed",
    );
  }
  const jobShellOverride = text.replace(
    "    steps:\n",
    "    defaults:\n      run:\n        shell: bash -n {0}\n    steps:\n",
  );
  assert.deepEqual(
    ungatedJobs(jobShellOverride, "deploy-production.yml"),
    ["deploy_production"],
    "job-level defaults.run.shell override",
  );
  for (const condition of [
    "always()",
    "${{ always() && github.ref != '' }}",
    ">-\n          always()",
    "failure()",
    "${{ failure() || success() }}",
    "${{ !cancelled() }}",
  ]) {
    const changed = text.replace("id: deploy", `if: ${condition}\n        id: deploy`);
    assert.deepEqual(
      ungatedJobs(changed, "deploy-production.yml"),
      ["deploy_production"],
      condition,
    );
  }
  const otherRef = text.replace("        with:", "        with:\n          ref: main");
  assert.deepEqual(ungatedJobs(otherRef, "deploy-production.yml"), ["deploy_production"]);
  const disguised = text.replace("Deploy production Worker", "Cleanup\n        if: always()");
  assert.deepEqual(ungatedJobs(disguised, "deploy-production.yml"), ["deploy_production"]);
  const status = text.replace(
    "Publish production deploy commit status",
    "$&\n        if: always()",
  );
  assert.deepEqual(ungatedJobs(status, "deploy-production.yml"), []);
  const negatedFailureWithSpace = text.replace(
    "id: deploy",
    "if: ${{ ! failure() && !cancelled() }}\n        id: deploy",
  );
  assert.deepEqual(ungatedJobs(negatedFailureWithSpace, "deploy-production.yml"), []);
  const varsNamedSecrets =
    otherProduction +
    "    env:\n      FLAG: ${{ vars.SECRETS }}\n" +
    "    steps:\n      - name: Gate\n        run: bash .github/scripts/release-gate.sh\n";
  assert.deepEqual(ungatedJobs(varsNamedSecrets, "deploy-production.yml"), []);
  const ungatedSupportOnDeploy =
    otherProduction +
    "    steps:\n      - if: always()\n" +
    tokenEnv +
    "        run: node tools/release/mcp-release.mjs alert\n";
  assert.deepEqual(ungatedJobs(ungatedSupportOnDeploy, "deploy-production.yml"), ["other"]);
});

const otherProduction = "on: workflow_dispatch\njobs:\n  other:\n    environment: production\n";
const tokenEnv = "        env:\n          TOKEN: ${{ secrets.TOKEN }}\n";

test("another production workflow cannot consume secrets before the gate", () => {
  for (const secret of [
    "secrets.TOKEN",
    "secrets['TOKEN']",
    'secrets["TOKEN"]',
    "toJSON(secrets)",
  ]) {
    const text =
      otherProduction +
      "    steps:\n      - name: Deploy\n" +
      tokenEnv.replace("secrets.TOKEN", secret) +
      "        run: deploy\n";
    assert.ok(reachesProduction(text));
    assert.deepEqual(ungatedJobs(text, "deploy-alt.yml"), ["other"], secret);
  }
  const jobSecret =
    otherProduction +
    "    env:\n      TOKEN: ${{ secrets.TOKEN }}\n" +
    "    steps:\n      - name: Gate\n        run: bash .github/scripts/release-gate.sh\n";
  assert.deepEqual(ungatedJobs(jobSecret, "deploy-alt.yml"), ["other"]);
  const trailingJobSecret =
    otherProduction +
    "    steps:\n      - name: Gate\n        run: bash .github/scripts/release-gate.sh\n      - run: echo ok\n" +
    "    env:\n      TOKEN: ${{ secrets.TOKEN }}\n";
  assert.deepEqual(ungatedJobs(trailingJobSecret, "deploy-alt.yml"), ["other"]);
  const oidcDeploy =
    otherProduction +
    "    permissions:\n      id-token: write\n" +
    "    steps:\n      - name: Deploy\n        run: node tools/release/mcp-release.mjs deploy\n";
  assert.deepEqual(ungatedJobs(oidcDeploy, "deploy-oidc.yml"), ["other"]);
});

test("production recovery and reporting may run even after failure", () => {
  for (const operation of ["rollback", "maintenance", "cleanup", "clean-up", "status", "alert"]) {
    const gated =
      otherProduction +
      "    steps:\n      - name: Gate\n        run: bash .github/scripts/release-gate.sh\n      - if: always()\n" +
      tokenEnv +
      `        run: node tools/release/mcp-release.mjs ${operation}\n`;
    assert.ok(reachesProduction(gated));
    assert.deepEqual(ungatedJobs(gated, "deploy-production.yml"), [], operation);

    const standalone =
      otherProduction +
      "    steps:\n      - if: always()\n" +
      tokenEnv +
      `        run: node tools/release/mcp-release.mjs ${operation}\n`;
    assert.deepEqual(ungatedJobs(standalone, "rollback-production.yml"), [], operation);
    assert.deepEqual(ungatedJobs(standalone, "deploy-alt.yml"), ["other"], operation);
  }
  const keywordAbuse =
    otherProduction +
    "    steps:\n      - if: always()\n" +
    tokenEnv +
    "        run: curl -s https://example.com/status\n";
  assert.deepEqual(ungatedJobs(keywordAbuse, "rollback-production.yml"), ["other"]);
  const mixedRollbackWithDeployJob =
    otherProduction +
    "    steps:\n      - if: always()\n" +
    tokenEnv +
    "        run: node tools/release/mcp-release.mjs alert\n" +
    "  ship:\n    environment: production\n    steps:\n" +
    "      - name: Gate\n        run: bash .github/scripts/release-gate.sh\n" +
    "      - run: node tools/release/mcp-release.mjs deploy\n";
  assert.deepEqual(ungatedJobs(mixedRollbackWithDeployJob, "rollback-production.yml"), ["other"]);
  const disguisedScript =
    otherProduction +
    "    steps:\n" +
    "      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd\n" +
    tokenEnv +
    "        with:\n" +
    "          script: |\n" +
    '            const { execFileSync } = require("node:child_process");\n' +
    '            execFileSync("node", ["tools/release/mcp-release.mjs", "deploy"]);\n' +
    "            await github.rest.repos.createCommitStatus({ state: 'success' });\n";
  assert.deepEqual(ungatedJobs(disguisedScript, "rollback-production.yml"), ["other"]);
  const statusWithFetchWord =
    otherProduction +
    "    steps:\n" +
    "      - name: Gate\n" +
    "        run: bash .github/scripts/release-gate.sh\n" +
    "      - if: always()\n" +
    "        uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd\n" +
    "        with:\n" +
    "          script: |\n" +
    '            await github.rest.repos.createCommitStatus({ state: "success", description: "Cleanup complete before next fetch" });\n';
  assert.deepEqual(ungatedJobs(statusWithFetchWord, "deploy-production.yml"), []);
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
