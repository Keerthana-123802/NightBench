import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  realpath,
  readFile,
  writeFile,
  stat,
  open,
} from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROTECTED_BRANCHES = new Set(["main", "develop"]);

function normalizeRelative(value, label) {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\\") ||
    value.includes(":") ||
    value.startsWith("/") ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    throw new TypeError(`${label} must be a relative POSIX path`);
  }

  const parts = value.split("/");

  if (parts.some((part) =>
    !part ||
    part === "." ||
    part === ".." ||
    /[. ]$/.test(part) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)
  )) {
    throw new TypeError(
      `${label} must not contain empty, '.' or '..' path segments`
    );
  }

  return parts.join("/");
}

function isWithin(candidate, root) {
  const relative = path.relative(root, candidate);

  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });

  return stdout;
}

function parseNulList(value) {
  return value.split("\0").filter(Boolean);
}

async function persistMetadata(metadataPath, metadata) {
  const handle = await open(metadataPath, "r+");

  try {
    await handle.truncate(0);
    await handle.writeFile(JSON.stringify(metadata));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function validateAllowedPaths(paths, configuredRoots) {
  if (!Array.isArray(paths) || !paths.length) {
    throw new TypeError("allowedPaths must be a non-empty array");
  }

  const normalized = paths.map((entry, index) =>
    normalizeRelative(entry, `allowedPaths[${index}]`)
  );

  if (
    normalized.some(
      (entry) =>
        !configuredRoots.some(
          (root) => entry === root || entry.startsWith(`${root}/`)
        )
    )
  ) {
    throw new Error("requested allowed paths exceed configured roots");
  }

  return normalized;
}

function pathAllowed(file, roots) {
  const normalized = normalizeRelative(file, "Git path");

  return roots.some(
    (root) => normalized === root || normalized.startsWith(`${root}/`)
  );
}

/** Create trusted local-Git capabilities for the failing-test fixer. */
export function createGitWorkspace(configuration) {
  if (
    !configuration ||
    typeof configuration !== "object" ||
    Array.isArray(configuration)
  ) {
    throw new TypeError("configuration must be an object");
  }

  for (const name of ["repositoryPath", "workspaceRoot"]) {
    if (
      typeof configuration[name] !== "string" ||
      !configuration[name].trim()
    ) {
      throw new TypeError(`${name} must be configured`);
    }
  }

  if (
    !Array.isArray(configuration.allowedPaths) ||
    !configuration.allowedPaths.length
  ) {
    throw new TypeError("allowedPaths must be configured");
  }

  const allowedRoots = configuration.allowedPaths.map((entry, index) =>
    normalizeRelative(entry, `allowedPaths[${index}]`)
  );

  if (new Set(allowedRoots).size !== allowedRoots.length) {
    throw new TypeError("allowedPaths must not contain duplicates");
  }

  if (
    !Array.isArray(configuration.testCommands) ||
    configuration.testCommands.some(
      (command) =>
        !command ||
        typeof command !== "object" ||
        typeof command.executable !== "string" ||
        !command.executable.trim() ||
        !Array.isArray(command.args) ||
        command.args.some((arg) => typeof arg !== "string")
    )
  ) {
    throw new TypeError(
      "testCommands must be an array of configured executable/args"
    );
  }

  if (
    configuration.timeoutMs !== undefined &&
    (!Number.isSafeInteger(configuration.timeoutMs) ||
      configuration.timeoutMs < 1)
  ) {
    throw new TypeError("timeoutMs must be a positive safe integer");
  }

  const repositorySetting = path.resolve(configuration.repositoryPath);
  const workspaceSetting = path.resolve(configuration.workspaceRoot);

  let initialized;

  async function initialize() {
    if (!initialized) {
      initialized = (async () => {
        const repositoryPath = await realpath(repositorySetting);

        if (!(await stat(repositoryPath)).isDirectory()) {
          throw new Error("repositoryPath must be a directory");
        }

        const top = path.resolve(
          (
            await runGit(repositoryPath, ["rev-parse", "--show-toplevel"])
          ).trim()
        );

        if (top !== repositoryPath) {
          throw new Error("repositoryPath must be the Git repository root");
        }

        await mkdir(workspaceSetting, { recursive: true });

        const workspaceRoot = await realpath(workspaceSetting);

        if (
          isWithin(workspaceRoot, repositoryPath) ||
          isWithin(repositoryPath, workspaceRoot)
        ) {
          throw new Error(
            "workspaceRoot must be separate from the repository"
          );
        }

        return { repositoryPath, workspaceRoot };
      })();
    }

    return initialized;
  }

  async function validateWorkspace(workspacePath) {
    if (
      typeof workspacePath !== "string" ||
      !workspacePath.trim()
    ) {
      throw new TypeError("workspacePath must be configured");
    }

    const { workspaceRoot } = await initialize();
    const resolved = path.resolve(workspacePath);

    if (
      !isWithin(resolved, workspaceRoot) ||
      resolved === workspaceRoot
    ) {
      throw new Error(
        "workspacePath is outside configured workspaceRoot"
      );
    }

    const actual = await realpath(resolved);

    if (!isWithin(actual, workspaceRoot) || actual !== resolved) {
      throw new Error(
        "workspacePath resolves outside configured workspaceRoot"
      );
    }

    const top = path.resolve(
      (await runGit(actual, ["rev-parse", "--show-toplevel"])).trim()
    );

    if (top !== actual) {
      throw new Error("workspacePath must be the worktree root");
    }

    const { repositoryPath } = await initialize();

    const commonDir = path.resolve(
      actual,
      (await runGit(actual, ["rev-parse", "--git-common-dir"])).trim()
    );

    const expectedCommonDir = path.join(repositoryPath, ".git");

    if (commonDir !== expectedCommonDir) {
      throw new Error("workspace belongs to a different repository");
    }

    return actual;
  }

  async function metadataPathForWorkspace(workspacePath) {
    const { workspaceRoot } = await initialize();
    const name = path.basename(workspacePath);

    return path.join(
      workspaceRoot,
      `.${name}.nightbench-owner.json`
    );
  }

  async function validateChangedFile(workspacePath, relativePath) {
    normalizeRelative(relativePath, "Git path");

    const absolute = path.resolve(
      workspacePath,
      ...relativePath.split("/")
    );

    if (!isWithin(absolute, workspacePath)) {
      throw new Error("changed path escapes worktree");
    }

    let current = workspacePath;

    for (const component of relativePath.split("/")) {
      current = path.join(current, component);

      let info;

      try {
        info = await lstat(current);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }

      if (
        info.isSymbolicLink() ||
        (info.isDirectory() && info.isSymbolicLink())
      ) {
        throw new Error("symlink or reparse point in changed path");
      }

      if (
        typeof info.isReparsePoint === "function" &&
        info.isReparsePoint()
      ) {
        throw new Error("reparse point in changed path");
      }

      if (current === absolute && !info.isFile()) {
        throw new Error("changed path is not a regular file");
      }

      const actual = await realpath(current);

      if (!isWithin(actual, workspacePath)) {
        throw new Error("changed path resolves outside worktree");
      }
    }
  }

  async function changedPaths(workspacePath) {
    const tracked = parseNulList(
      await runGit(workspacePath, [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "HEAD",
      ])
    );

    const untracked = parseNulList(
      await runGit(workspacePath, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ])
    );

    return [...new Set([...tracked, ...untracked])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async function requireOwnedWorkspace(workspacePath) {
    const actual = await validateWorkspace(workspacePath);
    const metadataPath = await metadataPathForWorkspace(actual);
    const metadata = JSON.parse(
      await readFile(metadataPath, "utf8")
    );

    const { repositoryPath, workspaceRoot } = await initialize();

    const branch = (
      await runGit(actual, ["branch", "--show-current"])
    ).trim();

    const expectedIdentity =
      typeof metadata.taskId === "string" &&
      TASK_ID_PATTERN.test(metadata.taskId)
        ? createHash("sha256")
            .update(`${repositoryPath}\\0${metadata.taskId}`)
            .digest("hex")
            .slice(0, 20)
        : null;

    if (
      metadata.version !== 1 ||
      metadata.repositoryPath !== repositoryPath ||
      metadata.workspacePath !== actual ||
      metadata.branch !== branch ||
      !expectedIdentity ||
      actual !==
        path.join(
          workspaceRoot,
          `${metadata.taskId}-${expectedIdentity}`
        ) ||
      branch !== `nightbench/${metadata.taskId}-${expectedIdentity}` ||
      !isWithin(actual, workspaceRoot)
    ) {
      throw new Error(
        "worktree recovery metadata is invalid or ambiguous"
      );
    }

    if (PROTECTED_BRANCHES.has(branch)) {
      throw new Error(`operations on ${branch} are prohibited`);
    }

    return actual;
  }

  return Object.freeze({
    async inspectRepository(request = {}) {
      const { repositoryPath } = await initialize();

      if (
        request.repositoryPath &&
        path.resolve(request.repositoryPath) !== repositoryPath
      ) {
        throw new Error("repositoryPath does not match configuration");
      }

      if (request.stagedOnly && request.workspacePath) {
        const workspacePath = await requireOwnedWorkspace(
          request.workspacePath
        );

        const roots = validateAllowedPaths(
          request.allowedPaths ?? allowedRoots,
          allowedRoots
        );

        const stagedPaths = parseNulList(
          await runGit(workspacePath, [
            "diff",
            "--cached",
            "--name-only",
            "-z",
            "--no-renames",
          ])
        );

        if (stagedPaths.some((entry) => !pathAllowed(entry, roots))) {
          throw new Error("staged path outside allowed roots");
        }

        return {
          stagedPaths: [...new Set(stagedPaths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        };
      }

      const stagedPaths = parseNulList(
        await runGit(repositoryPath, [
          "diff",
          "--cached",
          "--name-only",
          "-z",
          "--no-renames",
        ])
      );

      if (request.stagedOnly) return { stagedPaths };

      const tests = [];

      for (const command of configuration.testCommands) {
        try {
          const result = await execFileAsync(
            command.executable,
            [...command.args],
            {
              cwd: repositoryPath,
              encoding: "utf8",
              maxBuffer: 16 * 1024 * 1024,
              ...(configuration.timeoutMs
                ? { timeout: configuration.timeoutMs }
                : {}),
              windowsHide: true,
            }
          );

          tests.push({
            command: command.executable,
            status: "passed",
            exitCode: result.code ?? 0,
          });
        } catch (error) {
          if (Number.isInteger(error.code)) {
            tests.push({
              command: command.executable,
              status: "failed",
              exitCode: error.code,
            });
          } else {
            throw error;
          }
        }
      }

      return { tests, stagedPaths };
    },

    async prepareWorkspace(request = {}) {
      const { repositoryPath, workspaceRoot } = await initialize();

      if (
        request.repositoryPath &&
        path.resolve(request.repositoryPath) !== repositoryPath
      ) {
        throw new Error("repositoryPath does not match configuration");
      }

      if (
        request.workspaceRoot &&
        path.resolve(request.workspaceRoot) !==
          path.resolve(configuration.workspaceRoot)
      ) {
        throw new Error("workspaceRoot does not match configuration");
      }

      if (
        typeof request.taskId !== "string" ||
        !TASK_ID_PATTERN.test(request.taskId)
      ) {
        throw new TypeError("taskId is invalid");
      }

      const identity = createHash("sha256")
        .update(`${repositoryPath}\\0${request.taskId}`)
        .digest("hex")
        .slice(0, 20);

      const branch = `nightbench/${request.taskId}-${identity}`;

      const workspacePath = path.join(
        workspaceRoot,
        `${request.taskId}-${identity}`
      );

      if (!isWithin(workspacePath, workspaceRoot)) {
        throw new Error("generated workspace path is unsafe");
      }

      const currentBranch = (
        await runGit(repositoryPath, ["branch", "--show-current"])
      ).trim();

      if (PROTECTED_BRANCHES.has(currentBranch)) {
        throw new Error(`operations on ${currentBranch} are prohibited`);
      }

      // Resolve the requested base reference to an exact commit.
      const baseRef = request.baseRef ?? "HEAD";

      if (
        typeof baseRef !== "string" ||
        !baseRef.trim() ||
        baseRef !== baseRef.trim() ||
        baseRef.includes("\0")
      ) {
        throw new TypeError(
          "baseRef must be a non-empty Git reference"
        );
      }

      const baseSha = (
        await runGit(repositoryPath, [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${baseRef}^{commit}`,
        ])
      ).trim();

      if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) {
        throw new Error(
          "baseRef did not resolve to a valid commit"
        );
      }

      const metadataPath =
        await metadataPathForWorkspace(workspacePath);

      try {
        const metadata = JSON.parse(
          await readFile(metadataPath, "utf8")
        );

        if (
          metadata.version !== 1 ||
          metadata.taskId !== request.taskId ||
          metadata.repositoryPath !== repositoryPath ||
          metadata.workspacePath !== workspacePath ||
          metadata.branch !== branch ||
          metadata.baseRef !== baseRef ||
          metadata.baseSha !== baseSha
        ) {
          throw new Error(
            "worktree recovery metadata mismatch"
          );
        }

        await validateWorkspace(workspacePath);

        const actualBranch = (
          await runGit(workspacePath, [
            "branch",
            "--show-current",
          ])
        ).trim();

        if (actualBranch !== branch) {
          throw new Error(
            "worktree branch reconciliation failed"
          );
        }

        return { path: workspacePath, branch };
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw new Error(
            `existing worktree or metadata requires reconciliation: ${error.message}`
          );
        }
      }

      const branches = await runGit(repositoryPath, [
        "branch",
        "--list",
        branch,
      ]);

      const worktrees = await runGit(repositoryPath, [
        "worktree",
        "list",
        "--porcelain",
      ]);

      if (branches.trim() || worktrees.includes(workspacePath)) {
        throw new Error(
          "orphaned branch/worktree requires reconciliation"
        );
      }

      // Create the task worktree from the verified commit.
      await runGit(repositoryPath, [
        "worktree",
        "add",
        "-b",
        branch,
        workspacePath,
        baseSha,
      ]);

      await writeFile(
        metadataPath,
        JSON.stringify({
          version: 1,
          taskId: request.taskId,
          repositoryPath,
          workspacePath,
          branch,
          baseRef,
          baseSha,
          tirionState: "not_started",
        }),
        { flag: "wx" }
      );

      const metadataHandle = await open(metadataPath, "r+");

      try {
        await metadataHandle.sync();
      } finally {
        await metadataHandle.close();
      }

      return { path: workspacePath, branch };
    },

    async getWorkspaceForTask(request = {}) {
      const { repositoryPath, workspaceRoot } = await initialize();

      if (
        typeof request.taskId !== "string" ||
        !TASK_ID_PATTERN.test(request.taskId)
      ) {
        throw new TypeError("taskId is invalid");
      }

      const identity = createHash("sha256")
        .update(`${repositoryPath}\\0${request.taskId}`)
        .digest("hex")
        .slice(0, 20);

      const candidate = path.join(
        workspaceRoot,
        `${request.taskId}-${identity}`
      );

      await requireOwnedWorkspace(candidate);

      const metadata = JSON.parse(
        await readFile(
          await metadataPathForWorkspace(candidate),
          "utf8"
        )
      );

      if (metadata.taskId !== request.taskId) {
        throw new Error("worktree task identity mismatch");
      }

      return {
        path: candidate,
        branch: metadata.branch,
      };
    },

    async getWorkspaceMetadataForTask(request = {}) {
      const workspace = await this.getWorkspaceForTask(request);
      const metadata = JSON.parse(
        await readFile(
          await metadataPathForWorkspace(workspace.path),
          "utf8"
        )
      );

      return {
        ...workspace,
        taskId: metadata.taskId,
        repositoryPath: metadata.repositoryPath,
        baseRef: metadata.baseRef,
        baseSha: metadata.baseSha,
      };
    },

    async claimTirionInvocation(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const metadataPath =
        await metadataPathForWorkspace(workspacePath);

      const metadata = JSON.parse(
        await readFile(metadataPath, "utf8")
      );

      if (
        metadata.taskId !== request.taskId ||
        metadata.tirionState !== "not_started"
      ) {
        throw new Error(
          "Tirion invocation state is indeterminate; manual reconciliation required"
        );
      }

      let claim;

      try {
        claim = await open(`${metadataPath}.tirion-started`, "wx");
      } catch (error) {
        if (error.code === "EEXIST") {
          throw new Error(
            "Tirion invocation may already have started; manual reconciliation required"
          );
        }

        throw error;
      }

      try {
        await claim.writeFile(
          JSON.stringify({
            taskId: request.taskId,
            workspacePath,
            repositoryPath: metadata.repositoryPath,
          })
        );

        await claim.sync();
      } finally {
        await claim.close();
      }

      metadata.tirionState = "invocation_started";

      await persistMetadata(metadataPath, metadata);

      return { claimed: true };
    },

    async completeTirionInvocation(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const metadataPath =
        await metadataPathForWorkspace(workspacePath);

      const metadata = JSON.parse(
        await readFile(metadataPath, "utf8")
      );

      if (
        metadata.taskId !== request.taskId ||
        metadata.tirionState !== "invocation_started"
      ) {
        throw new Error(
          "Tirion invocation journal state mismatch"
        );
      }

      metadata.tirionState = "invocation_completed";

      await persistMetadata(metadataPath, metadata);

      return { recorded: true };
    },

    async inspectChanges(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const roots = validateAllowedPaths(
        request.allowedPaths ?? allowedRoots,
        allowedRoots
      );

      const paths = await changedPaths(workspacePath);

      if (paths.some((entry) => !pathAllowed(entry, roots))) {
        throw new Error("changed path outside allowed roots");
      }

      for (const entry of paths) {
        await validateChangedFile(workspacePath, entry);
      }

      return paths;
    },

    async readDiff(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const roots = validateAllowedPaths(
        request.allowedPaths ?? allowedRoots,
        allowedRoots
      );

      const paths = await changedPaths(workspacePath);

      if (paths.some((entry) => !pathAllowed(entry, roots))) {
        throw new Error("changed path outside allowed roots");
      }

      for (const entry of paths) {
        await validateChangedFile(workspacePath, entry);
      }

      return paths.length
        ? runGit(workspacePath, [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "HEAD",
            "--",
            ...paths,
          ])
        : "";
    },

    async readStructuredChange(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const roots = validateAllowedPaths(
        request.allowedPaths ?? allowedRoots,
        allowedRoots
      );

      const paths = await changedPaths(workspacePath);

      if (paths.some((entry) => !pathAllowed(entry, roots))) {
        throw new Error("changed path outside allowed roots");
      }

      for (const entry of paths) {
        await validateChangedFile(workspacePath, entry);
      }

      const diff = paths.length
        ? await runGit(workspacePath, [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "HEAD",
            "--",
            ...paths,
          ])
        : "";

      const files = [];
      let current = null;

      for (const line of diff.split("\n")) {
        if (line.startsWith("diff --git ")) {
          if (current) files.push(current);

          current = {
            path: null,
            status: "modified",
            patch: line,
          };
        } else if (current) {
          current.patch += "\n" + line;

          if (line.startsWith("--- a/")) {
            current.path = line.slice(6);
          } else if (line.startsWith("+++ b/")) {
            current.path = line.slice(6);
          } else if (line === "+++ /dev/null") {
            current.status = "deleted";
          } else if (line.startsWith("new file mode ")) {
            current.status = "added";
          }
        }
      }

      if (current) files.push(current);

      const byPath = new Map(
        files
          .filter((file) => file.path)
          .map((file) => [file.path, file])
      );

      return {
        files: await Promise.all(
          paths.map(async (filePath) => {
            const file = byPath.get(filePath);

            if (file && file.status !== "added") {
              return file;
            }

            const absolute = path.resolve(
              workspacePath,
              ...filePath.split("/")
            );

            const info = await stat(absolute);

            if (
              !info.isFile() ||
              info.size >
                (configuration.maxChangedFileBytes ?? 1_000_000)
            ) {
              throw new Error(
                "added file is too large or unsupported"
              );
            }

            const content = await readFile(absolute);
            const text = content.toString("utf8");

            if (
              content.includes(0) ||
              !Buffer.from(text, "utf8").equals(content)
            ) {
              throw new Error(
                "binary or invalid UTF-8 added files are unsupported"
              );
            }

            return {
              ...(file ?? {}),
              path: filePath,
              status: "added",
              content: text,
            };
          })
        ),
      };
    },

    async stageChanges(request = {}) {
      const workspacePath = await requireOwnedWorkspace(
        request.workspacePath
      );

      const roots = validateAllowedPaths(
        request.allowedPaths ?? allowedRoots,
        allowedRoots
      );

      const paths = await changedPaths(workspacePath);

      if (paths.some((entry) => !pathAllowed(entry, roots))) {
        throw new Error("changed path outside allowed roots");
      }

      for (const entry of paths) {
        await validateChangedFile(workspacePath, entry);
      }

      if (paths.length) {
        await runGit(workspacePath, [
          "--literal-pathspecs",
          "add",
          "--",
          ...paths,
        ]);
      }

      const stagedPaths = parseNulList(
        await runGit(workspacePath, [
          "diff",
          "--cached",
          "--name-only",
          "-z",
          "--no-renames",
        ])
      );

      if (stagedPaths.some((entry) => !pathAllowed(entry, roots))) {
        throw new Error("staged path outside allowed roots");
      }

      return {
        staged: true,
        stagedPaths: [...new Set(stagedPaths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      };
    },

    async cleanupWorkspace(request = {}) {
      if (typeof request.workspacePath !== "string") {
        throw new TypeError("workspacePath must be configured");
      }

      const requestedPath = path.resolve(request.workspacePath);

      const workspacePath = await requireOwnedWorkspace(
        requestedPath
      );

      const ownership = JSON.parse(
        await readFile(
          await metadataPathForWorkspace(workspacePath),
          "utf8"
        )
      );

      if (ownership.tirionState !== "not_started") {
        throw new Error(
          "worktree retained because Tirion may have run; manual reconciliation required"
        );
      }

      const branch = (
        await runGit(workspacePath, ["branch", "--show-current"])
      ).trim();

      if (
        branch !== ownership.branch ||
        PROTECTED_BRANCHES.has(branch)
      ) {
        throw new Error("worktree branch ownership check failed");
      }

      await runGit(ownership.repositoryPath, [
        "worktree",
        "remove",
        workspacePath,
      ]);

      const { unlink } = await import("node:fs/promises");

      await unlink(
        await metadataPathForWorkspace(workspacePath)
      );

      return {
        removed: true,
        path: workspacePath,
        branch,
      };
    },
  });
}

export default createGitWorkspace;