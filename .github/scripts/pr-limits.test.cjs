const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { afterEach, beforeEach, mock, test } = require("node:test");
const { enforceOpenLimit, parseExemptions, sweep } = require("./pr-limits.cjs");

process.chdir(join(__dirname, "..", ".."));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-11T05:23:00Z");
const clock = { now: NOW };
const context = { repo: { owner: "acme", repo: "widgets" } };
const core = { info() {}, notice() {}, warning() {} };
const badGateway = () => Object.assign(new Error("Bad Gateway"), { status: 502 });

beforeEach(() => {
  clock.now = NOW;
  mock.method(Date, "now", () => clock.now);
  mock.method(globalThis, "setTimeout", (resolve) => resolve());
});
afterEach(() => mock.restoreAll());

function pr(number, { labels = [], mergeable = "MERGEABLE", idle = 0, labeled = {} } = {}) {
  return {
    number,
    mergeable,
    baseRefName: "main",
    updatedAt: new Date(NOW - idle).toISOString(),
    author: { login: "newcomer" },
    labels: { nodes: labels.map((name) => ({ name })) },
    timelineItems: {
      nodes: Object.entries(labeled).map(([name, age]) => ({
        createdAt: new Date(NOW - age).toISOString(),
        label: { name },
      })),
    },
  };
}

function fakeGitHub({ prs = [], changed = {}, search = [], failReads = 0, failWrite } = {}) {
  const writes = [];
  const rechecked = [];
  const write = (describe) => async (params) => {
    const entry = describe(params);
    writes.push(entry);
    if (failWrite && entry.startsWith(failWrite)) throw badGateway();
    return { data: {} };
  };
  const github = {
    async graphql(_query, variables) {
      if (failReads > 0) {
        failReads -= 1;
        throw badGateway();
      }
      if (variables.q) return { search: { nodes: search.map((number) => ({ number })) } };
      if (variables.number === undefined) {
        return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: prs } } };
      }
      rechecked.push(variables.number);
      const listed = prs.find((p) => p.number === variables.number);
      return {
        repository: { pullRequest: { state: "OPEN", ...listed, ...changed[listed.number] } },
      };
    },
    rest: {
      issues: {
        createComment: write(({ issue_number }) => `comment #${issue_number}`),
        addLabels: write(({ issue_number, labels }) => `label #${issue_number} ${labels}`),
        removeLabel: write(({ issue_number, name }) => `unlabel #${issue_number} ${name}`),
      },
      pulls: { update: write(({ pull_number, state }) => `${state} #${pull_number}`) },
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "read" } }) },
    },
  };
  return { github, writes, rechecked };
}

