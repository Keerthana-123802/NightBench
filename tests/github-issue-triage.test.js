import assert from "node:assert/strict";
import test from "node:test";
import { createGithubIssueTriage } from "../src/jobs/github-issue-triage.js";

const issue = (overrides = {}) => ({ number: 9, title: "Crash on startup", body: "Critical regression affects all users.",
  html_url: "https://github.com/acme/app/issues/9", labels: [{ name: "bug" }], state: "open", ...overrides });

function triager(listIssues = async () => [issue()]) {
  return createGithubIssueTriage({ repositories: ["acme/app"], github: { listIssues } });
}

test("classifies issues and returns actionable, bounded summaries", async () => {
  const result = await triager().findWork();
  assert.equal(result.status, "ready");
  assert.equal(result.tasks[0].jobType, "github_issue_triage");
  assert.equal(result.tasks[0].type, "bug");
  assert.equal(result.tasks[0].priority, "P0");
  assert.equal(result.tasks[0].severity, "critical");
  assert.match(result.tasks[0].summary, /Crash on startup/);
  assert.match(result.tasks[0].recommendation, /security\/on-call owner/);
  assert.equal(triager().triage(result.tasks[0]).status, "triaged");
});

test("ignores malformed issues and pull requests and deduplicates repeated issue numbers", async () => {
  const result = await triager(async () => [issue(), issue(), issue({ number: 10, title: " " }), issue({ number: 11, pull_request: {} }), null]).findWork();
  assert.equal(result.tasks.length, 1);
});

test("returns a stable issue task id and rejects tampered issue task records", async () => {
  const result = await triager().findWork();
  assert.equal((await triager().findWork()).tasks[0].taskId, result.tasks[0].taskId);
  assert.equal(triager().triage({ ...result.tasks[0], repository: "evil/repo" }).reason, "invalid_or_unapproved_issue");
  assert.equal(triager().triage({ ...result.tasks[0], url: `${result.tasks[0].url}/malicious` }).reason,
    "invalid_or_unapproved_issue");
  assert.equal(triager().triage({ ...result.tasks[0], taskId: "issue-forged" }).reason, "invalid_or_unapproved_issue");
});

test("matches low priority as a whole word and preserves higher priority signals", async (t) => {
  const cases = [
    { name: "allow does not imply low priority", body: "allow empty credentials", priority: "P2", severity: "normal" },
    { name: "low priority remains P3", body: "This is low priority.", priority: "P3", severity: "normal" },
    { name: "urgent remains P1", body: "This is urgent.", priority: "P1", severity: "normal" },
    { name: "critical remains P0", body: "This is critical.", priority: "P0", severity: "critical" },
    { name: "high severity remains severity-only", body: "This is high severity.", priority: "P2", severity: "high" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const result = await triager(async () => [issue({ title: "Login validation", body: scenario.body, labels: [] })]).findWork();
      assert.equal(result.tasks[0].priority, scenario.priority);
      assert.equal(result.tasks[0].severity, scenario.severity);
    });
  }
});

test("prioritizes security classification and supports label objects during direct triage", async () => {
  const result = await triager(async () => [issue({ title: "Bug: vulnerability", body: "Potential exploit", labels: [{ name: "security" }] })]).findWork();
  assert.equal(result.tasks[0].type, "security");
  const triaged = triager().triage({ ...result.tasks[0], labels: [{ name: "P1" }] });
  assert.equal(triaged.issue.priority, "P1");
});

test("fails closed on retrieval errors or invalid integration responses", async () => {
  assert.deepEqual(await triager(async () => { throw new Error("secret-token must not leak"); }).findWork(),
    { status: "failed", reason: "github_issue_retrieval_failed", tasks: [] });
  assert.equal((await triager(async () => ({})).findWork()).reason, "invalid_github_issue_response");
});

test("validates trusted configuration", () => {
  assert.throws(() => createGithubIssueTriage({ repositories: ["../bad"], github: { listIssues() {} } }), /repositories/);
  assert.throws(() => createGithubIssueTriage({ repositories: ["acme/app"], github: {} }), /listIssues/);
});
