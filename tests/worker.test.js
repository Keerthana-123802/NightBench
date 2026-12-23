import assert from "node:assert/strict";
import test from "node:test";
import { createWorker } from "../src/agents/worker.js";

const configuration = {
  repositoryPath: "C:/trusted/repo",
  workspaceRoot: "C:/trusted/worktrees",
  allowedPaths: ["src", "docs"],
  testCommands: [{ executable: "npm", args: ["test"] }],
  timeoutMs: 30_000,
  maxChangedFiles: 20,
  tirionExecutable: "C:/tools/tirion.exe",
};
const task = { taskId: "task-1", jobType: "maintenance", repository: "acme/app",
  paths: ["src/feature.js"], reason: "matches_trusted_configuration" };

function adapters(overrides = {}) {
  return {
    prepareWorkspace: async ({ branch }) => ({ path: "C:/trusted/worktrees/task-1", branch }),
    invokeTirion: async () => ({ exitCode: 0 }),
    inspectChanges: async () => ["src/feature.js"],
    runTest: async () => ({ exitCode: 0 }),
    ...overrides,
  };
}

test("requires at least one trusted verification command before Worker creation", () => {
  assert.throws(() => createWorker({ ...configuration, testCommands: [] }, adapters()), /testCommands must be a non-empty array/);
});

test("rejects invalid tasks and tasks outside trusted path policy", async () => {
  const worker = createWorker(configuration, adapters());
  assert.equal((await worker.run({ ...task, reason: "untrusted" })).status, "rejected");
  assert.equal((await worker.run({ ...task, paths: ["../secret"] })).reason, "invalid_or_unapproved_planner_task");
  assert.equal((await worker.run({ ...task, paths: ["secrets/key"] })).status, "rejected");
});

test("fails closed when a safe isolated execution capability is unavailable", async () => {
  const result = await createWorker(configuration).run(task);
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "safe_execution_capability_unavailable");
  assert.ok(result.missingCapabilities.includes("prepareWorkspace"));
});

test("rejects changed files outside policy without running tests", async () => {
  let testCalls = 0;
  const result = await createWorker(configuration, adapters({
    inspectChanges: async () => ["src/feature.js", "../../outside"],
    runTest: async () => { testCalls += 1; return { exitCode: 0 }; },
  })).run(task);
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, "changed_paths_outside_policy");
  assert.equal(testCalls, 0);
});

test("reports Tirion failure and does not inspect changes or run tests", async () => {
  let testCalls = 0;
  const result = await createWorker(configuration, adapters({
    invokeTirion: async (request) => {
      assert.equal(request.executable, configuration.tirionExecutable);
      assert.equal(request.args[0], "--prompt");
      assert.equal(request.cwd, "C:/trusted/worktrees/task-1");
      return { exitCode: 1 };
    },
    runTest: async () => { testCalls += 1; return { exitCode: 0 }; },
  })).run(task);
  assert.equal(result.reason, "tirion_failed");
  assert.equal(testCalls, 0);
});

test("reports test failure with branch, changed files and test evidence", async () => {
  const result = await createWorker(configuration, adapters({ runTest: async () => ({ exitCode: 2 }) })).run(task);
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "tests_failed");
  assert.equal(result.branch, "nightbench/task-1");
  assert.deepEqual(result.changedFiles, ["src/feature.js"]);
  assert.equal(result.tests[0].status, "failed");
});

test("returns successful work as pending Inspector, never as merged or approved", async () => {
  const result = await createWorker(configuration, adapters()).run(task);
  assert.equal(result.status, "pending_inspection");
  assert.equal(result.reason, "inspector_required");
  assert.equal(result.branch, "nightbench/task-1");
  assert.equal(result.workspacePath, "C:/trusted/worktrees/task-1");
  assert.deepEqual(result.changedFiles, ["src/feature.js"]);
  assert.deepEqual(result.tests.map(({ status }) => status), ["passed"]);
});
