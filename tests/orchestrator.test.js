import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createNightBenchOrchestrator, createOrchestrator } from "../src/core/orchestrator.js";
import { createPlanner } from "../src/agents/planner.js";
import { createWorker } from "../src/agents/worker.js";
import { createInspector } from "../src/agents/inspector.js";
import { createGatekeeper } from "../src/agents/gatekeeper.js";
import { createReporter } from "../src/agents/reporter.js";

const candidate = { taskId: "task-one", jobType: "maintenance", repository: "acme/app", paths: ["src"] };
const workerConfig = { repositoryPath: "/trusted/repo", workspaceRoot: "/trusted/worktrees", allowedPaths: ["src"],
  testCommands: [{ executable: "unit", args: [] }], timeoutMs: 1000, maxChangedFiles: 5, tirionExecutable: "tirion" };
const policy = { allowedPaths: ["src"], requiredTests: ["unit"] };

async function setup(run) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-orchestrator-"));
  const outputDirectory = path.join(dataDirectory, "reports");
  const order = [];
  const worker = createWorker(workerConfig, {
    prepareWorkspace: async ({ branch }) => ({ path: "/trusted/worktrees/task-one", branch }),
    invokeTirion: async () => { order.push("omega-worker"); return { exitCode: 0 }; },
    inspectChanges: async () => ["src/file.js"],
    runTest: async () => ({ exitCode: 0 }),
  });
  const inspector = createInspector(policy);
  const github = {
    async getBranch() { return { exists: false }; }, async findPullRequest() { return { exists: false }; },
    async createBranch() { order.push("create-branch"); },
    async pushBranch({ branch }) { order.push("push"); return { published: true, branch, commitSha: "a".repeat(40) }; },
    async createPullRequest() { order.push("pr"); return { id: 1 }; },
    async waitForRequiredChecks() { return [{ name: "unit", status: "passed" }]; },
  };
  const sonar = { async waitForQualityGate() { return { status: "PASSED", verified: true }; } };
  const components = {
    planner: createPlanner({ allowedRepositories: ["acme/app"], enabledJobTypes: ["maintenance"], maxTasksPerRun: 5, allowedTaskPaths: ["src"] }),
    worker, inspector,
    gatekeeper: createGatekeeper({ github, sonarqube: sonar, inspector, requiredChecks: ["unit"] }),
    reporter: createReporter({ outputDirectory }),
    capabilities: { getStructuredChange: async () => ({ files: [{ path: "src/file.js", status: "modified", patch: "+const x = 1;" }] }),
      reportEvidence: { github: { verified: true, pullRequests: [{ title: "Task PR", url: "https://github.com/acme/app/pull/1" }] },
        ci: { verified: true, tests: [{ name: "unit", status: "passed" }] }, sonarqube: { verified: true, status: "PASSED" } } },
    dataDirectory,
  };
  try { await run({ dataDirectory, outputDirectory, order, components, inspector }); }
  finally { await rm(dataDirectory, { recursive: true, force: true }); }
}

function validOptions() { return { runId: "run-one", candidates: [candidate], baseBranch: "main", title: "Task", body: "Automated proposal" }; }

test("runs planning, Omega task, Worker, Inspector, Gatekeeper, then Reporter", async () => {
  await setup(async ({ components, order }) => {
    const result = await createOrchestrator(components).run(validOptions());
    assert.equal(result.status, "completed");
    assert.equal(result.tasks[0].gatekeeper.decision, "approved_for_human_review");
    assert.ok(result.report.htmlPath);
    assert.deepEqual(order, ["omega-worker", "create-branch", "push", "pr"]);
  });
});

