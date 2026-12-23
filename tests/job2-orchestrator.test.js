import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOrchestrator } from "../src/core/orchestrator.js";
import { executeTask as runDurableTask } from "../src/core/runner.js";

const task = { taskId: "issue-123", jobType: "github_issue_triage", repository: "acme/app", number: 4, title: "Bug",
  body: "Crash", url: "https://github.com/acme/app/issues/4", type: "bug", priority: "P1", severity: "high",
  summary: "Bug: Crash", recommendation: "Reproduce" };
function setup({ findWork = async () => ({ status: "ready", tasks: [task] }), triage = async (item) => ({ status: "triaged", issue: item }),
  inspectorOverride,
  gatekeeperOverride,
  executeTask = async ({ steps }) => {
    const priorResults = {};
    const records = [];
    for (const step of steps) {
      const { result } = await step.handler({ priorResults });
      priorResults[step.stepId] = result;
      records.push({ stepId: step.stepId, result });
    }
    return { status: "succeeded", steps: records };
  }, dataDirectory } = {}) {
  return createOrchestrator({ planner: { plan: () => ({ selected: [], rejected: [] }) }, worker: { run: async () => assert.fail() },
    inspector: inspectorOverride ?? {
      inspect: async () => assert.fail(),
      inspectTriage: async (selectedTask, selectedTriage) => {
        assert.equal(selectedTask.taskId, selectedTriage.issue.taskId);
        return { status: "pass", pass: true, findings: [] };
      },
    },
    gatekeeper: gatekeeperOverride ?? {
      submit: async () => assert.fail(),
      authorizeTriage: async ({ task: selectedTask, triage, inspection }) => {
        assert.equal(selectedTask.taskId, triage.issue.taskId);
        assert.equal(inspection.pass, true);
        return { status: "authorized_advisory", decision: "authorized_advisory", reason: "triage_inspector_and_gatekeeper_approved" };
      },
    },
    reporter: { generate: async () => ({ summary: { completed: 1 } }) }, executeTask, dataDirectory,
    capabilities: { job2: { findWork, triage } } });
}
const options = { runId: "job2-run", candidates: [], baseBranch: "main", title: "Triage", body: "" };

test("routes Job 2 retrieval and triage through separate durable Omega epochs", async () => {
  const calls = [];
  const orchestrator = setup({ executeTask: async ({ taskId, epochId, steps }) => {
    calls.push({ taskId, epochId, input: steps[0].input, key: steps[0].idempotencyKey });
    const priorResults = {};
    const records = [];
    for (const step of steps) {
      const { result } = await step.handler({ priorResults });
      priorResults[step.stepId] = result;
      records.push({ stepId: step.stepId, result });
    }
    return { status: "succeeded", steps: records };
  } });
  const result = await orchestrator.run(options);
  assert.equal(result.status, "completed");
  assert.equal(result.tasks[0].triage.status, "triaged");
  assert.deepEqual(calls.map(({ epochId }) => epochId), ["plan", "job2-discovery", "job2-run", "report"]);
  assert.match(calls[2].key, /job2-triage$/);
});

test("replays stored discovery and triage without repeating capabilities", async () => {
  const records = new Map();
  let fetchCount = 0;
  let triageCount = 0;
  const executeTask = async ({ taskId, epochId, steps }) => {
    const key = `${taskId}:${epochId}`;
    if (records.has(key)) return records.get(key);
    const priorResults = {};
    const recordsForReceipt = [];
    for (const step of steps) {
      const { result } = await step.handler({ priorResults });
      priorResults[step.stepId] = result;
      recordsForReceipt.push({ stepId: step.stepId, result });
    }
    const receipt = { status: "succeeded", steps: recordsForReceipt };
    records.set(key, receipt);
    return receipt;
  };
  const orchestrator = setup({ executeTask, findWork: async () => { fetchCount += 1; return { status: "ready", tasks: [task] }; },
    triage: async () => { triageCount += 1; return { status: "triaged", issue: task }; } });
  assert.equal((await orchestrator.run(options)).status, "completed");
  assert.equal((await orchestrator.run(options)).status, "completed");
  assert.deepEqual([fetchCount, triageCount], [1, 1]);
});

test("Omega journal recovery reuses Job 2 discovery and triage results", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-job2-recovery-"));
  let fetchCount = 0;
  let triageCount = 0;
  try {
    const orchestrator = setup({ dataDirectory, executeTask: runDurableTask,
      findWork: async () => { fetchCount += 1; return { status: "ready", tasks: [task] }; },
      triage: async () => { triageCount += 1; return { status: "triaged", issue: task }; },
    });
    assert.equal((await orchestrator.run(options)).status, "completed");
    assert.equal((await orchestrator.run(options)).status, "completed");
    assert.deepEqual([fetchCount, triageCount], [1, 1]);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("retrieval and triage failures stop safely without invoking the general worker", async () => {
  assert.equal((await setup({ findWork: async () => ({ status: "failed", tasks: [] }) }).run(options)).reason, "job2_discovery_failed");
  const result = await setup({ triage: async () => ({ status: "rejected", reason: "invalid" }) }).run(options);
  assert.equal(result.status, "rejected");
});

test("duplicate task ids are rejected rather than triaged twice", async () => {
  const result = await setup({ findWork: async () => ({ status: "ready", tasks: [task, task] }) }).run(options);
  assert.equal(result.tasks.length, 1);
  assert.equal(result.plan.rejected.filter((item) => item.reason === "duplicate_task_id").length, 1);
});

test("Job 2 cannot complete when the Inspector rejects triage", async () => {
  const result = await setup({
    inspectorOverride: {
      inspect: async () => assert.fail(),
      inspectTriage: async () => ({
        status: "reject",
        pass: false,
        findings: [{ severity: "error", file: null, reason: "triage_evidence_invalid" }],
      }),
    },
  }).run(options);

  assert.equal(result.status, "rejected");
  assert.equal(result.tasks[0].status, "rejected");
  assert.equal(result.tasks[0].inspection.status, "reject");
});

test("Job 2 cannot complete when Gatekeeper blocks advisory authorization", async () => {
  const result = await setup({
    gatekeeperOverride: {
      submit: async () => assert.fail(),
      authorizeTriage: async () => ({
        status: "blocked",
        decision: null,
        reason: "triage_authorization_blocked",
      }),
    },
  }).run(options);

  assert.equal(result.status, "blocked");
  assert.equal(result.tasks[0].status, "blocked");
  assert.equal(result.tasks[0].gatekeeper.reason, "triage_authorization_blocked");
});
