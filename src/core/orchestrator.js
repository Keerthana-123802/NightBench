import { createPlanner } from "../agents/planner.js";
import { createWorker } from "../agents/worker.js";
import { createInspector } from "../agents/inspector.js";
import { createGatekeeper } from "../agents/gatekeeper.js";
import { createReporter } from "../agents/reporter.js";
import { executeTask as runDurableTask } from "./runner.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function resultOf(receipt, stepId) {
  return receipt.steps?.find((step) => step.stepId === stepId)?.result;
}

function assertId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new TypeError(`${name} must be a valid task identifier`);
}

function assertComponent(component, method, name) {
  if (typeof component?.[method] !== "function") throw new TypeError(`${name}.${method} must be a function`);
}

/** Compose the existing agents and Omega runner; capabilities are supplied by the host. */
export function createOrchestrator({
  planner,
  worker,
  inspector,
  gatekeeper,
  reporter,
  executeTask = runDurableTask,
  capabilities = {},
  dataDirectory,
} = {}) {
  assertComponent(planner, "plan", "planner");
  assertComponent(worker, "run", "worker");
  assertComponent(inspector, "inspect", "inspector");
  assertComponent(gatekeeper, "submit", "gatekeeper");
  assertComponent(reporter, "generate", "reporter");
  if (typeof executeTask !== "function") throw new TypeError("executeTask must be a function");

  return Object.freeze({
    async run({ runId, candidates, baseBranch, title, body } = {}) {
      assertId(runId, "runId");
      const runTaskId = `run-${runId}`;
      assertId(runTaskId, "run task id");

      // Planning itself is an Omega activity, so a restart reuses the same durable plan.
      const plannedReceipt = await executeTask({ taskId: runTaskId, epochId: "plan", dataDirectory,
        steps: [{ stepId: "plan", stepKind: "activity", input: { candidates }, idempotencyKey: `${runTaskId}:plan`,
          handler: async () => ({ result: planner.plan(candidates) }) }] });
      if (plannedReceipt.status !== "succeeded") {
        return { status: "failed", runId, reason: "planning_failed", receipt: plannedReceipt };
      }
      const plan = resultOf(plannedReceipt, "plan");
      if (!plan || !Array.isArray(plan.selected) || !Array.isArray(plan.rejected)) {
        return { status: "failed", runId, reason: "invalid_planner_result", receipt: plannedReceipt };
      }

      const taskResults = [];
      const events = [];
      for (const task of plan.selected) {
        const workerStep = `worker-${task.taskId}`;
        const inspectStep = `inspector-${task.taskId}`;
        const gateStep = `gatekeeper-${task.taskId}`;
        const receipt = await executeTask({ taskId: task.taskId, epochId: runId, dataDirectory,
          steps: [
            { stepId: workerStep, stepKind: "activity", input: { task }, idempotencyKey: `${runId}:${task.taskId}:worker`,
              handler: async () => ({ result: await worker.run(task) }) },
            { stepId: inspectStep, stepKind: "activity", input: { taskId: task.taskId },
              idempotencyKey: `${runId}:${task.taskId}:inspector`, handler: async ({ priorResults }) => {
                const worked = priorResults[workerStep];
                if (worked?.status !== "pending_inspection") throw new Error(`Worker did not complete task ${task.taskId}: ${worked?.reason ?? "unknown"}`);
                const change = await capabilities.getStructuredChange?.({ task, worker: worked });
                if (!change || !Array.isArray(change.files)) throw new Error("structured change capability unavailable");
                return { result: await inspector.inspect(change, { tests: (worked.tests ?? []).map((item) => ({
                  name: item.executable, status: item.status, exitCode: item.exitCode,
                })) }) };
              } },
            { stepId: gateStep, stepKind: "activity", input: { taskId: task.taskId, baseBranch, title, body },
              idempotencyKey: `${runId}:${task.taskId}:gatekeeper`, handler: async ({ priorResults }) => {
                const inspection = priorResults[inspectStep];
                if (inspection?.status !== "pass" || inspection.pass !== true) {
                  throw new Error(`Inspector rejected task ${task.taskId}`);
                }
                const worked = priorResults[workerStep];
                const change = await capabilities.getStructuredChange({ task, worker: worked });
                const proposal = { repository: task.repository, branch: worked.branch, baseBranch, title, body, change };
                return { result: await gatekeeper.submit(proposal, { tests: (worked.tests ?? []).map((item) => ({
                  name: item.executable, status: item.status, exitCode: item.exitCode,
                })) }) };
              } },
          ] });
        const worked = resultOf(receipt, workerStep);
        const inspection = resultOf(receipt, inspectStep);
        const gate = resultOf(receipt, gateStep);
        const status = inspection?.status === "reject" ? "rejected" : worked?.status === "failed" ? "failed" :
          receipt.status !== "succeeded" ? "failed" : gate?.status === "approved_for_human_review" ? "completed" :
            gate?.status === "rejected" ? "rejected" : gate?.status === "blocked" ? "blocked" : "failed";
        taskResults.push({ taskId: task.taskId, status, worker: worked ?? null, inspection: inspection ?? null, gatekeeper: gate ?? null, receipt });
        events.push({ type: "task_started", taskId: task.taskId });
        events.push({ type: status === "completed" ? "task_completed" : status === "rejected" ? "task_rejected" : "task_failed",
          taskId: task.taskId, status, reason: gate?.reason ?? inspection?.findings?.[0]?.reason ?? worked?.reason });
        if (status !== "completed") return { status, runId, plan, tasks: taskResults, report: null };
      }

      for (const rejected of plan.rejected) {
        if (rejected.taskId) events.push({ type: "task_rejected", taskId: rejected.taskId, status: "rejected", reason: rejected.reason });
      }
      const runStatus = "completed";
      const reportReceipt = await executeTask({ taskId: runTaskId, epochId: "report", dataDirectory,
        steps: [{ stepId: "report", stepKind: "activity", input: { runId, runStatus, events },
          idempotencyKey: `${runTaskId}:report`, handler: async () => ({ result: await reporter.generate({
            run: { id: runId, status: runStatus }, events,
            github: capabilities.reportEvidence?.github,
            ci: capabilities.reportEvidence?.ci,
            sonarqube: capabilities.reportEvidence?.sonarqube,
          }) }) }] });
      if (reportReceipt.status !== "succeeded") return { status: "failed", runId, plan, tasks: taskResults, report: null, receipt: reportReceipt };
      return { status: runStatus, runId, plan, tasks: taskResults, report: resultOf(reportReceipt, "report") };
    },
  });
}

export function createNightBenchOrchestrator({
  plannerConfiguration,
  workerConfiguration,
  inspectorPolicy,
  gatekeeperOptions,
  reporterOptions,
  ...options
} = {}) {
  const capabilities = options.capabilities ?? {};
  const inspector = createInspector(inspectorPolicy);
  return createOrchestrator({ ...options,
    planner: createPlanner(plannerConfiguration),
    worker: createWorker(workerConfiguration, capabilities.worker),
    inspector,
    gatekeeper: createGatekeeper({ ...gatekeeperOptions, inspector, github: capabilities.github, sonarqube: capabilities.sonarqube }),
    reporter: createReporter(reporterOptions),
  });
}

export default createOrchestrator;

// No adapter is created here for GitHub, SonarQube, Tirion, or workspace execution.