test("planning failure and blocked discovery both generate durable final reports", async () => {
  await setup(async ({ components, outputDirectory }) => {
    const planningFailure = await createOrchestrator({ ...components,
      planner: { plan: () => { throw new Error("planner unavailable"); } },
    }).run({ ...validOptions(), runId: "planning-failure" });
    assert.equal(planningFailure.status, "failed");
    assert.ok(planningFailure.report.htmlPath);
    const failedReport = await readFile(path.join(outputDirectory, "report.md"), "utf8");
    assert.match(failedReport, /- \*\*Status:\*\* failed/);
    assert.match(failedReport, /planning_failed/);

    const blocked = await createOrchestrator({ ...components,
      capabilities: { ...components.capabilities, job3: {
        findWork: async () => ({ status: "blocked", reason: "job3_unavailable", tasks: [] }),
        doWork: async () => { assert.fail("blocked discovery must not run Job 3 work"); },
        proveStages: async () => { assert.fail("blocked discovery must not prove stages"); },
      } },
    }).run({ ...validOptions(), runId: "job3-discovery-blocked" });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.report.summary.status, "blocked");
    const blockedReport = await readFile(path.join(outputDirectory, "report.md"), "utf8");
    assert.match(blockedReport, /- \*\*Status:\*\* blocked/);
    assert.match(blockedReport, /job3_unavailable/);
  });
});

test("a restart replays the durable report without repeating completed external work", async () => {
  await setup(async ({ components, order, outputDirectory }) => {
    let reportGenerations = 0;
    const reporter = { generate: async (input) => {
      reportGenerations += 1;
      return components.reporter.generate(input);
    } };
    const first = await createOrchestrator({ ...components, reporter }).run(validOptions());
    const callsAfterFirstRun = [...order];
    const replay = await createOrchestrator({ ...components, reporter }).run(validOptions());
    assert.equal(first.status, "completed");
    assert.equal(replay.status, "completed");
    assert.ok(replay.report.markdownPath);
    assert.match(await readFile(path.join(outputDirectory, "report.md"), "utf8"), /Run:\*\* run-one/);
    assert.equal(reportGenerations, 1);
    assert.deepEqual(order, callsAfterFirstRun);
  });
});

test("Inspector rejection is reported and prevents Gatekeeper approval", async () => {
  await setup(async ({ components, outputDirectory }) => {
    const inspector = { inspect: () => ({ status: "reject", pass: false, findings: [{ reason: "policy" }] }) };
    const result = await createOrchestrator({ ...components, inspector,
      gatekeeper: { submit: async () => { assert.fail("Gatekeeper must not run after rejection"); } },
    }).run(validOptions());
    assert.equal(result.status, "rejected");
    assert.equal(result.tasks[0].inspection.status, "reject");
    assert.ok(result.report.markdownPath);
    assert.match(await readFile(path.join(outputDirectory, "report.md"), "utf8"), /task-one: \*\*rejected\*\* — policy/);
  });
});

test("Worker failure is reported and stops before Inspector or Gatekeeper", async () => {
  await setup(async ({ components, outputDirectory }) => {
    const worker = { run: async () => ({ taskId: candidate.taskId, status: "failed", reason: "boom" }) };
    const result = await createOrchestrator({ ...components, worker,
      inspector: { inspect: async () => { assert.fail("Inspector must not run after Worker failure"); } },
      gatekeeper: { submit: async () => { assert.fail("Gatekeeper must not run after Worker failure"); } },
    }).run(validOptions());
    assert.equal(result.status, "failed");
    assert.equal(result.tasks[0].worker.reason, "boom");
    assert.ok(result.report.markdownPath);
    assert.match(await readFile(path.join(outputDirectory, "report.md"), "utf8"), /task-one: \*\*failed\*\* — boom/);
  });
});

