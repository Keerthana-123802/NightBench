
// Unit tests use mocked fetch and publisher capabilities; they do not call GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { createGithubPullRequestsClient } from "../src/integrations/github-pull-requests.js";

function mockFetch(handler) {
  const calls = [];

  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), ...options });
    const result = await handler(String(url), options);

    return {
      status: result.status ?? 200,
      async json() {
        return result.body ?? {};
      },
    };
  };

  return { fetchImpl, calls };
}

function createClient(fetchImpl) {
  return createGithubPullRequestsClient({
    token: "test-token",
    fetchImpl,
    publisherConfiguration: {
      repositoryPath: "C:\\repositories\\app",
      workspaceRoot: "C:\\nightbench\\worktrees",
      allowedPaths: ["src"],
      baseRef: "main",
      repository: "org/repo",
    },
  });
}

test("constructs the real workspace publisher from explicit production configuration", () => {
  const { fetchImpl } = mockFetch(async () => ({ body: {} }));
  const client = createGithubPullRequestsClient({
    token: "test-token",
    fetchImpl,
    publisherConfiguration: {
      repositoryPath: "C:\\repositories\\app",
      workspaceRoot: "C:\\nightbench\\worktrees",
      allowedPaths: ["src"],
      baseRef: "main",
      repository: "org/repo",
    },
  });

  assert.equal(typeof client.pushBranch, "function");
  assert.throws(() => createGithubPullRequestsClient({
    token: "test-token",
    fetchImpl,
  }), /publisher/i);
});

test("creates a branch from the requested base", async () => {
  const { fetchImpl, calls } = mockFetch(async () => ({
    body: { object: { sha: "abc123" } },
  }));

  const client = createClient(fetchImpl);

  await client.createBranch({
    repository: "org/repo",
    branch: "nightbench/task-1",
    base: "main",
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "POST");
  assert.match(calls[1].body, /abc123/);
});

test("routes pushes through the real publisher and requires Inspector approval", async () => {
  const { fetchImpl } = mockFetch(async () => ({ body: {} }));
  const client = createGithubPullRequestsClient({
    token: "test-token",
    fetchImpl,
    publisherConfiguration: {
      repositoryPath: "C:\\repositories\\app",
      workspaceRoot: "C:\\nightbench\\worktrees",
      allowedPaths: ["src"],
      baseRef: "main",
      repository: "org/repo",
    },
  });

  await assert.rejects(client.pushBranch({
    repository: "org/repo",
    branch: "nightbench/task-1",
    taskId: "task-1",
    workspacePath: "C:/trusted/worktrees/task-1",
    baseRef: "main",
    change: { files: [] },
    inspection: { status: "reject", pass: false, findings: [] },
  }), /publishing request is invalid/);
});

test("rejects publishing without trusted workspace details", async () => {
  const { fetchImpl } = mockFetch(async () => ({ body: {} }));
  const client = createClient(fetchImpl);

  await assert.rejects(
    client.pushBranch({
      repository: "org/repo",
      branch: "nightbench/task-1",
      change: { files: [] },
    }),
    /Trusted workspace details/
  );
});

test("redacts credential-bearing transport errors", async () => {
  const client = createGithubPullRequestsClient({
    token: "test-token",
    fetchImpl: async () => {
      throw new Error("GitHub request failed with HTTP 401 test-token");
    },
    publisherConfiguration: {
      repositoryPath: "C:\\repositories\\app",
      workspaceRoot: "C:\\nightbench\\worktrees",
      allowedPaths: ["src"],
      baseRef: "main",
      repository: "org/repo",
    },
  });

  await assert.rejects(
    client.getBranch({ repository: "org/repo", branch: "nightbench/task-1" }),
    (error) => {
      assert.equal(error.message, "GitHub API request failed");
      assert.doesNotMatch(error.message, /test-token/);
      return true;
    }
  );
});

test("creates a pull request and returns its real URL", async () => {
  const { fetchImpl } = mockFetch(async () => ({
    body: {
      id: 5,
      number: 12,
      html_url: "https://github.com/org/repo/pull/12",
    },
  }));

  const client = createClient(fetchImpl);

  const result = await client.createPullRequest({
    repository: "org/repo",
    head: "nightbench/task-1",
    base: "main",
    title: "Test PR",
    body: "Test",
  });

  assert.equal(result.number, 12);
  assert.equal(result.url, "https://github.com/org/repo/pull/12");
});

test("maps GitHub commit statuses to required check results", async () => {
  const { fetchImpl, calls } = mockFetch(async (url) => {
    if (url.includes("/pulls/12")) {
      return {
        body: {
          head: { sha: "abc123" },
        },
      };
    }

    if (url.includes("/commits/abc123/status")) {
      return {
        body: {
          statuses: [
            { context: "unit", state: "success" },
            { context: "integration", state: "pending" },
          ],
        },
      };
    }

    throw new Error("Unexpected URL");
  });

  const client = createClient(fetchImpl);

  const result = await client.waitForRequiredChecks({
    repository: "org/repo",
    pullRequest: { number: 12 },
    requiredChecks: ["unit", "integration"],
  });

  assert.deepEqual(result, [
    { name: "unit", status: "passed" },
    { name: "integration", status: "unknown" },
  ]);

  assert.equal(calls.length, 2);
});
