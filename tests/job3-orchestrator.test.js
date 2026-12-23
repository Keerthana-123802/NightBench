import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createOrchestrator } from "../src/core/orchestrator.js";
import { executeTask as runDurableTask } from "../src/core/runner.js";

const task = { taskId: "docfix-0123456789abcdef0123456789abcdef", jobType: "documentation_code_sample_fixer",
  repository: "/repo", path: "docs/guide.md", kind: "markdown_link_case", line: 4, explanation: "Correct unique link casing." };

function setup({ findWork = async () => ({ status: "ready", tasks: [task] }), doWork = async () => ({ status: "staged",
  branch: "nightbench/docfix", workspacePath: "/work/docfix", tests: [{ executable: "documentation-check", status: "passed", exitCode: 0 }] }),
  proveStages = async () => ({ status: "proven" }), inspector = { inspect: async () => ({ status: "pass", pass: true, findings: [] }) },
  gatekeeper = { submit: async () => ({ status: "approved_for_human_review" }) }, executeTask = runDurableTask, dataDirectory } = {}) {
  return createOrchestrator({ planner: { plan: () => ({ selected: [], rejected: [] }) }, worker: { run: async () => assert.fail("Job 3 must not use Worker") },
    inspector, gatekeeper, reporter: { generate: async () => ({ summary: { completed: 1 } }) }, executeTask, dataDirectory,
    capabilities: { job3: { findWork, doWork, proveStages, maxChangedFiles: 4,
      getStructuredChange: async () => ({ files: [{ path: task.path, status: "modified", patch: "+fixed link" }] }),
      assertChangeUnchanged: async () => true } } });
}
const options = { runId: "job3-run", candidates: [], baseBranch: "main", title: "Docs", body: "" };
const inMemoryExecuteTask = async ({ taskId, epochId, steps }) => {
  const priorResults = {};
  for (const step of steps) {
    try { priorResults[step.stepId] = (await step.handler({ priorResults })).result; }
    catch { return { status: "failed", taskId, epochId, steps: Object.entries(priorResults).map(([stepId, result]) => ({ stepId, result })) }; }
  }
  return { status: "succeeded", taskId, epochId, steps: Object.entries(priorResults).map(([stepId, result]) => ({ stepId, result })) };
};

test("routes Job 3 discovery, repair, stage proof, Inspector and Gatekeeper through durable epochs", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightbench-job3-"));
  let discoveries = 0;
  let repairs = 0;
  let inspections = 0;
  let approvals = 0;
  try {
    const orchestrator = setup({ dataDirectory: directory,
      findWork: async () => { discoveries += 1; return { status: "ready", tasks: [task] }; },
      doWork: async () => { repairs += 1; return { status: "staged", branch: "nightbench/docfix",
        workspacePath: "/work/docfix", tests: [{ executable: "documentation-check", status: "passed", exitCode: 0 }] }; },
      inspector: { inspect: async () => { inspections += 1; return { status: "pass", pass: true, findings: [] }; } },
      gatekeeper: { submit: async () => { approvals += 1; return { status: "approved_for_human_review" }; } },
    });
    assert.equal((await orchestrator.run(options)).status, "completed");
    assert.equal((await orchestrator.run(options)).status, "completed");
    assert.deepEqual([discoveries, repairs, inspections, approvals], [1, 1, 1, 1]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("discovery failures stop safely; rejected inspection never reaches Gatekeeper", async () => {
  assert.equal((await setup({ executeTask: inMemoryExecuteTask,
    findWork: async () => ({ status: "failed", tasks: [] }) }).run(options)).reason, "job3_discovery_failed");
  let gateCalls = 0;
  const rejected = setup({ executeTask: inMemoryExecuteTask,
    inspector: { inspect: async () => ({ status: "reject", pass: false, findings: [{ reason: "unsafe" }] }) },
    gatekeeper: { submit: async () => { gateCalls += 1; return { status: "approved_for_human_review" }; } } });
  assert.equal((await rejected.run(options)).status, "rejected");
  assert.equal(gateCalls, 0);
});

test("duplicate Job 3 findings are only repaired once", async () => {
  const result = await setup({ executeTask: inMemoryExecuteTask,
    findWork: async () => ({ status: "ready", tasks: [task, task] }) }).run(options);
  assert.equal(result.tasks.length, 1);
  assert.equal(result.plan.rejected.filter((item) => item.reason === "duplicate_task_id").length, 1);
});
