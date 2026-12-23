import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createNightBenchOrchestrator } from "../src/core/orchestrator.js";
import { createDockerSandbox, createDockerSandboxPolicy } from "../src/integrations/omega-docker-sandbox.js";
import { createDockerWorkerCapabilities } from "../src/integrations/failing-test-fixer-runtime.js";

const execFileAsync = promisify(execFile);
async function docker(...args) { return execFileAsync("docker", args, { encoding: "utf8", timeout: 30_000, windowsHide: true }); }
async function git(cwd, ...args) { return execFileAsync("git", args, { cwd, encoding: "utf8", windowsHide: true }); }

const SYNTHETIC_TEST_SECRET = "nightbench-synthetic-test-secret-not-a-credential";
let skipReason = null;
try {
  await docker("info", "--format", "{{.ServerVersion}}");
  await docker("image", "inspect", "node:22-alpine");
} catch (error) {
  skipReason = error.stderr?.trim() || error.message || "Docker daemon or node:22-alpine image unavailable";
}

const requireDocker = process.env.NIGHTBENCH_REQUIRE_DOCKER === "1";
if (requireDocker && skipReason) throw new Error(`Required Docker E2E preflight failed: ${skipReason}`);

test("real Worker runs in Omega Docker with network/env/resource restrictions and is gated before approval",
  { skip: requireDocker ? false : skipReason }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-worker-docker-e2e-"));
    const repositoryPath = path.join(root, "repo");
    const workspaceRoot = path.join(root, "worktrees");
    const outputDirectory = path.join(root, "reports");
    const dataDirectory = path.join(root, "data");
    const image = `nightbench-worker-e2e-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const previousSecret = process.env.NIGHTBENCH_TEST_SECRET;
    process.env.NIGHTBENCH_TEST_SECRET = SYNTHETIC_TEST_SECRET;
    let gatekeeperSubmissions = 0;
    const sandboxPolicies = [];
    try {
      await mkdir(path.join(repositoryPath, "src"), { recursive: true });
      await git(repositoryPath, "init", "-b", "feature");
      await git(repositoryPath, "config", "user.name", "NightBench Docker E2E");
      await git(repositoryPath, "config", "user.email", "docker-e2e@example.invalid");
      await writeFile(path.join(repositoryPath, "src", "feature.js"), "export const original = true;\\n");
      await git(repositoryPath, "add", ".");
      await git(repositoryPath, "commit", "-m", "initial");
      await docker("build", "--file", path.resolve("tests/fixtures/docker/Worker.Dockerfile"),
        "--tag", image, path.resolve("tests/fixtures/docker"));

      const testProgram = [
        "(async () => {",
        "const fs = require('node:fs');",
        "const net = require('node:net');",
        "const source = fs.readFileSync('src/feature.js', 'utf8');",
        "if (Object.hasOwn(process.env, 'NIGHTBENCH_TEST_SECRET')) process.exit(2);",
        "const networkBlocked = await new Promise((resolve) => {",
        "  const socket = net.createConnection({ host: '1.1.1.1', port: 443 });",
        "  socket.setTimeout(1500);",
        "  socket.once('connect', () => { socket.destroy(); resolve(false); });",
        "  socket.once('error', (error) => resolve(['ENETUNREACH', 'EHOSTUNREACH', 'EACCES', 'EPERM'].includes(error.code)));",
        "  socket.once('timeout', () => { socket.destroy(); resolve(false); });",
        "});",
        "if (!networkBlocked) process.exit(3);",
        "for (const evidence of ['secret: \\\"absent\\\"', 'network: \\\"loopback-only\\\"', 'memory: \\\"134217728\\\"', 'cpu: \\\"50000 100000\\\"']) if (!source.includes(evidence)) process.exit(1);",
        "})().catch(() => process.exit(4));",
      ].join('\n');
      const testCommand = ["-e", testProgram];
      const workerConfiguration = { repositoryPath, workspaceRoot, allowedPaths: ["src"],
        testCommands: [{ executable: "node", args: testCommand }], timeoutMs: 30_000, maxChangedFiles: 4,
        tirionExecutable: "nightbench-worker-test", dockerImage: image, sandboxMemory: "128m", sandboxCpus: 0.5 };
      const workerCapabilities = createDockerWorkerCapabilities(workerConfiguration, {
        createSandbox: (policy) => {
          sandboxPolicies.push(createDockerSandboxPolicy(policy));
          return createDockerSandbox(policy);
        },
      });
      const github = {
        getBranch: async () => ({ exists: false }), findPullRequest: async () => ({ exists: false }),
        createBranch: async () => {},
        pushBranch: async ({ branch }) => ({ published: true, branch, commitSha: "a".repeat(40) }),
        createPullRequest: async () => { gatekeeperSubmissions += 1; return { id: 7 }; },
        waitForRequiredChecks: async () => [{ name: "unit", status: "passed" }],
      };
      const orchestrator = createNightBenchOrchestrator({
        plannerConfiguration: { allowedRepositories: ["acme/app"], enabledJobTypes: ["maintenance"],
          maxTasksPerRun: 2, allowedTaskPaths: ["src"] },
        workerConfiguration,
        inspectorPolicy: { allowedPaths: ["src"], requiredTests: ["node"], maxChangedFiles: 4 },
        gatekeeperOptions: { requiredChecks: ["unit"] },
        reporterOptions: { outputDirectory }, dataDirectory,
        capabilities: { worker: workerCapabilities, github,
          sonarqube: { waitForQualityGate: async () => ({ status: "PASSED", verified: true }) } },
      });
      const success = await orchestrator.run({ runId: "docker-worker-success", candidates: [
        { taskId: "docker-e2e-task", jobType: "maintenance", repository: "acme/app", paths: ["src/feature.js"] },
      ], baseBranch: "main", title: "Docker worker test", body: "Harmless fixture" });
      assert.equal(success.status, "completed");
      assert.equal(success.tasks[0].inspection.status, "pass");
      assert.equal(success.tasks[0].inspection.pass, true);
      assert.deepEqual(success.tasks[0].worker.tests.map(({ executable, status, exitCode }) => ({ executable, status, exitCode })), [
        { executable: "node", status: "passed", exitCode: 0 },
      ]);
      assert.equal(success.tasks[0].gatekeeper.status, "approved_for_human_review");
      assert.equal(gatekeeperSubmissions, 1);
      assert.equal(JSON.stringify(success).includes(SYNTHETIC_TEST_SECRET), false);
      assert.equal(JSON.stringify(sandboxPolicies).includes(SYNTHETIC_TEST_SECRET), false);
      assert.equal(sandboxPolicies.length, 2);
      for (const policy of sandboxPolicies) {
        assert.equal(policy.mode, "docker");
        assert.equal(policy.network, "none");
        assert.equal(policy.inheritEnv, false);
        assert.deepEqual(policy.env, {});
        assert.deepEqual(policy.secretEnv, []);
        assert.equal(policy.memory, "128m");
        assert.equal(policy.cpus, 0.5);
      }
      const worktreeName = (await readdir(workspaceRoot)).find((name) => name.startsWith("docker-e2e-task-"));
      assert.ok(worktreeName, "Worker must create an assigned Git worktree");
      const evidence = await readFile(path.join(workspaceRoot, worktreeName, "src", "feature.js"), "utf8");
      assert.match(evidence, /secret: "absent"/);
      assert.match(evidence, /network: "loopback-only"/);
      assert.match(evidence, /memory: "134217728"/);
      assert.match(evidence, /cpu: "50000 100000"/);
      assert.equal(await readFile(path.join(repositoryPath, "src", "feature.js"), "utf8"), "export const original = true;\\n");
      assert.equal((await git(repositoryPath, "branch", "--show-current")).stdout.trim(), "feature");

      const failed = await orchestrator.run({ runId: "docker-worker-failed", candidates: [
        { taskId: "docker-e2e-failure", jobType: "maintenance", repository: "acme/app", paths: ["src/feature.js"] },
      ], baseBranch: "main", title: "Expected failed container task", body: "Harmless fixture" });
      assert.equal(failed.status, "failed");
      assert.equal(failed.tasks[0].worker.reason, "tirion_failed");
      assert.equal(JSON.stringify(failed).includes(SYNTHETIC_TEST_SECRET), false);
      assert.equal(gatekeeperSubmissions, 1, "failed Docker work must never reach Gatekeeper approval");
    } finally {
      if (previousSecret === undefined) delete process.env.NIGHTBENCH_TEST_SECRET;
      else process.env.NIGHTBENCH_TEST_SECRET = previousSecret;
      try { await docker("image", "rm", image); } catch {}
      await rm(root, { recursive: true, force: true });
    }
  });
