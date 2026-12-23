import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDockerWorkerCapabilities, createFailingTestFixerRuntime } from "../src/integrations/failing-test-fixer-runtime.js";
import { createDockerSandboxPolicy } from "../src/integrations/omega-docker-sandbox.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  return execFileAsync("git", args, { cwd, encoding: "utf8" });
}

async function withRepository(run, branch = "feature") {
  const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-fixer-runtime-"));
  const repositoryPath = path.join(root, "repo");
  const workspaceRoot = path.join(root, "worktrees");
  await mkdir(repositoryPath);
  try {
    await git(repositoryPath, "init", "-b", branch);
    await git(repositoryPath, "config", "user.name", "NightBench Tests");
    await git(repositoryPath, "config", "user.email", "tests@example.invalid");
    await mkdir(path.join(repositoryPath, "tests"));
    await mkdir(path.join(repositoryPath, "src"));
    await writeFile(path.join(repositoryPath, "tests", "sample.test.js"), "export {};\n");
    await writeFile(path.join(repositoryPath, "src", "original.js"), "export {};\n");
    await git(repositoryPath, "add", ".");
    await git(repositoryPath, "commit", "-m", "initial");
    await run({ root, repositoryPath, workspaceRoot });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function configuration(repositoryPath, workspaceRoot) {
  return {
    repositoryPath,
    workspaceRoot,
    allowedPaths: ["src", "tests"],
    testPaths: ["tests/sample.test.js"],
    testCommands: [{ executable: process.execPath, args: ["-e", "process.exit(7)"] }],
    tirionExecutable: "trusted-tirion",
    dockerImage: "nightbench-worker:stable",
    timeoutMs: 10_000,
    maxChangedFiles: 10,
  };
}

function failingTask(repositoryPath) {
  return { taskId: "failing-test-1", jobType: "failing_test_fixer", repositoryPath,
    path: "tests/sample.test.js", reason: "configured_test_failed" };
}

test("composes repository inspection, isolated Tirion work, trusted tests, safe staging, and staged proof", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const calls = [];
    const runtime = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      invokeTirion: async (request) => {
        calls.push({ type: "tirion", request });
        assert.equal(request.executable, "trusted-tirion");
        assert.deepEqual(request.args.slice(0, 1), ["--prompt"]);
        await writeFile(path.join(request.cwd, "tests", "sample.test.js"), "export const fixed = true;\n");
        return { exitCode: 0 };
      },
      runTest: async (request) => {
        calls.push({ type: "test", request });
        assert.deepEqual(request.args, ["-e", "process.exit(7)"]);
        return { exitCode: 0 };
      },
    });

    const work = await runtime.findWork();
    assert.equal(work.status, "ready");
    assert.deepEqual(work.tasks.map(({ path: testPath }) => testPath), ["tests/sample.test.js"]);
    const task = failingTask(repositoryPath);
    const result = await runtime.doWork(task);
    assert.equal(result.status, "staged");
    const replay = await runtime.doWork(task);
    assert.equal(replay.status, "failed");
    assert.equal(calls.filter(({ type }) => type === "tirion").length, 1);
    assert.equal(result.branch.startsWith("nightbench/failing-test-1-"), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].request.cwd, calls[1].request.cwd);
    assert.equal(calls[1].request.executable, process.execPath);
    assert.equal(calls[1].request.timeoutMs, 10_000);
    assert.deepEqual(await runtime.proveStages(task), {
      status: "proven", reason: "target_change_staged", stagedPaths: ["tests/sample.test.js"],
    });
    const snapshot = await runtime.getStructuredChange(task, result);
    await writeFile(path.join(calls[0].request.cwd, "tests", "sample.test.js"), "export const changedAfterInspection = true;\\n");
    await assert.rejects(runtime.assertChangeUnchanged(task, result, snapshot), /worktree changed after Inspector snapshot/);
    assert.match(await readFile(path.join(calls[0].request.cwd, "tests", "sample.test.js"), "utf8"), /changedAfterInspection/);
  });
});

test("fails closed for outside-root changes and protected branches", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const runtime = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      invokeTirion: async ({ cwd }) => {
        await writeFile(path.join(cwd, "README.md"), "outside policy\n");
        return { exitCode: 0 };
      },
      runTest: async () => ({ exitCode: 0 }),
    });
    const result = await runtime.doWork(failingTask(repositoryPath));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "task_capability_failed");
  });

  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    let invocationCount = 0;
    const runtime = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      invokeTirion: async () => { invocationCount += 1; return { exitCode: 0 }; },
      runTest: async () => ({ exitCode: 0 }),
    });
    const result = await runtime.doWork(failingTask(repositoryPath));
    assert.equal(result.status, "failed");
    assert.equal(invocationCount, 0);
    assert.equal((await git(repositoryPath, "branch", "--show-current")).stdout.trim(), "develop");
  }, "develop");
});

