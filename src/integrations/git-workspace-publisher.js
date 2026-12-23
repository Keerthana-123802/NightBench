import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createGitWorkspace } from "./git-workspace.js";

const execFileAsync = promisify(execFile);
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const PROTECTED_BRANCHES = new Set(["main", "develop"]);

function validRepository(value) {
  return typeof value === "string" &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..");
}

function validRef(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.includes("@{") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.split("/").some((part) =>
      !part || part.startsWith(".") || part.endsWith(".lock")
    );
}

function validRelativePath(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\\") &&
  !value.includes(":") &&
    !value.startsWith("/") &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    !value.split("/").some((part) =>
    !part ||
    part === "." ||
    part === ".." ||
    /[. ]$/.test(part) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)
    );
}

function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((key) =>
      `${JSON.stringify(key)}:${canonical(value[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseNulList(value) {
  return value.split("\0").filter(Boolean);
}

function parseRemoteSha(output, reference) {
  const matches = output.trim().split("\n").filter(Boolean).map((line) => {
    const [sha, ref] = line.trim().split(/\s+/);
    return { sha, ref };
  }).filter((item) => item.ref === reference);

  return matches.length === 1 && SHA_PATTERN.test(matches[0].sha)
    ? matches[0].sha.toLowerCase()
    : null;
}

function repositoryFromRemote(remoteUrl) {
  if (typeof remoteUrl !== "string" || !remoteUrl.trim()) return null;

  let parsed;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com" ||
    parsed.port ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password) {
    return null;
  }

  const match = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(parsed.pathname);
  return match ? match[1] : null;
}

function validInspection(inspection) {
  return inspection !== null &&
    typeof inspection === "object" &&
    !Array.isArray(inspection) &&
    inspection.status === "pass" &&
    inspection.pass === true &&
    Array.isArray(inspection.findings) &&
    inspection.findings.length === 0;
}

export function createGitWorkspacePublisher(configuration = {}, injected = {}) {
  if (!configuration || typeof configuration !== "object" ||
    Array.isArray(configuration)) {
    throw new TypeError("publisher configuration must be an object");
  }

  for (const key of ["repositoryPath", "workspaceRoot", "baseRef", "repository"]) {
    if (typeof configuration[key] !== "string" ||
      !configuration[key].trim()) {
      throw new TypeError(`${key} must be configured`);
    }
  }

  if (!validRepository(configuration.repository)) {
    throw new TypeError("repository must be owner/name");
  }
  if (!validRef(configuration.baseRef)) {
    throw new TypeError("baseRef must be a valid branch reference");
  }
  if (typeof configuration.token !== "string" ||
    !configuration.token.trim() ||
    /[\x00-\x1f\x7f]/.test(configuration.token)) {
    throw new TypeError("GitHub token is required");
  }

  const remoteName = configuration.remoteName ?? "origin";
  if (typeof remoteName !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(remoteName)) {
    throw new TypeError("remoteName is invalid");
  }
  const timeoutMs = configuration.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be a positive safe integer");
  }
  if (configuration.maxChangedFileBytes !== undefined &&
    (!Number.isSafeInteger(configuration.maxChangedFileBytes) ||
      configuration.maxChangedFileBytes < 1)) {
    throw new TypeError("maxChangedFileBytes must be a positive safe integer");
  }

  const token = configuration.token.trim();
  const inheritedEnvironment = { ...process.env };
  for (const key of Object.keys(inheritedEnvironment)) {
    if (key === "GITHUB_TOKEN" || key.startsWith("GIT_") ||
      key === "SSH_ASKPASS") {
      delete inheritedEnvironment[key];
    }
  }
  const allowedPaths = [...(configuration.allowedPaths ?? [])];
  const workspace = injected.gitWorkspace ?? createGitWorkspace({
    repositoryPath: configuration.repositoryPath,
    workspaceRoot: configuration.workspaceRoot,
    allowedPaths,
    testCommands: [],
    maxChangedFileBytes: configuration.maxChangedFileBytes,
    timeoutMs,
  });

  if (typeof workspace.getWorkspaceMetadataForTask !== "function" ||
    typeof workspace.readStructuredChange !== "function" ||
    typeof workspace.inspectChanges !== "function") {
    throw new TypeError("trusted Git workspace validation is required");
  }

  const gitRunner = injected.runGit ?? (async ({ cwd, args, env }) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    });
    return stdout;
  });

  if (typeof gitRunner !== "function") {
    throw new TypeError("Git process runner must be a function");
  }

  async function runGit(cwd, args, env) {
    try {
      const output = await gitRunner({ cwd, args: [...args], env, timeoutMs });
      return typeof output === "string" ? output : output?.stdout ?? "";
    } catch {
      throw new Error("Git workspace publishing command failed");
    }
  }

  function credentialEnvironment(hooksPath) {
    const header = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    return {
      ...inheritedEnvironment,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "8",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "http.extraHeader",
      GIT_CONFIG_VALUE_1: `Authorization: ${header}`,
      GIT_CONFIG_KEY_2: "credential.helper",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: "credential.interactive",
      GIT_CONFIG_VALUE_3: "false",
      GIT_CONFIG_KEY_4: "http.followRedirects",
      GIT_CONFIG_VALUE_4: "false",
      GIT_CONFIG_KEY_5: "core.hooksPath",
      GIT_CONFIG_VALUE_5: hooksPath,
      GIT_CONFIG_KEY_6: "http.sslVerify",
      GIT_CONFIG_VALUE_6: "true",
      GIT_CONFIG_KEY_7: "push.gpgSign",
      GIT_CONFIG_VALUE_7: "false",
    };
  }

  function localEnvironment(hooksPath) {
    return {
      ...inheritedEnvironment,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: hooksPath,
    };
  }

  return Object.freeze({
    async publish(request = {}) {
      const { taskId, workspacePath, branch, repository, baseRef, change, inspection } = request;

      if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId) ||
        typeof workspacePath !== "string" || !workspacePath.trim() ||
        typeof branch !== "string" || !BRANCH_PATTERN.test(branch) ||
        !branch.startsWith("nightbench/") ||
        branch.split("/").some((part) => !part || part === "." || part === "..") ||
        PROTECTED_BRANCHES.has(branch.toLowerCase()) ||
        request.force === true ||
        request.forcePush === true ||
        repository !== configuration.repository ||
        baseRef !== configuration.baseRef ||
        !isChangeSnapshot(change) ||
        !validInspection(inspection)) {
        throw new Error("Git workspace publishing request is invalid");
      }

      const owner = await workspace.getWorkspaceMetadataForTask({ taskId });
      const configuredRepositoryPath = await realpath(configuration.repositoryPath);
      if (!owner || owner.taskId !== taskId ||
        owner.path !== path.resolve(workspacePath) ||
        owner.repositoryPath !== configuredRepositoryPath ||
        owner.branch !== branch ||
        owner.baseRef !== baseRef ||
        !SHA_PATTERN.test(owner.baseSha ?? "")) {
        throw new Error("Git workspace ownership or base metadata mismatch");
      }

      const baseSha = owner.baseSha.toLowerCase();
      const actualPaths = change.files.map((file) => file.path);
      if (new Set(actualPaths).size !== actualPaths.length ||
        actualPaths.some((filePath) => !validRelativePath(filePath))) {
        throw new Error("approved change contains invalid paths");
      }

      const paths = await workspace.inspectChanges({
        workspacePath: owner.path,
        allowedPaths,
      });
      const currentChange = await workspace.readStructuredChange({
        workspacePath: owner.path,
        allowedPaths,
      });
      if (canonical(paths) !== canonical(actualPaths) ||
        canonical(currentChange) !== canonical(change) ||
        !paths.length) {
        throw new Error("workspace change does not match Inspector-approved snapshot");
      }

      const metadata = await realpath(owner.path);
      if (metadata !== owner.path) {
        throw new Error("workspace path identity mismatch");
      }

      const hooksPath = await mkdtemp(path.join(os.tmpdir(), "nightbench-git-hooks-"));
      const localEnv = localEnvironment(hooksPath);
      const credentialEnv = credentialEnvironment(hooksPath);
      const baseReference = `refs/heads/${baseRef}`;
      const targetReference = `refs/heads/${branch}`;

      try {
        const remoteUrl = (await runGit(owner.path, [
          "remote", "get-url", "--all", remoteName,
        ], localEnv));
        const pushRemoteUrls = await runGit(owner.path, [
          "remote", "get-url", "--push", "--all", remoteName,
        ], localEnv);
        const fetchUrls = remoteUrl.split(/\r?\n/).filter(Boolean);
        const pushUrls = pushRemoteUrls.split(/\r?\n/).filter(Boolean);
        if (!fetchUrls.length || !pushUrls.length ||
          [...fetchUrls, ...pushUrls].some((url) =>
            repositoryFromRemote(url.trim()) !== repository
          )) {
          throw new Error("Git remote repository identity mismatch");
        }

        await runGit(owner.path, ["check-ref-format", "--branch", branch], localEnv);
        await runGit(owner.path, ["check-ref-format", "--branch", baseRef], localEnv);

        const currentBranch = (await runGit(owner.path, [
          "branch", "--show-current",
        ], localEnv)).trim();
        const headSha = (await runGit(owner.path, [
          "rev-parse", "--verify", "HEAD^{commit}",
        ], localEnv)).trim().toLowerCase();
        const resolvedBaseSha = (await runGit(owner.repositoryPath, [
          "rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`,
        ], localEnv)).trim().toLowerCase();

        if (currentBranch !== branch || headSha !== baseSha ||
          resolvedBaseSha !== baseSha) {
          throw new Error("Git workspace branch or base commit mismatch");
        }

        const status = await runGit(owner.path, [
          "status", "--porcelain=v1", "-z", "--untracked-files=all",
        ], localEnv);
        if (!status) {
          throw new Error("workspace has no publishable changes");
        }
        const ignoredFiles = await runGit(owner.path, [
          "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
        ], localEnv);
        if (ignoredFiles) {
          throw new Error("unexpected ignored files are present in the workspace");
        }

        const unmerged = await runGit(owner.path, ["ls-files", "-u", "-z"], localEnv);
        if (unmerged) {
          throw new Error("unmerged workspace changes cannot be published");
        }

        const remoteBaseOutput = await runGit(owner.path, [
          "ls-remote", "--heads", remoteName, baseReference,
        ], credentialEnv);
        const remoteBaseSha = parseRemoteSha(remoteBaseOutput, baseReference);
        const remoteTargetOutput = await runGit(owner.path, [
          "ls-remote", "--heads", remoteName, targetReference,
        ], credentialEnv);
        const remoteTargetSha = parseRemoteSha(remoteTargetOutput, targetReference);

        if (remoteBaseSha !== baseSha) {
          throw new Error("remote base reference no longer matches workspace base");
        }
        if (remoteTargetSha !== baseSha) {
          throw new Error("remote task branch is missing or conflicts with the expected base");
        }

        await runGit(owner.path, [
          "--literal-pathspecs", "add", "--all", "--", ...actualPaths,
        ], localEnv);

        const stagedPaths = parseNulList(await runGit(owner.path, [
          "diff", "--cached", "--name-only", "-z", "--no-renames", baseSha,
        ], localEnv));
        const stagedChange = await workspace.readStructuredChange({
          workspacePath: owner.path,
          allowedPaths,
        });
        const unstagedPaths = parseNulList(await runGit(owner.path, [
          "diff", "--name-only", "-z", "--no-renames",
        ], localEnv));
        const remainingUntracked = parseNulList(await runGit(owner.path, [
          "ls-files", "--others", "--exclude-standard", "-z",
        ], localEnv));
        const remainingIgnored = await runGit(owner.path, [
          "ls-files", "--others", "--ignored", "--exclude-standard", "-z",
        ], localEnv);
        const stagedDiff = await runGit(owner.path, [
          "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", baseSha,
        ], localEnv);
        const binaryStats = await runGit(owner.path, [
          "diff", "--cached", "--numstat", "--no-renames", baseSha,
        ], localEnv);

        if (canonical(stagedPaths) !== canonical(actualPaths) ||
          canonical(stagedChange) !== canonical(change) ||
          unstagedPaths.length || remainingUntracked.length ||
          remainingIgnored ||
          binaryStats.split("\n").some((line) => /^\-\t\-/.test(line))) {
          throw new Error("staged changes do not match Inspector-approved snapshot");
        }

        await runGit(owner.path, [
          "commit", "--no-verify", "-m", `NightBench: publish verified task ${taskId}`,
        ], localEnv);

        const commitSha = (await runGit(owner.path, [
          "rev-parse", "--verify", "HEAD^{commit}",
        ], localEnv)).trim().toLowerCase();
        const commitParent = (await runGit(owner.path, [
          "rev-parse", "--verify", "HEAD^",
        ], localEnv)).trim().toLowerCase();
        const committedPaths = parseNulList(await runGit(owner.path, [
          "diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z", "HEAD",
        ], localEnv));
        const committedDiff = await runGit(owner.path, [
          "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", baseSha, commitSha,
        ], localEnv);
        const postCommitStatus = await runGit(owner.path, [
          "status", "--porcelain=v1", "-z", "--untracked-files=all",
        ], localEnv);

        if (!SHA_PATTERN.test(commitSha) || commitParent !== baseSha ||
          canonical(committedPaths) !== canonical(actualPaths) ||
          committedDiff !== stagedDiff || postCommitStatus) {
          throw new Error("created commit does not match the approved snapshot");
        }

        await runGit(owner.path, [
          "push", "--porcelain", "--no-follow-tags", remoteName,
          `HEAD:${targetReference}`,
        ], credentialEnv);

        const verifiedRemoteOutput = await runGit(owner.path, [
          "ls-remote", "--heads", remoteName, targetReference,
        ], credentialEnv);
        const verifiedRemoteSha = parseRemoteSha(verifiedRemoteOutput, targetReference);

        if (verifiedRemoteSha !== commitSha) {
          throw new Error("remote branch commit verification failed");
        }

        return {
          published: true,
          branch,
          commitSha,
        };
      } finally {
        await rm(hooksPath, { recursive: true, force: true });
      }
    },
  });
}

function isChangeSnapshot(change) {
  return change !== null &&
    typeof change === "object" &&
    !Array.isArray(change) &&
    Array.isArray(change.files) &&
    change.files.length > 0 &&
    change.files.every((file) =>
      file !== null &&
      typeof file === "object" &&
      !Array.isArray(file) &&
      validRelativePath(file.path) &&
      ["added", "modified", "deleted"].includes(file.status)
    );
}

export default createGitWorkspacePublisher;
