// Gatekeeper tests use mocked capabilities and do not publish to GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { createGatekeeper } from "../src/agents/gatekeeper.js";

const requiredChecks = ["unit", "integration"];
const proposal = {
  taskId: "task-1",
  workspacePath: "C:/trusted/worktrees/task-1",
  repository: "org/repo",
  branch: "nightbench/task-1",
  baseBranch: "main",
  title: "Implement task",
  body: "Automated proposal",
  change: { files: [{ path: "src/a.js", patch: "+x" }] },
};
const passedInspection = { status: "pass", pass: true, findings: [] };

function adapters({ branchExists = false, existingPr = null, checks = requiredChecks.map((name) => ({ name, status: "passed" })),
  qualityGate = { status: "PASSED", verified: true }, checksRetry = null, qualityRetry = null,
  publishResult = null } = {}) {
  const calls = [];
  const github = {
    async getBranch(input) { calls.push(["getBranch", input]); return { exists: branchExists }; },
    async findPullRequest(input) { calls.push(["findPullRequest", input]); return existingPr ?? { exists: false }; },
    async createBranch(input) { calls.push(["createBranch", input]); },
    async pushBranch(input) {
      calls.push(["pushBranch", input]);
      return publishResult ?? {
        published: true,
        branch: input.branch,
        commitSha: "a".repeat(40),
      };
    },
    async createPullRequest(input) { calls.push(["createPullRequest", input]); return { id: 4, url: "pr/4" }; },
    async waitForRequiredChecks(input) { calls.push(["waitForRequiredChecks", input]); return checks; },
    ...(checksRetry ? { async retryChecks(input) { calls.push(["retryChecks", input]); } } : {}),
  };
  const sonar = {
    async waitForQualityGate(input) { calls.push(["waitForQualityGate", input]); return qualityGate; },
    ...(qualityRetry ? { async retryQualityGate(input) { calls.push(["retryQualityGate", input]); } } : {}),
  };
  const inspector = { async inspect(change, evidence) {
    calls.push(["inspect", change, evidence]);
    return passedInspection;
  } };
  return { calls, gatekeeper: createGatekeeper({ github, sonarqube: sonar, inspector, requiredChecks }) };
}

test("rejects proposals without an Inspector-produced approval", async () => {
  const { calls } = adapters();
  const bad = createGatekeeper({ github: {}, sonarqube: {}, inspector: { inspect: () => ({ pass: true }) } });
  const result = await bad.submit(proposal, {});
  assert.equal(result.reason, "inspector_approval_required");
  assert.equal(result.decision, null);
  assert.equal(calls.length, 0);
});

test("checks existing branch and PR before creating anything, and never duplicates a PR", async () => {
  const existingPr = { exists: true, pullRequest: { id: 9 } };
  const { gatekeeper, calls } = adapters({ branchExists: true, existingPr });
  const result = await gatekeeper.submit(proposal, { tests: [] });
  assert.equal(result.status, "approved_for_human_review");
  assert.equal(result.pullRequest.id, 9);
  assert.deepEqual(calls.slice(1, 3).map(([name]) => name), ["getBranch", "findPullRequest"]);
  assert.equal(calls.some(([name]) => ["createBranch", "pushBranch", "createPullRequest"].includes(name)), false);
  assert.equal(calls.some(([name]) => name === "merge" || name === "forcePush"), false);
});

test("creates a missing branch and PR once and approves only verified PASSED gate with passing checks", async () => {
  const { gatekeeper, calls } = adapters();
  const result = await gatekeeper.submit(proposal, {});
  assert.equal(result.decision, "approved_for_human_review");
  assert.deepEqual(calls.slice(1, 5).map(([name]) => name), ["getBranch", "findPullRequest", "createBranch", "pushBranch"]);
  const push = calls.find(([name]) => name === "pushBranch")[1];
  assert.equal(push.baseRef, proposal.baseBranch);
  assert.deepEqual(push.inspection, passedInspection);
  assert.equal(calls.filter(([name]) => name === "createPullRequest").length, 1);
  assert.equal(calls.some(([name]) => name === "merge" || name === "forcePush"), false);
});

