import { createGitWorkspacePublisher } from "./git-workspace-publisher.js";

const API_ROOT = "https://api.github.com";
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const TASK_BRANCH_PATTERN = /^nightbench\/[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

class GithubHttpError extends Error {}

function validRepository(value) {
  return typeof value === "string" &&
    REPOSITORY_PATTERN.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..");
}

export function createGithubPullRequestsClient({
  token = process.env.GITHUB_TOKEN,
  fetchImpl = globalThis.fetch,
  publisherConfiguration,
  timeoutMs = 15000,
} = {}) {
  if (typeof token !== "string" || !token.trim()) {
    throw new TypeError("GitHub token is required");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetch implementation is required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be positive");
  }

  const secret = token.trim();
  const publisher = publisherConfiguration
    ? createGitWorkspacePublisher({
        ...publisherConfiguration,
        token: secret,
      })
    : null;
  if (typeof publisher?.publish !== "function") {
    throw new TypeError("configured Git workspace publisher is required");
  }
  const expectedRepository = publisherConfiguration?.repository;
  const expectedBaseRef = publisherConfiguration?.baseRef;

  async function request(path, { method = "GET", body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(new URL(path, API_ROOT), {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${secret}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      if (!response || response.status < 200 || response.status >= 300) {
        const status = Number.isSafeInteger(response?.status)
          ? response.status
          : "unknown";
        throw new GithubHttpError(`GitHub request failed with HTTP ${status}`);
      }

      if (response.status === 204) return null;
      return await response.json();
    } catch (error) {
      if (error instanceof GithubHttpError) throw error;
      throw new Error("GitHub API request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  function validateRepository(repository) {
    if (!validRepository(repository)) {
      throw new TypeError("repository must be owner/name");
    }
    if (expectedRepository && repository !== expectedRepository) {
      throw new Error("repository does not match publisher configuration");
    }
  }

  function validateTaskBranch(branch) {
    if (typeof branch !== "string" ||
      !TASK_BRANCH_PATTERN.test(branch) ||
      branch.split("/").some((part) => !part || part === "." || part === "..") ||
      ["main", "develop"].includes(branch.toLowerCase())) {
      throw new TypeError("branch must be a NightBench task branch");
    }
  }

  function validateBaseRef(base) {
    if (typeof base !== "string" || !base.trim() ||
      base !== base.trim() || base.startsWith("-") ||
      base.includes("..") || base.includes("//") || base.includes("\0")) {
      throw new TypeError("base must be a valid branch reference");
    }
    if (expectedBaseRef && base !== expectedBaseRef) {
      throw new Error("base does not match publisher configuration");
    }
  }

  return Object.freeze({
    async getBranch({ repository, branch }) {
      validateRepository(repository);
      validateTaskBranch(branch);
      try {
        await request(`/repos/${repository}/branches/${encodeURIComponent(branch)}`);
        return { exists: true };
      } catch (error) {
        if (error.message.includes("HTTP 404")) return { exists: false };
        throw error;
      }
    },

    async findPullRequest({ repository, head, base }) {
      validateRepository(repository);
      validateTaskBranch(head);
      validateBaseRef(base);
      const [owner] = repository.split("/");
      const items = await request(
        `/repos/${repository}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}`
      );
      if (!Array.isArray(items)) throw new Error("Invalid pull request response");

      return items.length
        ? { exists: true, pullRequest: {
            id: items[0].id,
            number: items[0].number,
            url: items[0].html_url,
          } }
        : { exists: false };
    },

    async createBranch({ repository, branch, base }) {
      validateRepository(repository);
      validateTaskBranch(branch);
      validateBaseRef(base);
      const source = await request(
        `/repos/${repository}/git/ref/heads/${encodeURIComponent(base)}`
      );

      if (typeof source?.object?.sha !== "string") {
        throw new Error("Base branch SHA unavailable");
      }

      await request(`/repos/${repository}/git/refs`, {
        method: "POST",
        body: {
          ref: `refs/heads/${branch}`,
          sha: source.object.sha,
        },
      });
    },

    async pushBranch({
      repository,
      branch,
      change,
      taskId,
      workspacePath,
      baseRef,
      inspection,
    }) {
      validateRepository(repository);
      validateTaskBranch(branch);

      if (!taskId || !workspacePath || !Array.isArray(change?.files) ||
        typeof baseRef !== "string") {
        throw new Error("Trusted workspace details are required");
      }
      validateBaseRef(baseRef);

      const result = await publisher.publish({
        repository,
        branch,
        taskId,
        workspacePath,
        change,
        baseRef,
        inspection,
      });

      if (result?.published !== true ||
        result.branch !== branch ||
        typeof result.commitSha !== "string" ||
        !COMMIT_SHA_PATTERN.test(result.commitSha)) {
        throw new Error("Workspace publishing was not verified");
      }

      return result;
    },

    async createPullRequest({ repository, head, base, title, body }) {
      validateRepository(repository);
      validateTaskBranch(head);
      validateBaseRef(base);
      const result = await request(`/repos/${repository}/pulls`, {
        method: "POST",
        body: { head, base, title, body },
      });

      if (!Number.isSafeInteger(result?.number) ||
          typeof result?.html_url !== "string") {
        throw new Error("Invalid pull request creation response");
      }

      return {
        id: result.id,
        number: result.number,
        url: result.html_url,
      };
    },

    async waitForRequiredChecks({ repository, pullRequest, requiredChecks }) {
      validateRepository(repository);

      if (!Number.isSafeInteger(pullRequest?.number)) {
        throw new TypeError("Pull request number is required");
      }

      const pr = await request(
        `/repos/${repository}/pulls/${pullRequest.number}`
      );

      const sha = pr?.head?.sha;
      if (typeof sha !== "string") {
        throw new Error("Pull request head SHA unavailable");
      }

      const result = await request(
        `/repos/${repository}/commits/${sha}/status`
      );

      const statuses = Array.isArray(result?.statuses) ? result.statuses : [];

      return requiredChecks.map((name) => {
        const matching = statuses.find((item) => item.context === name);
        return {
          name,
          status: matching?.state === "success"
            ? "passed"
            : matching?.state === "failure" || matching?.state === "error"
              ? "failed"
              : "unknown",
        };
      });
    },
  });
}

export default createGithubPullRequestsClient;