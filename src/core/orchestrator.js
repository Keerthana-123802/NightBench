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
      const finalize = async ({ status, plan, tasks = [], events = [], reason, receipt } = {}) => {
        const reportEvents = [...events];
        for (const rejected of plan?.rejected ?? []) {
          if (rejected.taskId) reportEvents.push({ type: "task_rejected", taskId: rejected.taskId, status: "rejected",
            ...(typeof rejected.reason === "string" ? { reason: rejected.reason } : {}) });
        }
        if (typeof reason === "string") reportEvents.push({ type: `run_${status}`, status, reason });
        const reportReceipt = await executeTask({ taskId: runTaskId, epochId: "report", dataDirectory,
          steps: [{ stepId: "report", stepKind: "activity", input: { runId, runStatus: status, events: reportEvents },
            idempotencyKey: `${runTaskId}:report`, handler: async () => ({ result: await reporter.generate({
              run: { id: runId, status, ...(typeof reason === "string" ? { reason } : {}) }, events: reportEvents,
              github: capabilities.reportEvidence?.github,
              ci: capabilities.reportEvidence?.ci,
              sonarqube: capabilities.reportEvidence?.sonarqube,
            }) }) }] });
        return { status, runId, ...(typeof reason === "string" ? { reason } : {}), ...(plan ? { plan } : {}), tasks,
          report: reportReceipt.status === "succeeded" ? resultOf(reportReceipt, "report") : null,
          ...(receipt ? { receipt } : {}), ...(reportReceipt.status !== "succeeded" ? { reportReceipt } : {}) };
      };

      // Planning itself is an Omega activity, so a restart reuses the same durable plan.
      const plannedReceipt = await executeTask({ taskId: runTaskId, epochId: "plan", dataDirectory,
        steps: [{ stepId: "plan", stepKind: "activity", input: { candidates }, idempotencyKey: `${runTaskId}:plan`,
          handler: async () => ({ result: planner.plan(candidates) }) }] });
      if (plannedReceipt.status !== "succeeded") {
        return finalize({ status: "failed", reason: "planning_failed", receipt: plannedReceipt });
      }
      const plan = resultOf(plannedReceipt, "plan");
      if (!plan || !Array.isArray(plan.selected) || !Array.isArray(plan.rejected)) {
        return finalize({ status: "failed", reason: "invalid_planner_result", receipt: plannedReceipt });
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
          return finalize({ status: "failed", runId, reason: "job1_discovery_failed", plan, receipt: discoveredReceipt });
        }
        if (discovery.status === "blocked") return finalize({ status: "blocked", plan, reason: discovery.reason ?? "job1_discovery_blocked", receipt: discoveredReceipt });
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
      if (capabilities.job2) {
        assertComponent(capabilities.job2, "findWork", "job2");
        assertComponent(capabilities.job2, "triage", "job2");
        const discoveryId = `run-${runId}`;
        const discoveredReceipt = await executeTask({ taskId: discoveryId, epochId: "job2-discovery", dataDirectory,
          steps: [{ stepId: "discover-job2", stepKind: "activity", input: { runId }, idempotencyKey: `${discoveryId}:job2-discovery`,
            handler: async () => ({ result: await capabilities.job2.findWork() }) }] });
        const discovery = resultOf(discoveredReceipt, "discover-job2");
        if (discoveredReceipt.status !== "succeeded" || !discovery || !["ready", "blocked"].includes(discovery.status) || !Array.isArray(discovery.tasks)) {
          return finalize({ status: "failed", plan, reason: "job2_discovery_failed", receipt: discoveredReceipt });
        }
        if (discovery.status === "blocked") return finalize({ status: "blocked", plan, reason: discovery.reason ?? "job2_discovery_blocked", receipt: discoveredReceipt });
        const ids = new Set(selected.map((task) => task.taskId));
        for (const task of discovery.tasks) {
          if (!task || typeof task.taskId !== "string" || ids.has(task.taskId)) {
            plan.rejected.push({ taskId: task?.taskId ?? null, reason: "duplicate_task_id" });
            continue;
          }
          ids.add(task.taskId);
          selected.push(task);
        }
      }

      if (capabilities.job3) {
        assertComponent(capabilities.job3, "findWork", "job3");
        assertComponent(capabilities.job3, "doWork", "job3");
        assertComponent(capabilities.job3, "proveStages", "job3");
        const discoveryId = `run-${runId}`;
        const discoveredReceipt = await executeTask({ taskId: discoveryId, epochId: "job3-discovery", dataDirectory,
          steps: [{ stepId: "discover-job3", stepKind: "activity", input: { runId }, idempotencyKey: `${discoveryId}:job3-discovery`,
            handler: async () => ({ result: await capabilities.job3.findWork() }) }] });
        const discovery = resultOf(discoveredReceipt, "discover-job3");
        if (discoveredReceipt.status !== "succeeded" || !discovery || !["ready", "blocked"].includes(discovery.status) || !Array.isArray(discovery.tasks)) {
          return finalize({ status: "failed", plan, reason: "job3_discovery_failed", receipt: discoveredReceipt });
        }
        if (discovery.status === "blocked") return finalize({ status: "blocked", plan, reason: discovery.reason ?? "job3_discovery_blocked", receipt: discoveredReceipt });
        const ids = new Set(selected.map((task) => task.taskId));
        for (const task of discovery.tasks) {
          if (!task || typeof task.taskId !== "string" || ids.has(task.taskId)) {
            plan.rejected.push({ taskId: task?.taskId ?? null, reason: "duplicate_task_id" });
            continue;
          }
          ids.add(task.taskId);
          selected.push(task);
        }
      }

      const taskResults = [];
      const events = [];
      for (const task of selected) {
        const job2 = task.jobType === "github_issue_triage";
        if (job2) {
          const triageStep = `job2-triage-${task.taskId}`;
          const inspectStep = `job2-inspector-${task.taskId}`;
          const gateStep = `job2-gatekeeper-${task.taskId}`;
          const receipt = await executeTask({ taskId: task.taskId, epochId: runId, dataDirectory,
            steps: [
              { stepId: triageStep, stepKind: "activity", input: { task }, idempotencyKey: `${runId}:${task.taskId}:job2-triage`,
                handler: async () => ({ result: await capabilities.job2.triage(task) }) },
              { stepId: inspectStep, stepKind: "activity", input: { taskId: task.taskId },
                idempotencyKey: `${runId}:${task.taskId}:job2-inspector`,
                handler: async ({ priorResults }) => {
                  const triage = priorResults[triageStep];
                  if (triage?.status !== "triaged") {
                    return { result: {
                      status: "reject",
                      pass: false,
                      findings: [{
                        severity: "error",
                        file: null,
                        reason: triage?.reason ?? "triage_not_inspectable",
                      }],
                    } };
                  }
                  if (typeof inspector?.inspectTriage !== "function") {
                    throw new Error("Job 2 triage Inspector capability unavailable");
                  }
                  const inspection = await inspector.inspectTriage(task, triage);
                  return { result: inspection };
                } },
              { stepId: gateStep, stepKind: "activity", input: { taskId: task.taskId },
                idempotencyKey: `${runId}:${task.taskId}:job2-gatekeeper`,
                handler: async ({ priorResults }) => {
                  const triage = priorResults[triageStep];
                  const inspection = priorResults[inspectStep];
                  if (typeof gatekeeper?.authorizeTriage !== "function") {
                    throw new Error("Job 2 triage Gatekeeper capability unavailable");
                  }
                  if (inspection?.status !== "pass" || inspection.pass !== true) {
                    return { result: {
                      status: "rejected",
                      decision: null,
                      reason: "triage_inspector_approval_required",
                      inspection,
                    } };
                  }
                  return { result: await gatekeeper.authorizeTriage({ task, triage, inspection }) };
                } },
            ] });
          const triage = resultOf(receipt, triageStep);
          const inspection = resultOf(receipt, inspectStep);
          const authorization = resultOf(receipt, gateStep);
          const status = receipt.status !== "succeeded" ? "failed" :
            authorization?.status === "authorized_advisory" ? "completed" :
              authorization?.status === "blocked" ? "blocked" : "rejected";
          taskResults.push({ taskId: task.taskId, status, triage: triage ?? null, inspection: inspection ?? null,
            gatekeeper: authorization ?? null, receipt });
          events.push({ type: "task_started", taskId: task.taskId });
          events.push({ type: status === "completed" ? "task_completed" : status === "blocked" ? "task_blocked" :
            status === "rejected" ? "task_rejected" : "task_failed",
            taskId: task.taskId, status, ...(typeof triage?.reason === "string" ? { reason: triage.reason } : {}),
            evidence: { triageStatus: triage?.status ?? null,
              inspectionStatus: inspection?.status ?? null,
              gatekeeperStatus: authorization?.status ?? null } });
          if (status !== "completed") return finalize({ status, plan, tasks: taskResults, events });
          continue;
        }
        const job1 = task.jobType === "failing_test_fixer";
        const job3 = task.jobType === "documentation_code_sample_fixer";
        const specializedJob = job1 || job3;
        const jobCapability = job1 ? capabilities.job1 : job3 ? capabilities.job3 : null;
        const workerStep = `${job1 ? "job1" : job3 ? "job3" : "worker"}-${task.taskId}`;
        const inspectStep = `inspector-${task.taskId}`;
        const gateStep = `gatekeeper-${task.taskId}`;
        const receipt = await executeTask({ taskId: task.taskId, epochId: runId, dataDirectory,
          steps: [
            { stepId: workerStep, stepKind: "activity", input: { task }, idempotencyKey: `${runId}:${task.taskId}:${job1 ? "job1" : "worker"}`,
              handler: async () => ({ result: specializedJob ? await jobCapability.doWork(task) : await worker.run(task) }) },
            { stepId: inspectStep, stepKind: "activity", input: { taskId: task.taskId },
              idempotencyKey: `${runId}:${task.taskId}:inspector`, handler: async ({ priorResults }) => {
                const worked = priorResults[workerStep];
                const ready = specializedJob ? worked?.status === "staged" : worked?.status === "pending_inspection";
                if (!ready) throw new Error(`${job1 ? "Job 1" : job3 ? "Job 3" : "Worker"} did not complete task ${task.taskId}: ${worked?.reason ?? "unknown"}`);
                if (specializedJob) {
                  const proof = await jobCapability.proveStages(task);
                  if (proof?.status !== "proven") throw new Error(`${job1 ? "Job 1" : "Job 3"} staged change proof failed: ${proof?.reason ?? "unknown"}`);
                }
                const change = specializedJob ? await jobCapability.getStructuredChange(task, worked) :
                  await capabilities.getStructuredChange?.({ task, worker: worked });
                if (!change || !Array.isArray(change.files)) throw new Error("structured change capability unavailable");
                if (specializedJob && (!Number.isSafeInteger(jobCapability.maxChangedFiles) || jobCapability.maxChangedFiles < 1)) {
                  throw new Error(`${job1 ? "Job 1" : "Job 3"} changed-file limit is unavailable`);
                }
                if (specializedJob && change.files.length > jobCapability.maxChangedFiles) {
                  return { result: { status: "reject", pass: false, findings: [{ severity: "error", file: null,
                    reason: "changed_file_limit_exceeded" }] } };
                }
                const immutableChange = deepFreeze(JSON.parse(JSON.stringify(change)));
                const evidence = { tests: (worked.tests ?? []).map((item) => ({
                  name: item.executable, status: item.status, exitCode: item.exitCode,
                })) };
                const inspection = await inspector.inspect(immutableChange, evidence);
                return { result: { ...inspection, ...(job1 ? { job1Change: immutableChange } : {}),
                  ...(!specializedJob ? { workerChange: immutableChange } : {}) } };
              } },
            { stepId: gateStep, stepKind: "activity", input: { taskId: task.taskId, baseBranch, title, body },
              idempotencyKey: `${runId}:${task.taskId}:gatekeeper`, handler: async ({ priorResults }) => {
                const inspection = priorResults[inspectStep];
                if (inspection?.status !== "pass" || inspection.pass !== true) {
                  throw new Error(`Inspector rejected task ${task.taskId}`);
                }
                const worked = priorResults[workerStep];
                if (specializedJob) {
                  const proof = await jobCapability.proveStages(task);
                  if (proof?.status !== "proven") throw new Error(`${job1 ? "Job 1" : "Job 3"} staged change proof failed: ${proof?.reason ?? "unknown"}`);
                }
                const change = job1 ? inspection.job1Change : job3 ? await jobCapability.getStructuredChange(task, worked) : inspection.workerChange;
                if (specializedJob) {
                  if (typeof jobCapability.assertChangeUnchanged !== "function") throw new Error(`${job1 ? "Job 1" : "Job 3"} snapshot verification capability unavailable`);
                  await jobCapability.assertChangeUnchanged(task, worked, change);
                } else if (typeof capabilities.assertChangeUnchanged === "function") {
                  await capabilities.assertChangeUnchanged({ task, worker: worked, change });
                }
                const proposal = {
  taskId: task.taskId,
  workspacePath: worked.workspacePath,
  repository: task.repository ?? task.repositoryPath,
  branch: worked.branch,
  baseBranch,
  title,
  body,
  change,
};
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
        if (specializedJob && status === "failed" && worked?.workspacePath && typeof jobCapability.cleanupWorkspace === "function") {
          try {
            cleanup = await jobCapability.cleanupWorkspace({ workspacePath: worked.workspacePath });
          } catch {
            cleanup = { status: "retained", path: worked.workspacePath, reason: "cleanup_refused_to_discard_work" };
          }
        }
        taskResults.push({ taskId: task.taskId, status, worker: worked ?? null, inspection: inspection ?? null,
          gatekeeper: gate ?? null, ...(specializedJob ? { workspacePath: worked?.workspacePath ?? null, cleanup } : {}), receipt });
        events.push({ type: "task_started", taskId: task.taskId });
        const reason = gate?.reason ?? inspection?.findings?.[0]?.reason ?? worked?.reason;
        events.push({ type: status === "completed" ? "task_completed" : status === "rejected" ? "task_rejected" :
          status === "blocked" ? "task_blocked" : "task_failed", taskId: task.taskId, status,
          ...(typeof reason === "string" ? { reason } : {}),
          evidence: { workerStatus: typeof worked?.status === "string" ? worked.status : null,
            inspectionStatus: typeof inspection?.status === "string" ? inspection.status : null,
            gatekeeperStatus: typeof gate?.status === "string" ? gate.status : null,
            tests: (worked?.tests ?? []).map((item) => ({
              ...(typeof item.executable === "string" ? { name: item.executable } : {}),
              ...(typeof item.status === "string" ? { status: item.status } : {}),
              ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode } : {}),
            })),
            findings: Array.isArray(inspection?.findings) ? inspection.findings.map((finding) =>
              typeof finding?.reason === "string" ? finding.reason : "finding recorded") : [] } });
        if (status !== "completed") return finalize({ status, plan, tasks: taskResults, events });
      }

      return finalize({ status: "completed", plan, tasks: taskResults, events });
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
  const composedCapabilities = { ...capabilities,
    ...(typeof capabilities.getStructuredChange === "function" || typeof workerCapabilities.getStructuredChange !== "function"
      ? {} : { getStructuredChange: workerCapabilities.getStructuredChange }),
    ...(typeof capabilities.assertChangeUnchanged === "function" || typeof workerCapabilities.assertChangeUnchanged !== "function"
      ? {} : { assertChangeUnchanged: workerCapabilities.assertChangeUnchanged }),
  };
  return createOrchestrator({ ...options, capabilities: composedCapabilities,
    planner: createPlanner(plannerConfiguration),
    worker: createWorker(workerConfiguration, workerCapabilities),
    inspector,
    gatekeeper: createGatekeeper({ ...gatekeeperOptions, inspector, github: capabilities.github, sonarqube: capabilities.sonarqube }),
    reporter: createReporter(reporterOptions),
  });
}

export default createOrchestrator;

// No adapter is created here for GitHub, SonarQube, Tirion, or workspace execution.

