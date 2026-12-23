import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  configurationFromEnvironment,
  createProductionBootstrap,
} from "../src/core/production-bootstrap.js";
import { parseProductionArguments, runProduction } from "../src/production-main.js";

function validConfiguration(overrides = {}) {
  return {
    repositoryPath: "C:\\repository",
    workspaceRoot: "C:\\worktrees",
    dataDirectory: "C:\\nightbench-data",
    reportOutputDirectory: "C:\\nightbench-data\\reports",
    repository: "acme/app",
    baseRef: "main",
    githubToken: "github-secret",
    sonarqubeUrl: "https://sonar.example.com",
    sonarqubeToken: "sonar-secret",
    sonarqubeProjectKey: "nightbench-app",
    dockerImage: "nightbench-production",
    tirionExecutable: "/opt/tirion/bin/tirion",
    allowedPaths: ["src", "docs"],
    testPaths: ["tests/unit.test.js"],
    testCommands: [{ executable: "node", args: ["--test", "tests/unit.test.js"] }],
    requiredChecks: ["unit"],
    timeoutMs: 30000,
    maxChangedFiles: 10,
    ...overrides,
  };
}

test("production bootstrap wires explicit real adapters and all three jobs", () => {
  let planCreated = false;
  const orchestrator = {
    run: async () => {
      planCreated = true;
      return { status: "completed" };
    },
  };
  const githubPullRequests = { pushBranch: () => ({ published: true }) };
  const sonarqube = { waitForQualityGate: () => ({ status: "PASSED", verified: true }) };
  const workerCapabilities = { prepareWorkspace: async () => ({}) };
  const job1 = { findWork: async () => ({ status: "ready", tasks: [] }) };
  const job2 = { findWork: async () => ({ status: "ready", tasks: [] }) };
  const job3 = { findWork: async () => ({ status: "ready", tasks: [] }) };

  const bootstrap = createProductionBootstrap(validConfiguration(), {
    orchestrator,
    githubPullRequests,
    sonarqube,
    workerCapabilities,
    job1,
    job2,
    job3,
  });

  assert.equal(bootstrap.orchestrator, orchestrator);
  assert.equal(bootstrap.github, githubPullRequests);
  assert.equal(bootstrap.sonarqube, sonarqube);
  assert.equal(bootstrap.job1, job1);
  assert.equal(bootstrap.job2, job2);
  assert.equal(bootstrap.job3, job3);
  assert.equal(bootstrap.configuration.baseRef, "main");
  assert.equal(bootstrap.configuration.tirionStatus, "UNVERIFIED");
  assert.equal(planCreated, false);
});

test("production bootstrap rejects missing configuration and fixture Tirion executables", () => {
  assert.throws(
    () => createProductionBootstrap(validConfiguration({ repositoryPath: "" })),
    /repositoryPath is required/
  );
  assert.throws(
    () => createProductionBootstrap(validConfiguration({
      tirionExecutable: "/usr/local/bin/nightbench-worker-test",
    })),
    /fixture Tirion/
  );
  assert.throws(
    () => createProductionBootstrap(validConfiguration({ testPaths: ["tests/unit.test.js"], testCommands: [] })),
    /testCommands/
  );
});

test("environment configuration and production CLI arguments are explicit", async () => {
  const environment = {
    NIGHTBENCH_REPOSITORY_PATH: "/repo",
    NIGHTBENCH_WORKSPACE_ROOT: "/worktrees",
    NIGHTBENCH_DATA_DIRECTORY: "/data",
    NIGHTBENCH_REPOSITORY: "acme/app",
    NIGHTBENCH_BASE_REF: "main",
    GITHUB_TOKEN: "github-secret",
    SONARQUBE_URL: "https://sonar.example.com",
    SONARQUBE_TOKEN: "sonar-secret",
    SONARQUBE_PROJECT_KEY: "nightbench-app",
    NIGHTBENCH_DOCKER_IMAGE: "nightbench-production",
    NIGHTBENCH_TIRION_EXECUTABLE: "/opt/tirion/bin/tirion",
    NIGHTBENCH_ALLOWED_PATHS: "src,docs",
    NIGHTBENCH_TEST_PATHS: "tests/unit.test.js",
    NIGHTBENCH_TEST_COMMANDS: JSON.stringify([
      { executable: "node", args: ["--test", "tests/unit.test.js"] },
    ]),
    NIGHTBENCH_REQUIRED_CHECKS: "unit,integration",
  };
  const configuration = configurationFromEnvironment(environment);
  assert.deepEqual(configuration.allowedPaths, ["src", "docs"]);
  assert.deepEqual(configuration.requiredChecks, ["unit", "integration"]);
  assert.equal(configuration.testCommands[0].executable, "node");

  assert.deepEqual(
    parseProductionArguments(["--run-id", "run-1", "--candidates", "[]"]),
    { "run-id": "run-1", candidates: "[]" }
  );
  assert.throws(
    () => parseProductionArguments(["--run-id"]),
    /requires a value/
  );
});