test("validates an existing task branch through the publisher before opening a PR", async () => {
  const { gatekeeper, calls } = adapters({ branchExists: true });
  const result = await gatekeeper.submit(proposal, {});
  assert.equal(result.status, "approved_for_human_review");
  assert.equal(calls.some(([name]) => name === "createBranch"), false);
  assert.equal(calls.filter(([name]) => name === "pushBranch").length, 1);
});

test("does not create a PR when the publisher does not verify its commit", async () => {
  const { gatekeeper, calls } = adapters({
    publishResult: { published: false },
  });
  const result = await gatekeeper.submit(proposal, {});
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "github_submission_failed");
  assert.equal(calls.some(([name]) => name === "createPullRequest"), false);
});

test("failed, pending, and unknown SonarQube results never pass", async (t) => {
  for (const qualityGate of [{ status: "FAILED", verified: true }, { status: "PENDING", verified: true },
    { status: "PASSED", verified: false }, null]) {
    await t.test(JSON.stringify(qualityGate), async () => {
      const { gatekeeper } = adapters({ qualityGate });
      const result = await gatekeeper.submit(proposal, {});
      assert.notEqual(result.status, "approved_for_human_review");
      assert.equal(result.decision, null);
    });
  }
});

test("allows at most one retry and records its reason", async () => {
  const { calls, gatekeeper } = adapters({ checks: [{ name: "unit", status: "failed" }], checksRetry: true });
  const result = await gatekeeper.submit(proposal, {});
  assert.equal(result.retry.attempted, true);
  assert.equal(result.retry.reason, "required_checks_failed");
  assert.equal(calls.filter(([name]) => name === "retryChecks").length, 1);
  assert.equal(calls.filter(([name]) => name === "retryQualityGate").length, 0);
  assert.notEqual(result.decision, "approved_for_human_review");
});

test("does not merge, force-push, or push directly to main", async () => {
  const { gatekeeper, calls } = adapters();
  await gatekeeper.submit(proposal, {});
  assert.equal(calls.some(([name, input]) => name === "merge" || name === "forcePush" ||
    (name === "pushBranch" && input.branch === "main")), false);
  const unsafe = await gatekeeper.submit({ ...proposal, branch: "main" }, {});
  assert.equal(unsafe.status, "rejected");
});
test("rejects proposals without trusted workspace identity", async () => {
  const { gatekeeper, calls } = adapters();

  const missingTask = await gatekeeper.submit(
    { ...proposal, taskId: undefined }, {}
  );
  const missingWorkspace = await gatekeeper.submit(
    { ...proposal, workspacePath: undefined }, {}
  );

  assert.equal(missingTask.status, "rejected");
  assert.equal(missingWorkspace.status, "rejected");
  assert.equal(calls.length, 0);
});

test("authorizes advisory issue triage only after independent Inspector approval", async () => {
  const calls = [];
  const inspector = {
    inspect: async () => passedInspection,
    inspectTriage: async (task, triage) => {
      calls.push(["inspectTriage", task, triage]);
      return triage.issue.number === 4
        ? passedInspection
        : { status: "reject", pass: false, findings: [] };
    },
  };
  const gatekeeper = createGatekeeper({ inspector });
  const task = { taskId: "issue-123", jobType: "github_issue_triage", repository: "acme/app" };
  const triage = { status: "triaged", issue: { taskId: "issue-123", repository: "acme/app", number: 4, summary: "Bug", recommendation: "Reproduce" } };

  const allowed = await gatekeeper.authorizeTriage({ task, triage }, {});
  assert.equal(allowed.status, "authorized_advisory");

  const rejected = await gatekeeper.authorizeTriage({
    task,
    triage: { status: "triaged", issue: { ...triage.issue, number: 0 } },
  }, {});
  assert.equal(rejected.reason, "triage_inspector_approval_required");
});