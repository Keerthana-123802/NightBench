import { createGitWorkspace } from "./git-workspace.js";
import { createDockerSandbox, runInDockerSandbox } from "./omega-docker-sandbox.js";
import { createFailingTestFixer } from "../jobs/failing-test-fixer.js";

const TEST_PATH_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateRuntimeConfiguration(configuration) {
  if (!isRecord(configuration)) throw new TypeError("configuration must be an object");
  if (!Array.isArray(configuration.testPaths) || configuration.testPaths.length !== configuration.testCommands?.length) {
    throw new TypeError("testPaths must provide one trusted path for each testCommands entry");
  }

  for (const [index, value] of configuration.testPaths.entries()) {
    if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/") ||
      value.split("/").some((part) => !part || part === "." || part === "..") ||
      !configuration.allowedPaths?.some((root) => value === root || value.startsWith(`${root}/`)) ||
      !TEST_PATH_PATTERN.test(value)) {
      throw new TypeError(`testPaths[${index}] must be an allowed relative test path`);
    }
  }

  return configuration.testPaths;
}

export function createFailingTestFixerRuntime(configuration, injected = {}) {
  const testPaths = validateRuntimeConfiguration(configuration);

  const gitWorkspace = createGitWorkspace({
    repositoryPath: configuration.repositoryPath,
    workspaceRoot: configuration.workspaceRoot,
    allowedPaths: [...configuration.allowedPaths],
    timeoutMs: configuration.timeoutMs,
    testCommands: configuration.testCommands.map((command) => ({
      executable: command.executable,
      args: [...command.args],
    })),
  });

  const sandboxFactory = injected.createSandbox ?? createDockerSandbox;

  const sandboxFor = (cwd, timeoutMs) => sandboxFactory({
    image: configuration.dockerImage,
    root: cwd,
    timeoutMs,
    memory: configuration.sandboxMemory ?? "512m",
    cpus: configuration.sandboxCpus ?? 1,
  });

  const invokeTirion = injected.invokeTirion ?? (async ({ executable, args, cwd, timeoutMs }) =>
    runInDockerSandbox({
      sandbox: sandboxFor(cwd, timeoutMs),
      command: executable,
      args,
      cwd,
      timeoutMs,
    }));

  const runTest = injected.runTest ?? (async ({ executable, args, cwd, timeoutMs }) =>
    runInDockerSandbox({
      sandbox: sandboxFor(cwd, timeoutMs),
      command: executable,
      args,
      cwd,
      timeoutMs,
    }));

  if (typeof invokeTirion !== "function" || typeof runTest !== "function") {
    throw new TypeError("injected Tirion and test capabilities must be functions");
  }

  const capabilities = {
    async inspectRepository(request = {}) {
      if (request.stagedOnly && request.taskId) {
        const workspace = await gitWorkspace.getWorkspaceForTask({
          taskId: request.taskId,
        });

        return gitWorkspace.inspectRepository({
          ...request,
          workspacePath: workspace.path,
        });
      }

      const report = await gitWorkspace.inspectRepository(request);

      if (request.stagedOnly) return report;

      if (!Array.isArray(report.tests) || report.tests.length !== testPaths.length) {
        throw new Error("Git workspace test results do not match trusted testPaths");
      }

      return {
        ...report,
        tests: report.tests.map((result, index) => ({
          ...result,
          path: testPaths[index],
        })),
      };
    },

    async prepareWorkspace(request) {
      return gitWorkspace.prepareWorkspace({
        ...request,
        ...(configuration.baseRef ? { baseRef: configuration.baseRef } : {}),
      });
    },

    invokeTirion(request) {
      if (!isRecord(request) || request.executable !== configuration.tirionExecutable ||
        !Array.isArray(request.args) || request.args.length !== 4 ||
        request.args[0] !== "--prompt" ||
        typeof request.args[1] !== "string" ||
        request.args[2] !== "--timeout" ||
        !Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs < 1 ||
        request.args[3] !== String(Math.ceil(request.timeoutMs / 1000))) {
        throw new Error("Tirion invocation does not match the configured executable interface");
      }

      return invokeTirion({
        ...request,
        args: [...request.args],
      });
    },

    runTest(request) {
      const configured = configuration.testCommands.find((command) =>
        command.executable === request?.executable &&
        Array.isArray(request.args) &&
        command.args.length === request.args.length &&
        command.args.every((arg, index) => arg === request.args[index])
      );

      if (!configured ||
        !Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs < 1 ||
        typeof request.cwd !== "string") {
        throw new Error("test invocation does not match trusted operator configuration");
      }

      return runTest({
        executable: configured.executable,
        args: [...configured.args],
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
      });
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
      if (!isRecord(task) || !isRecord(worked) ||
        typeof worked.workspacePath !== "string") {
        throw new TypeError("Job 1 worktree evidence is unavailable");
      }

      return gitWorkspace.readStructuredChange({
        workspacePath: worked.workspacePath,
        allowedPaths: configuration.allowedPaths,
      });
    },

    async assertChangeUnchanged(task, worked, snapshot) {
      const current = await gitWorkspace.readStructuredChange({
        workspacePath: worked.workspacePath,
        allowedPaths: configuration.allowedPaths,
      });

      if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
        throw new Error("worktree changed after Inspector snapshot");
      }

      return true;
    },

    async cleanupWorkspace(request) {
      return gitWorkspace.cleanupWorkspace(request);
    },
  });
}

