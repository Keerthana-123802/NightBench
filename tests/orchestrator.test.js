import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createOrchestrator } from "../src/core/orchestrator.js";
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
    async createBranch() { order.push("create-branch"); }, async pushBranch() { order.push("push"); },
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

test("a restart replays successful task and run actions without repeating external work", async () => {
  await setup(async ({ components, order }) => {
    const orchestrator = createOrchestrator(components);
    const first = await orchestrator.run(validOptions());
    const callsAfterFirstRun = [...order];
    const replay = await orchestrator.run(validOptions());
    assert.equal(first.status, "completed");
    assert.equal(replay.status, "completed");
    assert.deepEqual(order, callsAfterFirstRun);
  });
});

test("Inspector rejection prevents Gatekeeper and Reporter", async () => {
  await setup(async ({ components }) => {
    const inspector = { inspect: () => ({ status: "reject", pass: false, findings: [{ reason: "policy" }] }) };
    const result = await createOrchestrator({ ...components, inspector,
      gatekeeper: { submit: async () => { assert.fail("Gatekeeper must not run after rejection"); } },
      reporter: { generate: async () => { assert.fail("Reporter must not run after rejection"); } },
    }).run(validOptions());
    assert.equal(result.status, "rejected");
    assert.equal(result.tasks[0].inspection.status, "reject");
  });
});

test("Worker failure stops before Inspector, Gatekeeper and Reporter", async () => {
  await setup(async ({ components }) => {
    const worker = { run: async () => ({ taskId: candidate.taskId, status: "failed", reason: "boom" }) };
    const result = await createOrchestrator({ ...components, worker,
      inspector: { inspect: async () => { assert.fail("Inspector must not run after Worker failure"); } },
      gatekeeper: { submit: async () => { assert.fail("Gatekeeper must not run after Worker failure"); } },
      reporter: { generate: async () => { assert.fail("Reporter must not run after Worker failure"); } },
    }).run(validOptions());
    assert.equal(result.status, "failed");
    assert.equal(result.tasks[0].worker.reason, "boom");
  });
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