test("production entry invokes the orchestrator with a configured run", async () => {
  const fakeOrchestrator = {
    run: async (input) => {
      assert.equal(input.runId, "run-1");
      assert.deepEqual(input.candidates, []);
      assert.equal(input.baseBranch, "main");
      return { status: "completed", runId: input.runId };
    },
  };
  await assert.rejects(
    runProduction(["--candidates", "[]"], {
      ...validEnvironment(),
    }),
    /--run-id/
  );

  const result = await runProduction(
    ["--run-id", "run-1", "--candidates", "[]"],
    validEnvironment(),
    {
      orchestrator: fakeOrchestrator,
      workerCapabilities: { prepareWorkspace: async () => ({}) },
      job1: { findWork: async () => ({ status: "ready", tasks: [] }) },
      job2: { findWork: async () => ({ status: "ready", tasks: [] }) },
      job3: { findWork: async () => ({ status: "ready", tasks: [] }) },
      githubPullRequests: { pushBranch: async () => ({}) },
      sonarqube: { waitForQualityGate: async () => ({ status: "PASSED", verified: true }) },
    }
  );
  assert.equal(result.status, "completed");
});

function validEnvironment() {
  return {
    NIGHTBENCH_REPOSITORY_PATH: "C:\\repository",
    NIGHTBENCH_WORKSPACE_ROOT: "C:\\worktrees",
    NIGHTBENCH_DATA_DIRECTORY: "C:\\data",
    NIGHTBENCH_REPOSITORY: "acme/app",
    NIGHTBENCH_BASE_REF: "main",
    NIGHTBENCH_BASE_BRANCH: "main",
    GITHUB_TOKEN: "github-secret",
    SONARQUBE_URL: "https://sonar.example.com",
    SONARQUBE_TOKEN: "sonar-secret",
    SONARQUBE_PROJECT_KEY: "nightbench-app",
    NIGHTBENCH_DOCKER_IMAGE: "nightbench-production",
    NIGHTBENCH_TIRION_EXECUTABLE: "/opt/tirion/bin/tirion",
    NIGHTBENCH_ALLOWED_PATHS: "src,tests",
    NIGHTBENCH_TEST_PATHS: "tests/unit.test.js",
    NIGHTBENCH_TEST_COMMANDS: JSON.stringify([
      { executable: "node", args: ["--test", "tests/unit.test.js"] },
    ]),
    NIGHTBENCH_REQUIRED_CHECKS: "unit",
  };
}

test("HTML decor and Docker fixtures contain no focus-hiding or root-only regressions", async () => {
  for (const file of ["index.html"]) {
    const html = await readFile(file, "utf8");
    assert.doesNotMatch(html, /<canvas[^>]*aria-hidden=["']true["']/i);
    assert.doesNotMatch(html, /<canvas[^>]*role=/i);
  }
  const original = await readFile("NightBench-original.html", "utf8");
  assert.match(original, /url=index\.html/);

  for (const file of [
    "tests/fixtures/docker/Worker.Dockerfile",
    "tests/fixtures/docker/DocumentationFixer.Dockerfile",
  ]) {
    const dockerfile = await readFile(file, "utf8");
    assert.match(dockerfile, /^USER nightbench$/m);
  }
});
