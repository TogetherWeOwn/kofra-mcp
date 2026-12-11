const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const workflow = readFileSync(join(__dirname, "..", "workflows", "issue-vouch.yml"), "utf8");
const script = /^( +)script: \|\n((?:\1 .*\n|\n)*)/m.exec(workflow)[2];
const AsyncFunction = (async () => {}).constructor;
const labelIssues = new AsyncFunction("github", "context", "core", script);

const VOUCHED = ["github:friend", "-github:mallory spam", "github:both", "-github:both spam"];

function issue(number, login, labels = []) {
  return {
    number,
    user: { login, type: "User" },
    author_association: "NONE",
    labels: labels.map((name) => ({ name })),
  };
}

async function run({ eventName = "issues", action, sender, issues }) {
  const writes = [];
  const github = {
    paginate: async () => issues,
    rest: {
      repos: {
        getContent: async () => ({
          data: { content: Buffer.from(VOUCHED.join("\n")).toString("base64") },
        }),
      },
      issues: {
        listForRepo() {},
        addLabels: async (p) => writes.push(`label #${p.issue_number} ${p.labels}`),
        removeLabel: async (p) => writes.push(`unlabel #${p.issue_number} ${p.name}`),
        createComment: async (p) => writes.push(`comment #${p.issue_number}`),
        update: async (p) => writes.push(`${p.state} #${p.issue_number}`),
      },
    },
  };
  const payload = { action, sender: { login: sender }, issue: issues[0] };
  const context = {
    eventName,
    payload: { ...payload, repository: { default_branch: "main" } },
    repo: { owner: "acme", repo: "widgets" },
  };
  await labelIssues(github, context, { info() {} });
  return writes;
}

test("a sweep labels listed authors only and closes nothing", async () => {
  const issues = [issue(1, "friend"), issue(2, "mallory"), issue(3, "newcomer")];
  assert.deepEqual(await run({ eventName: "push", sender: "maintainer", issues }), [
    "label #1 vouch:trusted",
    "label #2 vouch:denounced",
  ]);
});

test("a denounced author's issue is closed when opened, but not when a maintainer reopens it", async () => {
  assert.deepEqual(
    await run({ action: "opened", sender: "mallory", issues: [issue(4, "mallory")] }),
    ["label #4 vouch:denounced", "comment #4", "closed #4"],
  );
  const labeled = [issue(4, "mallory", ["vouch:denounced"])];
  assert.deepEqual(await run({ action: "reopened", sender: "maintainer", issues: labeled }), []);
  assert.deepEqual(await run({ action: "reopened", sender: "Mallory", issues: labeled }), [
    "comment #4",
    "closed #4",
  ]);
});

test("an author listed both vouched and denounced is never closed", async () => {
  const writes = await run({ action: "opened", sender: "both", issues: [issue(5, "both")] });
  assert.deepEqual(
    writes.filter((write) => !write.startsWith("label")),
    [],
  );
});