test("Gatekeeper rejection and blocking are reported as distinct outcomes", async (t) => {
  for (const gateStatus of ["rejected", "blocked"]) {
    await t.test(gateStatus, async () => {
      await setup(async ({ components, outputDirectory }) => {
        const gatekeeper = { submit: async () => ({ status: gateStatus, reason: `gate_${gateStatus}`, decision: null }) };
        const result = await createOrchestrator({ ...components, gatekeeper }).run(validOptions());
        assert.equal(result.status, gateStatus);
        assert.equal(result.tasks[0].gatekeeper.status, gateStatus);
        assert.ok(result.report.markdownPath);
        const markdown = await readFile(path.join(outputDirectory, "report.md"), "utf8");
        assert.match(markdown, new RegExp(`task-one: \\*\\*${gateStatus}\\*\\* — gate_${gateStatus}`));
        assert.match(markdown, new RegExp(`- \\*\\*${gateStatus[0].toUpperCase()}${gateStatus.slice(1)}:\\*\\* 1`));
      });
    });
  }
});

test("missing capability adapters fail closed before any external mutation", async () => {
  await setup(async ({ components }) => {
    const result = await createOrchestrator({ ...components, capabilities: {},
      gatekeeper: createGatekeeper({ inspector: components.inspector }) }).run(validOptions());
    assert.equal(result.status, "failed");
    assert.equal(result.tasks[0].worker.status, "pending_inspection");
    assert.equal(result.tasks[0].inspection, null);
  });
});

test("NightBench composition forwards the owned Worker snapshot through Inspector and Gatekeeper", async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-worker-snapshot-"));
  const outputDirectory = path.join(dataDirectory, "reports");
  let inspectedSnapshots = 0;
  let unchangedChecks = 0;
  let submitted = 0;
  try {
    const workerCapabilities = {
      prepareWorkspace: async ({ branch }) => ({ path: "/trusted/worktrees/task-one", branch }),
      invokeTirion: async () => ({ exitCode: 0 }),
      inspectChanges: async () => ["src/file.js"],
      runTest: async () => ({ exitCode: 0 }),
      getStructuredChange: async ({ task, worker }) => {
        inspectedSnapshots += 1;
        assert.equal(task.taskId, candidate.taskId);
        assert.equal(worker.branch, "nightbench/task-one");
        return { files: [{ path: "src/file.js", status: "modified", patch: "+const checked = true;" }] };
      },
      assertChangeUnchanged: async ({ change }) => {
        unchangedChecks += 1;
        assert.equal(change.files[0].path, "src/file.js");
        return true;
      },
    };
    const github = {
      getBranch: async () => ({ exists: false }), findPullRequest: async () => ({ exists: false }),
      createBranch: async () => {},
      pushBranch: async ({ branch }) => ({ published: true, branch, commitSha: "a".repeat(40) }),
      createPullRequest: async () => { submitted += 1; return { id: 8 }; },
      waitForRequiredChecks: async () => [],
    };
    const orchestrator = createNightBenchOrchestrator({
      plannerConfiguration: { allowedRepositories: ["acme/app"], enabledJobTypes: ["maintenance"],
        maxTasksPerRun: 2, allowedTaskPaths: ["src"] },
      workerConfiguration: workerConfig,
      inspectorPolicy: { allowedPaths: ["src"], requiredTests: ["unit"] },
      gatekeeperOptions: {}, reporterOptions: { outputDirectory }, dataDirectory,
      capabilities: { worker: workerCapabilities, github,
        sonarqube: { waitForQualityGate: async () => ({ status: "PASSED", verified: true }) } },
    });
    const result = await orchestrator.run(validOptions());
    assert.equal(result.status, "completed");
    assert.equal(result.tasks[0].gatekeeper.status, "approved_for_human_review");
    assert.deepEqual([inspectedSnapshots, unchangedChecks, submitted], [1, 1, 1]);
  } finally { await rm(dataDirectory, { recursive: true, force: true }); }
});

test("Reporter output is generated and includes verified PR evidence", async () => {
  await setup(async ({ components, outputDirectory }) => {
    const result = await createOrchestrator(components).run(validOptions());
    const markdown = await readFile(path.join(outputDirectory, "report.md"), "utf8");
    assert.match(markdown, /run-one/);
    assert.match(markdown, /completed/);
    assert.match(markdown, /Task PR/);
    assert.equal(result.report.summary.completed, 1);
  });
});
