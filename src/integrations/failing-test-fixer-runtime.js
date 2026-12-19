import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createGitWorkspace } from "./git-workspace.js";
import { createFailingTestFixer } from "../jobs/failing-test-fixer.js";

const execFileAsync = promisify(execFile);
const TEST_PATH_PATTERN = /(^|\/)(test|tests|__tests__)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runConfiguredExecutable({ executable, args, cwd, timeoutMs }) {
  return execFileAsync(executable, [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  }).then((result) => ({ exitCode: result.code ?? 0, stdout: result.stdout, stderr: result.stderr }))
    .catch((error) => {
      if (Number.isInteger(error.code)) return { exitCode: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
      throw error;
    });
}

function validateRuntimeConfiguration(configuration) {
  if (!isRecord(configuration)) throw new TypeError("configuration must be an object");
  if (!Array.isArray(configuration.testPaths) || configuration.testPaths.length !== configuration.testCommands?.length) {
    throw new TypeError("testPaths must provide one trusted path for each testCommands entry");
  }
  for (const [index, value] of configuration.testPaths.entries()) {
    if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/") ||
      value.split("/").some((part) => !part || part === "." || part === "..") ||
      !configuration.allowedPaths?.some((root) => value === root || value.startsWith(`${root}/`)) || !TEST_PATH_PATTERN.test(value)) {
      throw new TypeError(`testPaths[${index}] must be an allowed relative test path`);
    }
  }
  return configuration.testPaths;
}

/** Compose the local Git adapter and Job 1 with trusted process execution capabilities. */
export function createFailingTestFixerRuntime(configuration, injected = {}) {
  const testPaths = validateRuntimeConfiguration(configuration);
  const gitWorkspace = createGitWorkspace({
    repositoryPath: configuration.repositoryPath,
    workspaceRoot: configuration.workspaceRoot,
    allowedPaths: [...configuration.allowedPaths],
    timeoutMs: configuration.timeoutMs,
    testCommands: configuration.testCommands.map((command) => ({ executable: command.executable, args: [...command.args] })),
  });
  const invokeTirion = injected.invokeTirion ?? runConfiguredExecutable;
  const runTest = injected.runTest ?? runConfiguredExecutable;
  if (typeof invokeTirion !== "function" || typeof runTest !== "function") {
    throw new TypeError("injected Tirion and test capabilities must be functions");
  }

  const capabilities = {
    async inspectRepository(request = {}) {
      if (request.stagedOnly && request.taskId) {
        const workspace = await gitWorkspace.getWorkspaceForTask({ taskId: request.taskId });
        return gitWorkspace.inspectRepository({ ...request, workspacePath: workspace.path });
      }
      const report = await gitWorkspace.inspectRepository(request);
      if (request.stagedOnly) return report;
      if (!Array.isArray(report.tests) || report.tests.length !== testPaths.length) {
        throw new Error("Git workspace test results do not match trusted testPaths");
      }
      return { ...report, tests: report.tests.map((result, index) => ({ ...result, path: testPaths[index] })) };
    },
    async prepareWorkspace(request) {
      return gitWorkspace.prepareWorkspace(request);
    },
    invokeTirion(request) {
      if (!isRecord(request) || request.executable !== configuration.tirionExecutable ||
        !Array.isArray(request.args) || request.args.length !== 4 || request.args[0] !== "--prompt" ||
        typeof request.args[1] !== "string" || request.args[2] !== "--timeout" ||
        !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 ||
        request.args[3] !== String(Math.ceil(request.timeoutMs / 1000))) {
        throw new Error("Tirion invocation does not match the configured executable interface");
      }
      return invokeTirion({ ...request, args: [...request.args] });
    },
    runTest(request) {
      const configured = configuration.testCommands.find((command) => command.executable === request?.executable &&
        Array.isArray(request.args) && command.args.length === request.args.length && command.args.every((arg, index) => arg === request.args[index]));
      if (!configured || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || typeof request.cwd !== "string") {
        throw new Error("test invocation does not match trusted operator configuration");
      }
      return runTest({ executable: configured.executable, args: [...configured.args], cwd: request.cwd, timeoutMs: request.timeoutMs });
    },
    stageChanges: (request) => gitWorkspace.stageChanges(request),
    claimTirionInvocation: (request) => gitWorkspace.claimTirionInvocation(request),
    completeTirionInvocation: (request) => gitWorkspace.completeTirionInvocation(request),
  };

  const fixer = createFailingTestFixer(configuration, capabilities);
  return Object.freeze({
    ...fixer,
    maxChangedFiles: configuration.maxChangedFiles,
    async getStructuredChange(task, worked) {
      if (!isRecord(task) || !isRecord(worked) || typeof worked.workspacePath !== "string") {
        throw new TypeError("Job 1 worktree evidence is unavailable");
      }
      const change = await gitWorkspace.readStructuredChange({ workspacePath: worked.workspacePath, allowedPaths: configuration.allowedPaths });
      return change;
    },
    async assertChangeUnchanged(task, worked, snapshot) {
      const current = await gitWorkspace.readStructuredChange({ workspacePath: worked.workspacePath, allowedPaths: configuration.allowedPaths });
      if (JSON.stringify(current) !== JSON.stringify(snapshot)) throw new Error("worktree changed after Inspector snapshot");
      return true;
    },
    async cleanupWorkspace(request) {
      return gitWorkspace.cleanupWorkspace(request);
    },
  });
}

export default createFailingTestFixerRuntime;
