import { createNightBenchOrchestrator } from "./orchestrator.js";
import { createGithubIssuesClient } from "../integrations/github-issues.js";
import { createGithubIssueTriageRuntime } from "../integrations/github-issue-triage-runtime.js";
import { createGithubPullRequestsClient } from "../integrations/github-pull-requests.js";
import { createSonarQubeClient } from "../integrations/sonarqube.js";
import { createFailingTestFixerRuntime, createDockerWorkerCapabilities } from "../integrations/failing-test-fixer-runtime.js";
import { createDocumentationCodeSampleFixerRuntime } from "../integrations/documentation-code-sample-fixer-runtime.js";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(configuration, name) {
  if (typeof configuration[name] !== "string" || !configuration[name].trim()) {
    throw new TypeError(`${name} is required`);
  }
  return configuration[name].trim();
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function stringList(value, name) {
  if (!Array.isArray(value) || !value.length ||
    value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new TypeError(`${name} must be a non-empty string array`);
  }
  if (new Set(value).size !== value.length) {
    throw new TypeError(`${name} must not contain duplicates`);
  }
  return [...value];
}

export function createProductionBootstrap(configuration = {}, injected = {}) {
  if (!isRecord(configuration)) throw new TypeError("configuration must be an object");

  const repositoryPath = requiredString(configuration, "repositoryPath");
  const workspaceRoot = requiredString(configuration, "workspaceRoot");
  const dataDirectory = requiredString(configuration, "dataDirectory");
  const repository = requiredString(configuration, "repository");
  const baseRef = requiredString(configuration, "baseRef");
  const githubToken = requiredString(configuration, "githubToken");
  const sonarqubeUrl = requiredString(configuration, "sonarqubeUrl");
  const sonarqubeToken = requiredString(configuration, "sonarqubeToken");
  const sonarqubeProjectKey = requiredString(configuration, "sonarqubeProjectKey");
  const dockerImage = requiredString(configuration, "dockerImage");
  const tirionExecutable = requiredString(configuration, "tirionExecutable");
  if ([
    "/usr/local/bin/nightbench-worker-test",
    "/usr/local/bin/nightbench-docfix-test",
  ].includes(tirionExecutable)) {
    throw new TypeError("fixture Tirion executables are not permitted in production");
  }
  const allowedPaths = stringList(configuration.allowedPaths, "allowedPaths");
  const testPaths = stringList(configuration.testPaths, "testPaths");
  const testCommands = configuration.testCommands;
  if (!Array.isArray(testCommands) || !testCommands.length ||
    testCommands.some((command) =>
      !isRecord(command) ||
      typeof command.executable !== "string" ||
      !command.executable.trim() ||
      !Array.isArray(command.args) ||
      command.args.some((arg) => typeof arg !== "string"))) {
    throw new TypeError("testCommands must contain executable and argument arrays");
  }
  if (testPaths.length !== testCommands.length) {
    throw new TypeError("testPaths must match testCommands");
  }

  const timeoutMs = positiveInteger(configuration.timeoutMs ?? 30000, "timeoutMs");
  const maxChangedFiles = positiveInteger(configuration.maxChangedFiles ?? 10, "maxChangedFiles");
  const maxTasksPerRun = positiveInteger(configuration.maxTasksPerRun ?? 10, "maxTasksPerRun");
  const requiredChecks = stringList(configuration.requiredChecks, "requiredChecks");
  const enabledJobTypes = configuration.enabledJobTypes ?? [
    "maintenance",
    "failing_test_fixer",
    "documentation_code_sample_fixer",
    "github_issue_triage",
  ];
  const allowedRepositories = configuration.allowedRepositories ?? [repository];
  const fetchImpl = injected.fetchImpl ?? globalThis.fetch;

  const githubIssues = injected.githubIssues ??
    createGithubIssuesClient({
      token: githubToken,
      fetchImpl,
      timeoutMs,
    });
  const githubPullRequests = injected.githubPullRequests ??
    createGithubPullRequestsClient({
      token: githubToken,
      fetchImpl,
      timeoutMs,
      publisherConfiguration: {
        repositoryPath,
        workspaceRoot,
        allowedPaths,
        baseRef,
        repository,
        timeoutMs,
      },
    });
  const sonarqube = injected.sonarqube ??
    createSonarQubeClient({
      apiUrl: sonarqubeUrl,
      token: sonarqubeToken,
      projectKey: sonarqubeProjectKey,
      fetchImpl,
      timeoutMs,
    });

  const workerConfiguration = {
    repositoryPath,
    workspaceRoot,
    allowedPaths,
    testCommands: testCommands.map((command) => ({
      executable: command.executable,
      args: [...command.args],
    })),
    timeoutMs,
    maxChangedFiles,
    tirionExecutable,
    dockerImage,
    sandboxMemory: configuration.sandboxMemory ?? "512m",
    sandboxCpus: configuration.sandboxCpus ?? 1,
  };
  const workerCapabilities = injected.workerCapabilities ??
    createDockerWorkerCapabilities(workerConfiguration);

  const job1Configuration = {
    repositoryPath,
    workspaceRoot,
    allowedPaths,
    testPaths,
    testCommands: workerConfiguration.testCommands,
    timeoutMs,
    maxChangedFiles,
    tirionExecutable,
    dockerImage,
    sandboxMemory: workerConfiguration.sandboxMemory,
    sandboxCpus: workerConfiguration.sandboxCpus,
    baseRef,
  };
  const job1 = injected.job1 ??
    createFailingTestFixerRuntime(job1Configuration);

  const job3 = injected.job3 ??
    createDocumentationCodeSampleFixerRuntime({
      repositoryPath,
      workspaceRoot,
      allowedPaths,
      dockerImage,
      tirionExecutable,
      timeoutMs,
      maxChangedFiles,
      sandboxMemory: workerConfiguration.sandboxMemory,
      sandboxCpus: workerConfiguration.sandboxCpus,
      baseRef,
    });

  const job2 = injected.job2 ??
    createGithubIssueTriageRuntime({
      repositories: allowedRepositories,
      maxIssuesPerRepository: configuration.maxIssuesPerRepository ?? 100,
      token: githubToken,
      timeoutMs,
    }, {
      github: githubIssues,
    });

  const orchestrator = injected.orchestrator ??
    createNightBenchOrchestrator({
      plannerConfiguration: {
        allowedRepositories,
        enabledJobTypes,
        maxTasksPerRun,
        allowedTaskPaths: allowedPaths,
      },
      workerConfiguration,
      inspectorPolicy: {
        allowedPaths,
        requiredTests: configuration.requiredTestNames ??
          testCommands.map((command) => command.executable),
        maxChangedFiles,
      },
      gatekeeperOptions: { requiredChecks },
      reporterOptions: {
        outputDirectory: configuration.reportOutputDirectory ??
          `${dataDirectory}/reports`,
      },
      dataDirectory,
      capabilities: {
        github: githubPullRequests,
        sonarqube,
        worker: workerCapabilities,
        job1,
        job2,
        job3,
        reportEvidence: {
          github: { verified: false, pullRequests: [] },
          ci: { verified: false, tests: [] },
          sonarqube: { verified: false, status: "UNKNOWN" },
        },
      },
    });

  return Object.freeze({
    orchestrator,
    github: githubPullRequests,
    githubIssues,
    sonarqube,
    workerCapabilities,
    job1,
    job2,
    job3,
    configuration: Object.freeze({
      repository,
      repositoryPath,
      workspaceRoot,
      dataDirectory,
      baseRef,
      allowedPaths: [...allowedPaths],
      tirionExecutable,
      tirionStatus: "UNVERIFIED",
    }),
  });
}

export function configurationFromEnvironment(environment = process.env) {
  function list(name) {
    const value = environment[name];
    return typeof value === "string" && value.trim()
      ? value.split(",").map((item) => item.trim()).filter(Boolean)
      : null;
  }

  function integer(name, fallback) {
    if (environment[name] === undefined) return fallback;
    const value = Number(environment[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  const testCommandsJson = environment.NIGHTBENCH_TEST_COMMANDS;
  let testCommands = null;
  if (typeof testCommandsJson === "string" && testCommandsJson.trim()) {
    try {
      testCommands = JSON.parse(testCommandsJson);
    } catch {
      throw new TypeError("NIGHTBENCH_TEST_COMMANDS must be valid JSON");
    }
  }

  return {
    repositoryPath: environment.NIGHTBENCH_REPOSITORY_PATH,
    workspaceRoot: environment.NIGHTBENCH_WORKSPACE_ROOT,
    dataDirectory: environment.NIGHTBENCH_DATA_DIRECTORY,
    reportOutputDirectory: environment.NIGHTBENCH_REPORT_OUTPUT_DIRECTORY,
    repository: environment.NIGHTBENCH_REPOSITORY,
    baseRef: environment.NIGHTBENCH_BASE_REF,
    githubToken: environment.GITHUB_TOKEN,
    sonarqubeUrl: environment.SONARQUBE_URL,
    sonarqubeToken: environment.SONARQUBE_TOKEN,
    sonarqubeProjectKey: environment.SONARQUBE_PROJECT_KEY,
    dockerImage: environment.NIGHTBENCH_DOCKER_IMAGE,
    tirionExecutable: environment.NIGHTBENCH_TIRION_EXECUTABLE,
    allowedPaths: list("NIGHTBENCH_ALLOWED_PATHS"),
    testPaths: list("NIGHTBENCH_TEST_PATHS"),
    testCommands,
    requiredChecks: list("NIGHTBENCH_REQUIRED_CHECKS"),
    requiredTestNames: list("NIGHTBENCH_REQUIRED_TEST_NAMES"),
    allowedRepositories: list("NIGHTBENCH_ALLOWED_REPOSITORIES"),
    enabledJobTypes: list("NIGHTBENCH_ENABLED_JOB_TYPES"),
    maxChangedFiles: integer("NIGHTBENCH_MAX_CHANGED_FILES", 10),
    maxTasksPerRun: integer("NIGHTBENCH_MAX_TASKS_PER_RUN", 10),
    maxIssuesPerRepository: integer("NIGHTBENCH_MAX_ISSUES_PER_REPOSITORY", 100),
    timeoutMs: integer("NIGHTBENCH_TIMEOUT_MS", 30000),
  };
}

export default createProductionBootstrap;
