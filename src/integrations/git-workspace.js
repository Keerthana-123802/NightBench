import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROTECTED_BRANCHES = new Set(["main", "develop"]);

function normalizeRelative(value, label) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/") || value.includes("\0")) {
    throw new TypeError(`${label} must be a relative POSIX path`);
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new TypeError(`${label} must not contain empty, '.' or '..' path segments`);
  }
  return parts.join("/");
}

function isWithin(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return stdout;
}

function parseNulList(value) {
  return value.split("\0").filter(Boolean);
}

function validateAllowedPaths(paths, configuredRoots) {
  if (!Array.isArray(paths) || !paths.length) throw new TypeError("allowedPaths must be a non-empty array");
  const normalized = paths.map((entry, index) => normalizeRelative(entry, `allowedPaths[${index}]`));
  if (normalized.some((entry) => !configuredRoots.some((root) => entry === root || entry.startsWith(`${root}/`)))) {
    throw new Error("requested allowed paths exceed configured roots");
  }
  return normalized;
}

function pathAllowed(file, roots) {
  const normalized = normalizeRelative(file, "Git path");
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

/** Create trusted local-Git capabilities for the failing-test fixer. */
export function createGitWorkspace(configuration) {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) throw new TypeError("configuration must be an object");
  for (const name of ["repositoryPath", "workspaceRoot"]) {
    if (typeof configuration[name] !== "string" || !configuration[name].trim()) throw new TypeError(`${name} must be configured`);
  }
  if (!Array.isArray(configuration.allowedPaths) || !configuration.allowedPaths.length) throw new TypeError("allowedPaths must be configured");
  const allowedRoots = configuration.allowedPaths.map((entry, index) => normalizeRelative(entry, `allowedPaths[${index}]`));
  if (new Set(allowedRoots).size !== allowedRoots.length) throw new TypeError("allowedPaths must not contain duplicates");
  if (!Array.isArray(configuration.testCommands) || !configuration.testCommands.length || configuration.testCommands.some((command) =>
    !command || typeof command !== "object" || typeof command.executable !== "string" || !command.executable.trim() ||
    !Array.isArray(command.args) || command.args.some((arg) => typeof arg !== "string"))) {
    throw new TypeError("testCommands must contain configured executable/args");
  }
  if (configuration.timeoutMs !== undefined && (!Number.isSafeInteger(configuration.timeoutMs) || configuration.timeoutMs < 1)) {
    throw new TypeError("timeoutMs must be a positive safe integer");
  }

  const repositorySetting = path.resolve(configuration.repositoryPath);
  const workspaceSetting = path.resolve(configuration.workspaceRoot);
  const createdWorktrees = new Map();
  let initialized;

  async function initialize() {
    if (!initialized) {
      initialized = (async () => {
        const repositoryPath = await realpath(repositorySetting);
        if (!(await stat(repositoryPath)).isDirectory()) throw new Error("repositoryPath must be a directory");
        const top = path.resolve((await runGit(repositoryPath, ["rev-parse", "--show-toplevel"])).trim());
        if (top !== repositoryPath) throw new Error("repositoryPath must be the Git repository root");
        await mkdir(workspaceSetting, { recursive: true });
        const workspaceRoot = await realpath(workspaceSetting);
        if (isWithin(workspaceRoot, repositoryPath) || isWithin(repositoryPath, workspaceRoot)) {
          throw new Error("workspaceRoot must be separate from the repository");
        }
        return { repositoryPath, workspaceRoot };
      })();
    }
    return initialized;
  }

  async function validateWorkspace(workspacePath) {
    if (typeof workspacePath !== "string" || !workspacePath.trim()) throw new TypeError("workspacePath must be configured");
    const { workspaceRoot } = await initialize();
    const resolved = path.resolve(workspacePath);
    if (!isWithin(resolved, workspaceRoot) || resolved === workspaceRoot) throw new Error("workspacePath is outside configured workspaceRoot");
    const actual = await realpath(resolved);
    if (!isWithin(actual, workspaceRoot) || actual !== resolved) throw new Error("workspacePath resolves outside configured workspaceRoot");
    const top = path.resolve((await runGit(actual, ["rev-parse", "--show-toplevel"])).trim());
    if (top !== actual) throw new Error("workspacePath must be the worktree root");
    return actual;
  }

  async function changedPaths(workspacePath) {
    const tracked = parseNulList(await runGit(workspacePath, ["diff", "--name-only", "-z", "--no-renames", "HEAD"]));
    const untracked = parseNulList(await runGit(workspacePath, ["ls-files", "--others", "--exclude-standard", "-z"]));
    return [...new Set([...tracked, ...untracked])].sort();
  }

  async function requireOwnedWorkspace(workspacePath) {
    const actual = await validateWorkspace(workspacePath);
    const ownership = createdWorktrees.get(actual);
    if (!ownership) throw new Error("worktree was not created by this adapter");
    const branch = (await runGit(actual, ["branch", "--show-current"])).trim();
    if (branch !== ownership.branch) throw new Error("worktree branch ownership check failed");
    if (PROTECTED_BRANCHES.has(branch)) throw new Error(`operations on ${branch} are prohibited`);
    return actual;
  }

  return Object.freeze({
    async inspectRepository(request = {}) {
      const { repositoryPath } = await initialize();
      if (request.repositoryPath && path.resolve(request.repositoryPath) !== repositoryPath) throw new Error("repositoryPath does not match configuration");
      if (request.stagedOnly && request.workspacePath) {
        const workspacePath = await requireOwnedWorkspace(request.workspacePath);
        const roots = validateAllowedPaths(request.allowedPaths ?? allowedRoots, allowedRoots);
        const stagedPaths = parseNulList(await runGit(workspacePath, ["diff", "--cached", "--name-only", "-z", "--no-renames"]));
        if (stagedPaths.some((entry) => !pathAllowed(entry, roots))) throw new Error("staged path outside allowed roots");
        return { stagedPaths: [...new Set(stagedPaths)].sort() };
      }
      const stagedPaths = parseNulList(await runGit(repositoryPath, ["diff", "--cached", "--name-only", "-z", "--no-renames"]));
      if (request.stagedOnly) return { stagedPaths };
      const tests = [];
      for (const command of configuration.testCommands) {
        try {
          const result = await execFileAsync(command.executable, [...command.args], {
            cwd: repositoryPath, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
            ...(configuration.timeoutMs ? { timeout: configuration.timeoutMs } : {}), windowsHide: true,
          });
          tests.push({ command: command.executable, status: "passed", exitCode: result.code ?? 0 });
        } catch (error) {
          if (Number.isInteger(error.code)) tests.push({ command: command.executable, status: "failed", exitCode: error.code });
          else throw error;
        }
      }
      return { tests, stagedPaths };
    },

    async prepareWorkspace(request = {}) {
      const { repositoryPath, workspaceRoot } = await initialize();
      if (request.repositoryPath && path.resolve(request.repositoryPath) !== repositoryPath) throw new Error("repositoryPath does not match configuration");
      if (request.workspaceRoot && path.resolve(request.workspaceRoot) !== path.resolve(configuration.workspaceRoot)) throw new Error("workspaceRoot does not match configuration");
      if (typeof request.taskId !== "string" || !TASK_ID_PATTERN.test(request.taskId)) throw new TypeError("taskId is invalid");
      const branch = `nightbench/${request.taskId}-${randomUUID()}`;
      const workspacePath = path.join(workspaceRoot, `${request.taskId}-${randomUUID()}`);
      if (!isWithin(workspacePath, workspaceRoot)) throw new Error("generated workspace path is unsafe");
      const currentBranch = (await runGit(repositoryPath, ["branch", "--show-current"])).trim();
      if (PROTECTED_BRANCHES.has(currentBranch)) throw new Error(`operations on ${currentBranch} are prohibited`);
      await runGit(repositoryPath, ["worktree", "add", "-b", branch, workspacePath, "HEAD"]);
      createdWorktrees.set(workspacePath, { branch, repositoryPath });
      return { path: workspacePath, branch };
    },

    async inspectChanges(request = {}) {
      const workspacePath = await requireOwnedWorkspace(request.workspacePath);
      const roots = validateAllowedPaths(request.allowedPaths ?? allowedRoots, allowedRoots);
      const paths = await changedPaths(workspacePath);
      if (paths.some((entry) => !pathAllowed(entry, roots))) throw new Error("changed path outside allowed roots");
      return paths;
    },

    async readDiff(request = {}) {
      const workspacePath = await requireOwnedWorkspace(request.workspacePath);
      const roots = validateAllowedPaths(request.allowedPaths ?? allowedRoots, allowedRoots);
      const paths = await changedPaths(workspacePath);
      if (paths.some((entry) => !pathAllowed(entry, roots))) throw new Error("changed path outside allowed roots");
      return paths.length ? runGit(workspacePath, ["diff", "--no-ext-diff", "--no-renames", "HEAD", "--", ...paths]) : "";
    },

    async stageChanges(request = {}) {
      const workspacePath = await requireOwnedWorkspace(request.workspacePath);
      const roots = validateAllowedPaths(request.allowedPaths ?? allowedRoots, allowedRoots);
      const paths = await changedPaths(workspacePath);
      if (paths.some((entry) => !pathAllowed(entry, roots))) throw new Error("changed path outside allowed roots");
      if (paths.length) await runGit(workspacePath, ["--literal-pathspecs", "add", "--", ...paths]);
      const stagedPaths = parseNulList(await runGit(workspacePath, ["diff", "--cached", "--name-only", "-z", "--no-renames"]));
      if (stagedPaths.some((entry) => !pathAllowed(entry, roots))) throw new Error("staged path outside allowed roots");
      return { staged: true, stagedPaths: [...new Set(stagedPaths)].sort() };
    },

    async cleanupWorkspace(request = {}) {
      if (typeof request.workspacePath !== "string") throw new TypeError("workspacePath must be configured");
      const requestedPath = path.resolve(request.workspacePath);
      const registered = createdWorktrees.get(requestedPath);
      if (!registered) throw new Error("worktree was not created by this adapter");
      const workspacePath = await validateWorkspace(requestedPath);
      const branch = (await runGit(workspacePath, ["branch", "--show-current"])).trim();
      if (branch !== registered.branch || PROTECTED_BRANCHES.has(branch)) throw new Error("worktree branch ownership check failed");
      await runGit(registered.repositoryPath, ["worktree", "remove", workspacePath]);
      createdWorktrees.delete(workspacePath);
      return { removed: true, path: workspacePath, branch };
    },
  });
}

export default createGitWorkspace;
