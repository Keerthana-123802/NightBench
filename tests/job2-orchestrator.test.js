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
  executeTask = async ({ steps }) => {
    const { result } = await steps[0].handler();
    return { status: "succeeded", steps: [{ stepId: steps[0].stepId, result }] };
  }, dataDirectory } = {}) {
  return createOrchestrator({ planner: { plan: () => ({ selected: [], rejected: [] }) }, worker: { run: async () => assert.fail() },
    inspector: { inspect: async () => assert.fail() }, gatekeeper: { submit: async () => assert.fail() },
    reporter: { generate: async () => ({ summary: { completed: 1 } }) }, executeTask, dataDirectory,
    capabilities: { job2: { findWork, triage } } });
}
const options = { runId: "job2-run", candidates: [], baseBranch: "main", title: "Triage", body: "" };

test("routes Job 2 retrieval and triage through separate durable Omega epochs", async () => {
  const calls = [];
  const orchestrator = setup({ executeTask: async ({ taskId, epochId, steps }) => {
    calls.push({ taskId, epochId, input: steps[0].input, key: steps[0].idempotencyKey });
    const { result } = await steps[0].handler();
    return { status: "succeeded", steps: [{ stepId: steps[0].stepId, result }] };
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
    const result = await steps[0].handler();
    const receipt = { status: "succeeded", steps: [{ stepId: steps[0].stepId, result: result.result }] };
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