export function createDockerWorkerCapabilities(configuration, injected = {}) {
  if (!isRecord(configuration) ||
    typeof configuration.dockerImage !== "string" ||
    !configuration.dockerImage.trim()) {
    throw new TypeError("dockerImage must be configured for the Worker Docker sandbox");
  }

  if (!Array.isArray(configuration.testCommands) || !configuration.testCommands.length) {
    throw new TypeError("testCommands must be non-empty for Worker validation");
  }

  const gitWorkspace = createGitWorkspace({
    repositoryPath: configuration.repositoryPath,
    workspaceRoot: configuration.workspaceRoot,
    allowedPaths: [...configuration.allowedPaths],
    timeoutMs: configuration.timeoutMs,
    testCommands: configuration.testCommands.map((command) => ({
      executable: command.executable,
      args: [...command.args],
    })),
  });

  const sandboxFactory = injected.createSandbox ?? createDockerSandbox;

  const execute = injected.execute ?? (async (request) =>
    runInDockerSandbox({
      sandbox: sandboxFactory({
        image: configuration.dockerImage,
        root: request.cwd,
        timeoutMs: request.timeoutMs,
        memory: configuration.sandboxMemory ?? "512m",
        cpus: configuration.sandboxCpus ?? 1,
      }),
      command: request.executable,
      args: request.args,
      cwd: request.cwd,
      timeoutMs: request.timeoutMs,
    }));

  return Object.freeze({
    prepareWorkspace: (request = {}) =>
      gitWorkspace.prepareWorkspace({
        ...request,
        ...(configuration.baseRef ? { baseRef: configuration.baseRef } : {}),
      }),

    invokeTirion: (request) => {
      if (request.executable !== configuration.tirionExecutable) {
        throw new Error("Tirion executable does not match trusted configuration");
      }

      return execute(request);
    },

    inspectChanges: (request) => gitWorkspace.inspectChanges(request),

    runTest: (request) => {
      const command = configuration.testCommands.find((item) =>
        item.executable === request.executable &&
        item.args.length === request.args.length &&
        item.args.every((arg, index) => arg === request.args[index])
      );

      if (!command) {
        throw new Error("test invocation does not match trusted operator configuration");
      }

      return execute(request);
    },

    async getStructuredChange({ task, worker } = {}) {
      if (!isRecord(task) || typeof task.taskId !== "string") {
        throw new TypeError("task identity is unavailable");
      }

      const workspace = await gitWorkspace.getWorkspaceForTask({
        taskId: task.taskId,
      });

      if (worker?.branch && worker.branch !== workspace.branch) {
        throw new Error("Worker branch does not match the owned task worktree");
      }

      return gitWorkspace.readStructuredChange({
        workspacePath: workspace.path,
        allowedPaths: configuration.allowedPaths,
      });
    },

    async assertChangeUnchanged({ task, worker, change } = {}) {
      if (!isRecord(task) || typeof task.taskId !== "string") {
        throw new TypeError("task identity is unavailable");
      }

      const workspace = await gitWorkspace.getWorkspaceForTask({
        taskId: task.taskId,
      });

      if (worker?.branch && worker.branch !== workspace.branch) {
        throw new Error("Worker branch does not match the owned task worktree");
      }

      const current = await gitWorkspace.readStructuredChange({
        workspacePath: workspace.path,
        allowedPaths: configuration.allowedPaths,
      });

      if (JSON.stringify(current) !== JSON.stringify(change)) {
        throw new Error("worktree changed after Inspector snapshot");
      }

      return true;
    },
  });
}

export default createFailingTestFixerRuntime;