import { createPlanner } from "../agents/planner.js";
import { createWorker } from "../agents/worker.js";
import { createDockerWorkerCapabilities } from "../integrations/failing-test-fixer-runtime.js";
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

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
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
      let selected = [...plan.selected];
      if (capabilities.job1) {
        assertComponent(capabilities.job1, "findWork", "job1");
        assertComponent(capabilities.job1, "doWork", "job1");
        assertComponent(capabilities.job1, "proveStages", "job1");
        const discoveryId = `run-${runId}`;
        const discoveredReceipt = await executeTask({ taskId: discoveryId, epochId: "job1-discovery", dataDirectory,
          steps: [{ stepId: "discover-job1", stepKind: "activity", input: { runId }, idempotencyKey: `${discoveryId}:job1-discovery`,
            handler: async () => ({ result: await capabilities.job1.findWork() }) }] });
        const discovery = resultOf(discoveredReceipt, "discover-job1");
        if (discoveredReceipt.status !== "succeeded" || !discovery || !["ready", "blocked"].includes(discovery.status)) {
          return { status: "failed", runId, reason: "job1_discovery_failed", plan, receipt: discoveredReceipt };
        }
        if (discovery.status === "blocked") return { status: "blocked", runId, reason: discovery.reason, plan, tasks: [], report: null };
        const ids = new Set(selected.map((task) => task.taskId));
        for (const task of discovery.tasks ?? []) {
          if (ids.has(task.taskId)) {
            plan.rejected.push({ taskId: task.taskId, reason: "duplicate_task_id" });
            continue;
          }
          ids.add(task.taskId);
          selected.push(task);
        }
      }

      const taskResults = [];
      const events = [];
      for (const task of selected) {
        const job1 = task.jobType === "failing_test_fixer";
        const workerStep = `${job1 ? "job1" : "worker"}-${task.taskId}`;
        const inspectStep = `inspector-${task.taskId}`;
        const gateStep = `gatekeeper-${task.taskId}`;
        const receipt = await executeTask({ taskId: task.taskId, epochId: runId, dataDirectory,
          steps: [
            { stepId: workerStep, stepKind: "activity", input: { task }, idempotencyKey: `${runId}:${task.taskId}:${job1 ? "job1" : "worker"}`,
              handler: async () => ({ result: job1 ? await capabilities.job1.doWork(task) : await worker.run(task) }) },
            { stepId: inspectStep, stepKind: "activity", input: { taskId: task.taskId },
              idempotencyKey: `${runId}:${task.taskId}:inspector`, handler: async ({ priorResults }) => {
                const worked = priorResults[workerStep];
                const ready = job1 ? worked?.status === "staged" : worked?.status === "pending_inspection";
                if (!ready) throw new Error(`${job1 ? "Job 1" : "Worker"} did not complete task ${task.taskId}: ${worked?.reason ?? "unknown"}`);
                if (job1) {
                  const proof = await capabilities.job1.proveStages(task);
                  if (proof?.status !== "proven") throw new Error(`Job 1 staged change proof failed: ${proof?.reason ?? "unknown"}`);
                }
                const change = job1 ? await capabilities.job1.getStructuredChange(task, worked) :
                  await capabilities.getStructuredChange?.({ task, worker: worked });
                if (!change || !Array.isArray(change.files)) throw new Error("structured change capability unavailable");
                if (job1 && (!Number.isSafeInteger(capabilities.job1.maxChangedFiles) || capabilities.job1.maxChangedFiles < 1)) {
                  throw new Error("Job 1 changed-file limit is unavailable");
                }
                if (job1 && change.files.length > capabilities.job1.maxChangedFiles) {
                  return { result: { status: "reject", pass: false, findings: [{ severity: "error", file: null,
                    reason: "changed_file_limit_exceeded" }] } };
                }
                const immutableChange = deepFreeze(JSON.parse(JSON.stringify(change)));
                const evidence = { tests: (worked.tests ?? []).map((item) => ({
                  name: item.executable, status: item.status, exitCode: item.exitCode,
                })) };
                const inspection = await inspector.inspect(immutableChange, evidence);
                return { result: { ...inspection, ...(job1 ? { job1Change: immutableChange } : {}) } };
              } },
            { stepId: gateStep, stepKind: "activity", input: { taskId: task.taskId, baseBranch, title, body },
              idempotencyKey: `${runId}:${task.taskId}:gatekeeper`, handler: async ({ priorResults }) => {
                const inspection = priorResults[inspectStep];
                if (inspection?.status !== "pass" || inspection.pass !== true) {
                  throw new Error(`Inspector rejected task ${task.taskId}`);
                }
                const worked = priorResults[workerStep];
                if (job1) {
                  const proof = await capabilities.job1.proveStages(task);
                  if (proof?.status !== "proven") throw new Error(`Job 1 staged change proof failed: ${proof?.reason ?? "unknown"}`);
                }
                const change = job1 ? inspection.job1Change : await capabilities.getStructuredChange({ task, worker: worked });
                if (job1) {
                  if (typeof capabilities.job1.assertChangeUnchanged !== "function") throw new Error("Job 1 snapshot verification capability unavailable");
                  await capabilities.job1.assertChangeUnchanged(task, worked, change);
                }
                const proposal = { repository: task.repository ?? task.repositoryPath, branch: worked.branch, baseBranch, title, body, change };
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
        let cleanup = null;
        if (job1 && status === "failed" && worked?.workspacePath && typeof capabilities.job1.cleanupWorkspace === "function") {
          try {
            cleanup = await capabilities.job1.cleanupWorkspace({ workspacePath: worked.workspacePath });
          } catch {
            cleanup = { status: "retained", path: worked.workspacePath, reason: "cleanup_refused_to_discard_work" };
          }
        }
        taskResults.push({ taskId: task.taskId, status, worker: worked ?? null, inspection: inspection ?? null,
          gatekeeper: gate ?? null, ...(job1 ? { workspacePath: worked?.workspacePath ?? null, cleanup } : {}), receipt });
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
  const workerCapabilities = capabilities.worker ?? createDockerWorkerCapabilities(workerConfiguration);
  const inspector = createInspector(inspectorPolicy);
  return createOrchestrator({ ...options,
    planner: createPlanner(plannerConfiguration),
    worker: createWorker(workerConfiguration, workerCapabilities),
    inspector,
    gatekeeper: createGatekeeper({ ...gatekeeperOptions, inspector, github: capabilities.github, sonarqube: capabilities.sonarqube }),
    reporter: createReporter(reporterOptions),
  });
}

export default createOrchestrator;

// No adapter is created here for GitHub, SonarQube, Tirion, or workspace execution.