const unvouched = "vouch:unvouched";
const rebase = "needs-rebase";
const closing = "triage:closing";
const prNumber = (write) => Number(/#(\d+)/.exec(write)[1]);
const byPr = (writes) => writes.toSorted((a, b) => prNumber(a) - prNumber(b));
const windows = () => [
  pr(1, { labels: [unvouched], mergeable: "CONFLICTING" }),
  pr(2, { labels: [unvouched, rebase] }),
  pr(3, { labels: [closing], idle: 10 * HOUR, labeled: { [closing]: 80 * HOUR } }),
  pr(4, { labels: [closing], idle: 73 * HOUR, labeled: { [closing]: 73 * HOUR } }),
  pr(5, { labels: [unvouched, rebase], mergeable: "CONFLICTING", idle: 8 * DAY }),
  pr(6, {
    labels: [unvouched, rebase],
    mergeable: "CONFLICTING",
    idle: 3 * DAY,
    labeled: { [rebase]: 10 * DAY },
  }),
];

test("a sweep writes nothing in a dry run, and when enforcing acts on each window", async () => {
  const dry = fakeGitHub({ prs: windows() });
  await sweep({ github: dry.github, context, core, dryRun: true });
  assert.deepEqual(dry.writes, []);

  const enforced = fakeGitHub({ prs: windows() });
  await sweep({ github: enforced.github, context, core, dryRun: false });
  assert.deepEqual(byPr(enforced.writes), [
    "comment #1",
    `label #1 ${rebase}`,
    `unlabel #2 ${rebase}`,
    `unlabel #3 ${closing}`,
    "comment #4",
    "closed #4",
    `unlabel #4 ${closing}`,
    "comment #5",
    "closed #5",
    `unlabel #5 ${rebase}`,
  ]);
});

test("a close is dropped when the PR changed after the list was read", async () => {
  const { github, writes } = fakeGitHub({
    prs: [
      pr(4, { labels: [closing], idle: 73 * HOUR, labeled: { [closing]: 73 * HOUR } }),
      pr(5, { labels: [unvouched, rebase], mergeable: "CONFLICTING", idle: 8 * DAY }),
      pr(7, { labels: [closing], idle: 73 * HOUR, labeled: { [closing]: 73 * HOUR } }),
    ],
    changed: {
      4: { state: "MERGED" },
      5: { mergeable: "UNKNOWN" },
      7: { updatedAt: new Date(NOW - HOUR).toISOString() },
    },
  });
  await sweep({ github, context, core, dryRun: false });
  assert.deepEqual(writes, []);
});

test("a rebase request is posted before the label, and a failed write is not repeated", async () => {
  const { github, writes } = fakeGitHub({
    prs: [pr(1, { labels: [unvouched], mergeable: "CONFLICTING" })],
    failWrite: "comment",
  });
  await assert.rejects(sweep({ github, context, core, dryRun: false }), { status: 502 });
  assert.deepEqual(writes, ["comment #1"]);
});

test("a read that GitHub answers with a 502 is retried", async () => {
  const { github, writes } = fakeGitHub({
    prs: [pr(1, { labels: [unvouched], mergeable: "CONFLICTING" })],
    failReads: 1,
  });
  await sweep({ github, context, core, dryRun: false });
  assert.deepEqual(writes, ["comment #1", `label #1 ${rebase}`]);
});

const backlog = (total) =>
  Array.from({ length: total }, (_, i) =>
    pr(i + 1, { labels: [unvouched, rebase], mergeable: "CONFLICTING", idle: 8 * DAY }),
  );

async function rechecksOnDay(day, prs) {
  clock.now = NOW + day * DAY;
  const changed = Object.fromEntries(prs.map((p) => [p.number, { mergeable: "UNKNOWN" }]));
  const { github, rechecked } = fakeGitHub({ prs, changed });
  await sweep({ github, context, core, dryRun: false });
  return rechecked;
}

test("rechecks are capped per run, and the next run starts where the cap stopped", async () => {
  const cap = (await rechecksOnDay(0, backlog(1000))).length;
  assert.ok(cap < 1000, "every PR was rechecked in one run");
  const prs = backlog(2 * cap);
  const seen = new Set([...(await rechecksOnDay(0, prs)), ...(await rechecksOnDay(1, prs))]);
  assert.equal(seen.size, 2 * cap);
});

async function openPr(number, dryRun = false) {
  const fake = fakeGitHub({ search: [10, 11, 13, 14] });
  const payload = {
    action: "opened",
    sender: { login: "newcomer" },
    pull_request: { number, labels: [], user: { login: "newcomer", type: "User" } },
  };
  await enforceOpenLimit({ github: fake.github, context: { ...context, payload }, core, dryRun });
  return fake.writes;
}

test("of two PRs opened together, only the one opened second counts the other", async () => {
  assert.deepEqual(await openPr(13), []);
  assert.deepEqual(await openPr(14), ["comment #14", "closed #14"]);
  assert.deepEqual(await openPr(14, true), []);
});

test("the exemption list accepts only unique GitHub logins, ignoring case", () => {
  const longest = "a".repeat(39);
  assert.deepEqual(
    parseExemptions(`# team\n\ngithub:One-2\ngithub:${longest}\n`),
    new Set(["one-2", longest]),
  );
  assert.throws(() => parseExemptions(""));
  assert.throws(() => parseExemptions("# Syntax: github:username\n"));
  assert.throws(() => parseExemptions("github:friend\nnot a login\n"));
  assert.throws(() => parseExemptions("github:Friend\ngithub:friend"));
  assert.throws(() => parseExemptions("github:friend # comment"));
  assert.throws(() => parseExemptions("-github:friend"));
  assert.throws(() => parseExemptions("github:two--hyphens"));
  assert.throws(() => parseExemptions(`github:${longest}a`));
});

test("pr-limits.yml runs every step dry unless PR_LIMITS_ENFORCE is true", () => {
  const steps = readFileSync(".github/workflows/pr-limits.yml", "utf8")
    .split(/^ {6}- /m)
    .filter((step) => step.includes("pr-limits.cjs"));
  assert.ok(steps.length > 0);
  for (const step of steps) {
    assert.match(step, /DRY_RUN: \$\{\{ vars\.PR_LIMITS_ENFORCE != 'true' (?:\}\}|\|\|)/);
    assert.match(step, /dryRun: process\.env\.DRY_RUN === "true"/);
  }
});
