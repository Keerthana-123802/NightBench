import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createOrchestrator } from "../src/core/orchestrator.js";
import { createInspector } from "../src/agents/inspector.js";
import { createGatekeeper } from "../src/agents/gatekeeper.js";
import { createReporter } from "../src/agents/reporter.js";
import { createDocumentationCodeSampleFixerRuntime } from "../src/integrations/documentation-code-sample-fixer-runtime.js";
import { createDockerSandbox, createDockerSandboxPolicy } from "../src/integrations/omega-docker-sandbox.js";

const execFileAsync = promisify(execFile);

async function docker(...args) {
  return execFileAsync("docker", args, {
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true
  });
}

async function git(cwd, ...args) {
  return execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
}

test("Job 3 E2E: real Omega Docker runtime repairs approved documentation and passes inspection", async (t) => {
  try {
    await docker("info", "--format", "{{.ServerVersion}}");
    await docker("image", "inspect", "node:22-alpine");
  } catch (error) {
    t.skip(error.stderr?.trim() || error.message || "Docker unavailable");
    return;
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-job3-docker-"));
  const repositoryPath = path.join(root, "repo");
  const workspaceRoot = path.join(root, "worktrees");
  const dataDirectory = path.join(root, "data");
  const outputDirectory = path.join(root, "reports");
  const image = `nightbench-docfix-e2e-${randomUUID().replaceAll("-", "").slice(0, 16)}`;

  let gatekeeperSubmissions = 0;
  const policies = [];

  try {
    await mkdir(path.join(repositoryPath, "docs"), { recursive: true });

    await git(repositoryPath, "init", "-b", "feature");
    await git(repositoryPath, "config", "user.name", "NightBench Job 3 E2E");
    await git(repositoryPath, "config", "user.email", "job3-e2e@example.invalid");

    await writeFile(
      path.join(repositoryPath, "README.md"),
      "[Guide](docs/guide.md)\n"
    );
    await writeFile(
      path.join(repositoryPath, "docs", "Guide.md"),
      "# Guide\n"
    );

    await git(repositoryPath, "add", ".");
    await git(repositoryPath, "commit", "-m", "initial documentation fixture");

    await docker(
      "build",
      "--file",
      path.resolve("tests/fixtures/docker/DocumentationFixer.Dockerfile"),
      "--tag",
      image,
      path.resolve("tests/fixtures/docker")
    );

    const runtime = createDocumentationCodeSampleFixerRuntime({
      repositoryPath,
      workspaceRoot,
      allowedPaths: ["README.md", "docs"],
      dockerImage: image,
      tirionExecutable: "/usr/local/bin/nightbench-docfix-test",
      timeoutMs: 30000,
      maxChangedFiles: 2,
      sandboxMemory: "128m",
      sandboxCpus: 0.5
    }, {
      createSandbox: (options) => {
        policies.push(createDockerSandboxPolicy(options));
        return createDockerSandbox(options);
      }
    });

    const inspector = createInspector({
      allowedPaths: ["README.md", "docs"],
      requiredTests: ["documentation-check"],
      maxChangedFiles: 2
    });

    const github = {
      getBranch: async () => ({ exists: false }),
      findPullRequest: async () => ({ exists: false }),
      createBranch: async () => {},
      pushBranch: async ({ branch }) => ({ published: true, branch, commitSha: "a".repeat(40) }),
      createPullRequest: async () => {
        gatekeeperSubmissions += 1;
        return { id: 101 };
      },
      waitForRequiredChecks: async () => [
        { name: "unit", status: "passed" }
      ]
    };

    const sonarqube = {
      waitForQualityGate: async () => ({
        status: "PASSED",
        verified: true
      })
    };

    const gatekeeper = createGatekeeper({
      github,
      sonarqube,
      inspector,
      requiredChecks: ["unit"]
    });

    const orchestrator = createOrchestrator({
      planner: {
        plan: () => ({ selected: [], rejected: [] })
      },
      worker: {
        run: async () => {
          throw new Error("Generic Worker must not handle Job 3 tasks");
        }
      },
      inspector,
      gatekeeper,
      reporter: createReporter({ outputDirectory }),
      dataDirectory,
      capabilities: { job3: runtime }
    });

    const result = await orchestrator.run({
      runId: "job3-docker-e2e",
      candidates: [],
      baseBranch: "main",
      title: "Documentation repair E2E",
      body: "Disposable local E2E fixture"
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].status, "completed");
    assert.equal(result.tasks[0].worker.status, "staged");
    assert.equal(result.tasks[0].inspection.status, "pass");
    assert.equal(result.tasks[0].inspection.pass, true);
    assert.equal(result.tasks[0].gatekeeper.status, "approved_for_human_review");
    assert.equal(gatekeeperSubmissions, 1);

    const worktreePath = result.tasks[0].workspacePath;
    assert.ok(worktreePath, "Job 3 should provide its owned worktree");

    const repaired = await readFile(
      path.join(worktreePath, "README.md"),
      "utf8"
    );
    assert.equal(repaired, "[Guide](docs/Guide.md)\n");

    const original = await readFile(
      path.join(repositoryPath, "README.md"),
      "utf8"
    );
    assert.equal(original, "[Guide](docs/guide.md)\n");

    assert.ok(policies.length >= 1);
    for (const policy of policies) {
      assert.equal(policy.mode, "docker");
      assert.equal(policy.network, "none");
      assert.equal(policy.inheritEnv, false);
      assert.deepEqual(policy.env, {});
      assert.deepEqual(policy.secretEnv, []);
      assert.equal(policy.memory, "128m");
      assert.equal(policy.cpus, 0.5);
    }
  } finally {
    try {
      await docker("image", "rm", image);
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});
