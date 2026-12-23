import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createOrchestrator } from "../src/core/orchestrator.js";
import { createPlanner } from "../src/agents/planner.js";
import { createInspector } from "../src/agents/inspector.js";
import { createGatekeeper } from "../src/agents/gatekeeper.js";
import { createReporter } from "../src/agents/reporter.js";

const task = { taskId: "failing-test-1", jobType: "failing_test_fixer", repositoryPath: "/trusted/repo",
  path: "tests/sample.test.js", reason: "configured_test_failed" };
const workspacePath = "/trusted/worktrees/task-one";

async function fixture(run, { files = [{ path: "tests/sample.test.js", status: "modified", patch: "+const fixed = true;" }],
  tests = [{ executable: "unit", status: "passed", exitCode: 0 }], proof = "proven", maxChangedFiles = 2, mutateAfterInspection = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightbench-job1-"));
  const order = [];
  const job1 = {
    maxChangedFiles,
    findWork: async () => ({ status: "ready", tasks: [task] }),
    doWork: async () => ({ taskId: task.taskId, status: "staged", branch: "nightbench/failing-test-1-id", workspacePath, tests }),
    proveStages: async () => { order.push("prove"); return { status: proof }; },
    getStructuredChange: async () => ({ files }),
    assertChangeUnchanged: async () => { if (mutateAfterInspection) throw new Error("worktree changed after Inspector snapshot"); },
    cleanupWorkspace: async () => { order.push("cleanup"); throw new Error("dirty worktree retained"); },
  };
  const policyInspector = createInspector({ allowedPaths: ["tests", "src"], requiredTests: ["unit"], maxChangedFiles: 10 });
  const inspector = { inspect: (...args) => { order.push("inspector"); return policyInspector.inspect(...args); } };
  const github = {
    getBranch: async () => ({ exists: false }), findPullRequest: async () => ({ exists: false }),
    createBranch: async () => { order.push("gatekeeper"); },
    pushBranch: async ({ branch }) => ({ published: true, branch, commitSha: "a".repeat(40) }),
    createPullRequest: async () => ({ id: 1 }), waitForRequiredChecks: async () => [{ name: "unit", status: "passed" }],
  };
  const gatekeeper = createGatekeeper({ github, sonarqube: { waitForQualityGate: async () => ({ status: "PASSED", verified: true }) }, inspector, requiredChecks: ["unit"] });
  const components = {
    planner: createPlanner({ allowedRepositories: [], enabledJobTypes: [], maxTasksPerRun: 5, allowedTaskPaths: ["tests"] }),
    worker: { run: async () => assert.fail("Job 1 must not use the general worker") }, inspector, gatekeeper,
    reporter: createReporter({ outputDirectory: path.join(directory, "reports") }),
    capabilities: { job1 },
    executeTask: async ({ taskId, epochId, steps }) => {
      const priorResults = {};
      for (const step of steps) {
        try { priorResults[step.stepId] = (await step.handler({ priorResults })).result; }
        catch (error) { return { status: "failed", taskId, epochId, steps: Object.entries(priorResults).map(([stepId, result]) => ({ stepId, result })) }; }
      }
      return { status: "succeeded", taskId, epochId, steps: Object.entries(priorResults).map(([stepId, result]) => ({ stepId, result })) };
    },
  };
  try { await run({ orchestrator: createOrchestrator(components), order }); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const options = { runId: "job1-run", candidates: [], baseBranch: "main", title: "Fix failing test", body: "Review proposal" };

test("Job 1 runs through staged proof, Inspector, Gatekeeper, and Reporter", async () => {
  await fixture(async ({ orchestrator, order }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "completed");
    assert.equal(result.tasks[0].gatekeeper.decision, "approved_for_human_review");
    assert.ok(result.report.htmlPath);
    assert.ok(order.indexOf("prove") < order.indexOf("inspector"));
    assert.ok(order.indexOf("inspector") < order.indexOf("gatekeeper"));
    assert.ok(order.filter((item) => item === "prove").length >= 2);
  });
});

test("Job 1 Inspector rejection and configured changed-file excess prevent Gatekeeper", async () => {
  await fixture(async ({ orchestrator, order }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "rejected");
    assert.ok(result.tasks[0].inspection.findings.some((item) => item.reason === "warnings_suppressed"));
    assert.equal(order.includes("gatekeeper"), false);
  }, { files: [{ path: "tests/sample.test.js", patch: "+// eslint-disable-line" }] });
  await fixture(async ({ orchestrator, order }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "rejected");
    assert.equal(result.tasks[0].workspacePath, workspacePath);
    assert.ok(result.tasks[0].inspection.findings.some((item) => item.reason === "changed_file_limit_exceeded"));
    assert.equal(order.includes("gatekeeper"), false);
  }, { files: [{ path: "tests/a.test.js", patch: "+a" }, { path: "tests/b.test.js", patch: "+b" }], maxChangedFiles: 1 });
});

test("worktree mutation after Inspector snapshot is rejected before Gatekeeper", async () => {
  await fixture(async ({ orchestrator, order }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "failed");
    assert.equal(order.includes("gatekeeper"), false);
  }, { mutateAfterInspection: true });
});

test("missing evidence is rejected by Inspector, and failed proof retains the worktree path", async () => {
  await fixture(async ({ orchestrator }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "rejected");
    assert.ok(result.tasks[0].inspection.findings.some((item) => item.reason === "required_test_evidence_missing_or_failed"));
  }, { tests: [] });
  await fixture(async ({ orchestrator, order }) => {
    const result = await orchestrator.run(options);
    assert.equal(result.status, "failed");
    assert.equal(result.tasks[0].workspacePath, workspacePath);
    assert.deepEqual(result.tasks[0].cleanup, { status: "retained", path: workspacePath, reason: "cleanup_refused_to_discard_work" });
    assert.equal(order.includes("gatekeeper"), false);
  }, { proof: "failed" });
});
