import { execFile } from "node:child_process";
import {
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createGitWorkspace } from "./git-workspace.js";
import { createDockerSandbox, runInDockerSandbox } from "./omega-docker-sandbox.js";
import { createDocumentationCodeSampleFixer } from "../jobs/documentation-code-sample-fixer.js";

const execFileAsync = promisify(execFile);
const MARKDOWN_PATTERN = /\.(?:md|mdx)$/i;

function normalizeRelative(value) {
  if (typeof value !== "string" || !value ||
    value.includes("\\") || value.startsWith("/")) {
    throw new TypeError("path must be relative POSIX");
  }

  if (value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new TypeError("path traversal is not allowed");
  }

  return value;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);

  return relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative));
}

async function collectDocumentation(root, roots, { maxFiles, maxFileBytes }) {
  const realRoot = await realpath(root);
  const files = [];

  async function visit(relative) {
    const normalized = normalizeRelative(relative);

    if (!roots.some((allowed) =>
      normalized === allowed || normalized.startsWith(`${allowed}/`)
    )) {
      return;
    }

    const absolute = path.resolve(realRoot, ...normalized.split("/"));

    if (!inside(realRoot, absolute)) {
      throw new Error("documentation path escapes repository");
    }

    const metadata = await lstat(absolute);

    if (metadata.isSymbolicLink() ||
      (typeof metadata.isReparsePoint === "function" &&
        metadata.isReparsePoint())) {
      throw new Error("symlink or reparse point in documentation path");
    }

    if (metadata.isDirectory()) {
      for (const entry of (await readdir(absolute)).sort()) {
        await visit(`${normalized}/${entry}`);
      }

      return;
    }

    if (!metadata.isFile() || !MARKDOWN_PATTERN.test(normalized)) return;

    if (files.length >= maxFiles || metadata.size > maxFileBytes) {
      throw new Error("documentation scan limit exceeded");
    }

    const actual = await realpath(absolute);

    if (!inside(realRoot, actual)) {
      throw new Error("documentation file resolves outside repository");
    }

    const content = await readFile(actual, "utf8");

    files.push({ path: normalized, content });
  }

  for (const entry of roots) {
    await visit(entry);
  }

  return { files };
}