test("constructs a restrictive Omega Docker policy with no network or inherited secrets", () => {
  const policy = createDockerSandboxPolicy({ image: "nightbench-worker:stable", root: "/dedicated/task-worktree",
    timeoutMs: 10_000, memory: "512m", cpus: 1 });
  assert.equal(policy.mode, "docker");
  assert.equal(policy.root, "/dedicated/task-worktree");
  assert.equal(policy.network, "none");
  assert.equal(policy.inheritEnv, false);
  assert.deepEqual(policy.secretEnv, []);
  assert.deepEqual(policy.env, {});
  assert.equal(policy.memory, "512m");
  assert.equal(policy.cpus, 1);
  assert.equal(policy.timeoutMs, 10_000);
});

test("routes Tirion and verification commands through mocked Omega Docker sandboxes", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const policies = [];
    const runtime = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      createSandbox: (options) => {
        const policy = createDockerSandboxPolicy(options);
        policies.push(policy);
        assert.equal(policy.mode, "docker");
        assert.equal(policy.network, "none");
        assert.equal(policy.inheritEnv, false);
        assert.equal(policy.secretEnv.length, 0);
        return { mode: "docker", run: async ({ command, cwd }) => {
          assert.equal(cwd, ".");
          if (command === "trusted-tirion") {
            await writeFile(path.join(policy.root, "tests", "sample.test.js"), "export const fixed = true;\\n");
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        } };
      },
    });
    const result = await runtime.doWork(failingTask(repositoryPath));
    assert.equal(result.status, "staged");
    assert.equal(policies.length, 2);
    assert.notEqual(policies[0].root, repositoryPath);
    assert.equal(policies[0].root, policies[1].root);
  });
});

test("fails closed when Docker is unavailable or a non-Docker sandbox is returned", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const unavailable = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      createSandbox: () => { throw new Error("Docker daemon unavailable"); },
      runTest: async () => ({ exitCode: 0 }),
    });
    const result = await unavailable.doWork(failingTask(repositoryPath));
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "task_capability_failed");

    const unsafe = createFailingTestFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      createSandbox: () => ({ mode: "local", run: async () => ({ exitCode: 0 }) }),
      runTest: async () => ({ exitCode: 0 }),
    });
    const rejected = await unsafe.doWork({ ...failingTask(repositoryPath), taskId: "failing-test-2" });
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.reason, "task_capability_failed");
  });
});

test("Worker Docker capabilities reject an empty verification allowance", () => {
  assert.throws(() => createDockerWorkerCapabilities({
    ...configuration("/repo", "/worktrees"), dockerImage: "nightbench-worker:stable", testCommands: [],
  }), /testCommands must be non-empty for Worker validation/);
});

test("exposes only the owned Worker worktree snapshot to Inspector and detects post-inspection mutation", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const runtime = createDockerWorkerCapabilities({ ...configuration(repositoryPath, workspaceRoot),
      dockerImage: "nightbench-worker:stable" }, { execute: async () => ({ exitCode: 0 }) });
    const workspace = await runtime.prepareWorkspace({ repositoryPath, workspaceRoot, taskId: "worker-snapshot" });
    const task = { taskId: "worker-snapshot" };
    await writeFile(path.join(workspace.path, "src", "original.js"), "export const reviewed = true;\\n");
    const snapshot = await runtime.getStructuredChange({ task, worker: { branch: workspace.branch } });
    assert.deepEqual(snapshot.files.map((file) => file.path), ["src/original.js"]);
    assert.equal(await runtime.assertChangeUnchanged({ task, worker: { branch: workspace.branch }, change: snapshot }), true);
    await writeFile(path.join(workspace.path, "src", "original.js"), "export const changedAfterInspection = true;\\n");
    await assert.rejects(runtime.assertChangeUnchanged({ task, worker: { branch: workspace.branch }, change: snapshot }),
      /worktree changed after Inspector snapshot/);
  });
});

test("rejects test-path mappings that are not explicitly allowed", async () => {
  assert.throws(() => createFailingTestFixerRuntime({
    ...configuration("/repo", "/worktrees"), testPaths: ["../secret.test.js"],
  }, { invokeTirion: async () => ({ exitCode: 0 }), runTest: async () => ({ exitCode: 0 }) }), /allowed relative test path/);
});