async function checkJavaScript(code, timeoutMs) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "nightbench-doc-sample-")
  );

  const filename = path.join(directory, "sample.mjs");

  try {
    await writeFile(filename, code, { flag: "wx" });

    try {
      await execFileAsync(
        process.execPath,
        ["--check", filename],
        {
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        }
      );

      return {
        status: "passed",
        message: "JavaScript syntax is valid.",
      };
    } catch (error) {
      const detail = String(error.stderr || error.stdout || "").trim();
      return {
        status: "failed",
        message: String(
          detail ||
          (/SyntaxError|Unexpected token/i.test(error.message)
            ? error.message
            : "SyntaxError: JavaScript syntax check failed")
        ).slice(0, 400),
      };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function createDocumentationCodeSampleFixerRuntime(
  configuration = {},
  injected = {}
) {
  if (typeof configuration.dockerImage !== "string" ||
    !configuration.dockerImage.trim() ||
    typeof configuration.tirionExecutable !== "string" ||
    !configuration.tirionExecutable.trim()) {
    throw new TypeError("dockerImage and tirionExecutable must be configured");
  }

  const allowedPaths = configuration.allowedPaths?.map((value) =>
    normalizeRelative(value)
  );

  if (!Array.isArray(allowedPaths) || !allowedPaths.length) {
    throw new TypeError("allowedPaths must be configured");
  }

  const timeoutMs = configuration.timeoutMs ?? 30_000;

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be positive");
  }

  const maxChangedFiles = configuration.maxChangedFiles ?? 10;

  if (!Number.isSafeInteger(maxChangedFiles) || maxChangedFiles < 1) {
    throw new TypeError("maxChangedFiles must be positive");
  }

  const workspace = createGitWorkspace({
    repositoryPath: configuration.repositoryPath,
    workspaceRoot: configuration.workspaceRoot,
    allowedPaths,
    testCommands: [],
    timeoutMs,
    maxChangedFileBytes: configuration.maxFileBytes,
  });

  const sandboxFactory = injected.createSandbox ?? createDockerSandbox;

  const invoke = injected.invokeFixer ?? (async ({ prompt, workspacePath }) => {
    const sandbox = sandboxFactory({
      image: configuration.dockerImage,
      root: workspacePath,
      timeoutMs,
      memory: configuration.sandboxMemory ?? "512m",
      cpus: configuration.sandboxCpus ?? 1,
    });

    return runInDockerSandbox({
      sandbox,
      command: configuration.tirionExecutable,
      args: [
        "--prompt",
        prompt,
        "--timeout",
        String(Math.ceil(timeoutMs / 1000)),
      ],
      cwd: workspacePath,
      timeoutMs,
    });
  });

  if (typeof invoke !== "function") {
    throw new TypeError("invokeFixer must be a function");
  }

  const capabilities = {
    async inspectDocumentation({
      workspacePath,
      allowedPaths: requested,
      maxFiles,
      maxFileBytes,
    } = {}) {
      const roots = requested ?? allowedPaths;

      if (!Array.isArray(roots) ||
        roots.some((item) => !allowedPaths.includes(item))) {
        throw new Error("documentation roots exceed trusted configuration");
      }

      let root = path.resolve(configuration.repositoryPath);

      if (workspacePath) {
        await workspace.inspectChanges({
          workspacePath,
          allowedPaths: roots,
        });

        root = workspacePath;
      }

      return collectDocumentation(root, roots, {
        maxFiles,
        maxFileBytes,
      });
    },

    validateCodeSample: ({ language, code } = {}) =>
      language === "js" ||
      language === "javascript" ||
      language === "mjs" ||
      language === "cjs" ||
      language === "node"
        ? checkJavaScript(code, timeoutMs)
        : Promise.resolve({
            status: "passed",
            message: "No configured syntax checker for this language; skipped.",
          }),

    prepareWorkspace: (request = {}) =>
      workspace.prepareWorkspace({
        ...request,
        ...(configuration.baseRef ? { baseRef: configuration.baseRef } : {}),
      }),

    async invokeFixer(request) {
      if (typeof request.prompt !== "string" ||
        !Array.isArray(request.allowedPaths) ||
        request.allowedPaths.some((item) => !allowedPaths.includes(item))) {
        throw new Error("fixer invocation exceeds trusted policy");
      }

      await workspace.claimTirionInvocation({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
      });

      const result = await invoke({
        ...request,
        timeoutMs,
      });

      await workspace.completeTirionInvocation({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
      });

      return result;
    },

    stageChanges: async ({
      taskId,
      workspacePath,
      allowedPaths: requested,
    } = {}) => {
      const actual = await workspace.getWorkspaceForTask({ taskId });

      if (actual.path !== workspacePath) {
        throw new Error("workspace does not match task identity");
      }

      return workspace.stageChanges({
        workspacePath,
        allowedPaths: requested,
      });
    },

    async inspectStagedPaths({
      taskId,
      path: target,
      allowedPaths: requested,
    } = {}) {
      const actual = await workspace.getWorkspaceForTask({ taskId });

      if (!requested?.every((item) => allowedPaths.includes(item))) {
        throw new Error("staged path policy mismatch");
      }

      const report = await workspace.inspectRepository({
        taskId,
        workspacePath: actual.path,
        stagedOnly: true,
        allowedPaths: requested,
      });

      if (target && !report.stagedPaths.includes(target)) {
        return report;
      }

      return report;
    },
  };

  const fixer = createDocumentationCodeSampleFixer(
    configuration,
    capabilities
  );

  return Object.freeze({
    ...fixer,
    maxChangedFiles,

    async getStructuredChange(task, worked) {
      return workspace.readStructuredChange({
        workspacePath: worked.workspacePath,
        allowedPaths,
      });
    },

    async assertChangeUnchanged(task, worked, snapshot) {
      const current = await workspace.readStructuredChange({
        workspacePath: worked.workspacePath,
        allowedPaths,
      });

      if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
        throw new Error("worktree changed after Inspector snapshot");
      }

      return true;
    },

    cleanupWorkspace: (request) => workspace.cleanupWorkspace(request),
  });
}

export default createDocumentationCodeSampleFixerRuntime;