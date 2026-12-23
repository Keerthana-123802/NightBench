// These are unit tests: every Git process is mocked and no GitHub request is made.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGitWorkspacePublisher } from "../src/integrations/git-workspace-publisher.js";

const token = "ghp-never-log-this-token";
const baseSha = "a".repeat(40);
const commitSha = "b".repeat(40);
const inspection = { status: "pass", pass: true, findings: [] };

async function withPublisher(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-publisher-unit-"));
  const repositoryPath = path.join(root, "repo");
  const workspaceRoot = path.join(root, "worktrees");
  const workspacePath = path.join(workspaceRoot, "task-1-owned");
  await mkdir(repositoryPath);
  await mkdir(workspacePath, { recursive: true });

  const state = {
    taskId: "task-1",
    repositoryPath,
    workspacePath,
    branch: "nightbench/task-1-owned",
    baseRef: "feature",
    baseSha,
    change: {
      files: [{
        path: "src/change.js",
        status: "modified",
        patch: "approved patch",
      }],
    },
    unapproved: false,
    symlink: false,
  };
  const workspace = {
    async getWorkspaceMetadataForTask({ taskId }) {
      if (taskId !== state.taskId) throw new Error("worktree task identity mismatch");
      return {
        taskId: state.taskId,
        path: state.workspacePath,
        branch: state.branch,
        repositoryPath: state.repositoryPath,
        baseRef: state.baseRef,
        baseSha: state.baseSha,
      };
    },
    async inspectChanges({ workspacePath: requestedPath }) {
      if (requestedPath !== state.workspacePath) throw new Error("workspace identity mismatch");
      if (state.symlink) throw new Error("symlink or reparse point in changed path");
      if (state.unapproved) throw new Error("changed path outside allowed roots");
      return state.change.files.map((file) => file.path);
    },
    async readStructuredChange() {
      return state.change;
    },
  };

  try {
    await run({ root, repositoryPath, workspaceRoot, workspacePath, state, workspace });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function mockedGitRunner(state, options = {}) {
  const calls = [];
  let committed = false;
  let pushed = false;
  let statusCalls = 0;
  const runGit = async ({ cwd, args, env }) => {
    calls.push({ cwd, args, env });

    if (args[0] === "remote" && args[1] === "get-url") {
      const url = args.includes("--push")
        ? options.pushRemoteUrl ?? "https://github.com/acme/app.git"
        : options.remoteUrl ?? "https://github.com/acme/app.git";
      return `${url}\n`;
    }
    if (args[0] === "check-ref-format") return "";
    if (args[0] === "branch" && args[1] === "--show-current") {
      return `${state.branch}\n`;
    }
    if (args[0] === "rev-parse") {
      if (args.includes("HEAD^")) return `${baseSha}\n`;
      if (args.some((arg) => arg.includes("^{commit}"))) {
        return `${committed ? commitSha : baseSha}\n`;
      }
      return `${committed ? commitSha : baseSha}\n`;
    }
    if (args[0] === "diff" && args.includes("--numstat")) {
      return `1\t1\t${state.change.files[0].path}\n`;
    }
    if (args[0] === "diff" && args.includes("--cached") && args.includes("--name-only")) {
      return `${(options.stagedPaths ?? [state.change.files[0].path]).join("\0")}\0`;
    }
    if (args[0] === "diff" && args.includes("--cached")) return "approved-diff";
    if (args[0] === "diff" && args.includes("--name-only")) return "";
    if (args[0] === "diff") return "approved-diff";
    if (args[0] === "status") {
      statusCalls += 1;
      return statusCalls === 1 ? ` M ${state.change.files[0].path}\0` : "";
    }
    if (args[0] === "ls-files" && args[1] === "-u") return "";
    if (args[0] === "ls-files" && args[1] === "--others") {
      return options.unexpectedFile ? "src/unexpected.tmp\0" : "";
    }
    if (args[0] === "ls-remote") {
      const reference = args[args.length - 1];
      if (reference === `refs/heads/${state.baseRef}`) {
        return `${baseSha}\t${reference}\n`;
      }
      if (!pushed) {
        return `${options.existingBranchSha ?? baseSha}\t${reference}\n`;
      }
      return `${options.remoteShaAfterPush ?? commitSha}\t${reference}\n`;
    }
    if (args[0] === "--literal-pathspecs" && args[1] === "add") return "";
    if (args[0] === "commit") {
      committed = true;
      return "";
    }
    if (args[0] === "diff-tree") return `${state.change.files[0].path}\0`;
    if (args[0] === "push") {
      if (options.failPush) throw new Error(`push failed: ${token}`);
      pushed = true;
      return "push output";
    }

    throw new Error(`Unexpected mocked Git command: ${args.join(" ")}`);
  };

  return { runGit, calls };
}

function publisherFor({ repositoryPath, workspaceRoot, workspace, runGit }) {
  return createGitWorkspacePublisher({
    repositoryPath,
    workspaceRoot,
    allowedPaths: ["src"],
    baseRef: "feature",
    repository: "acme/app",
    token,
  }, { runGit, gitWorkspace: workspace });
}

function publishRequest(state, change = state.change) {
  return {
    taskId: state.taskId,
    workspacePath: state.workspacePath,
    branch: state.branch,
    repository: "acme/app",
    baseRef: "feature",
    change,
    inspection,
  };
}

test("publishes the owned workspace only after verifying the Inspector snapshot", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    const result = await publisher.publish(publishRequest(state));

    assert.deepEqual(result, {
      published: true,
      branch: state.branch,
      commitSha,
    });
    const push = mock.calls.find((call) => call.args[0] === "push");
    assert.ok(push);
    assert.equal(push.args.includes("--force"), false);
    assert.equal(push.args.some((arg) => arg.startsWith("+")), false);
  });
});

test("rejects a wrong task ID or workspace path before any Git process", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish({ ...publishRequest(state), taskId: "other-task" }),
      /task identity/i
    );
    await assert.rejects(
      publisher.publish({ ...publishRequest(state), workspacePath: repositoryPath }),
      /ownership|workspace/i
    );
    assert.equal(mock.calls.length, 0);
  });
});

test("rejects a wrong branch, base reference, or stored base commit", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish({ ...publishRequest(state), branch: "nightbench/other-task" }),
      /ownership|metadata/i
    );
    await assert.rejects(
      publisher.publish({ ...publishRequest(state), baseRef: "other-base" }),
      /invalid/i
    );

    state.baseSha = "c".repeat(40);
    await assert.rejects(
      publisher.publish(publishRequest(state)),
      /base commit mismatch/i
    );
  });
});

test("rejects unapproved files and files modified after Inspector approval", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish(publishRequest(state, {
        files: [{ ...state.change.files[0], patch: "changed after inspection" }],
      })),
      /snapshot/i
    );
    state.unapproved = true;
    await assert.rejects(publisher.publish(publishRequest(state)), /outside allowed roots/i);
    assert.equal(mock.calls.length, 0);
  });
});

test("rejects symlinks and path traversal in the approved snapshot", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish(publishRequest(state, {
        files: [{ path: "../outside", status: "added" }],
      })),
      /invalid/i
    );
    state.symlink = true;
    await assert.rejects(publisher.publish(publishRequest(state)), /symlink|reparse/i);
    assert.equal(mock.calls.length, 0);
  });
});

test("rejects unexpected ignored files and staged paths outside the approved snapshot", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const ignoredMock = mockedGitRunner(state, { unexpectedFile: true });
    const ignoredPublisher = publisherFor({
      repositoryPath, workspaceRoot, workspace, runGit: ignoredMock.runGit,
    });
    await assert.rejects(
      ignoredPublisher.publish(publishRequest(state)),
      /unexpected ignored files/i
    );

    const stagedMock = mockedGitRunner(state, {
      stagedPaths: ["src/change.js", "src/unapproved.js"],
    });
    const stagedPublisher = publisherFor({
      repositoryPath, workspaceRoot, workspace, runGit: stagedMock.runGit,
    });
    await assert.rejects(
      stagedPublisher.publish(publishRequest(state)),
      /staged changes do not match/i
    );
    assert.equal(stagedMock.calls.some((call) => call.args[0] === "push"), false);
  });
});

test("rejects force-push requests and never adds force options", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state);
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish({ ...publishRequest(state), force: true }),
      /invalid/i
    );
    assert.equal(mock.calls.length, 0);

    await publisher.publish(publishRequest(state));
    const push = mock.calls.find((call) => call.args[0] === "push");
    assert.ok(push);
    assert.equal(push.args.includes("--force"), false);
    assert.equal(push.args.includes("--force-with-lease"), false);
  });
});

test("fails closed on push failure and does not expose credentials", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state, { failPush: true });
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish(publishRequest(state)),
      (error) => {
        assert.doesNotMatch(error.message, new RegExp(token));
        assert.doesNotMatch(error.message, /push failed/);
        return true;
      }
    );

    const push = mock.calls.find((call) => call.args[0] === "push");
    assert.ok(push);
    assert.equal(push.args.some((arg) => arg.includes(token)), false);
    assert.equal("GITHUB_TOKEN" in push.env, false);
    assert.ok(push.env.GIT_CONFIG_VALUE_1.includes(
      Buffer.from(`x-access-token:${token}`).toString("base64")
    ));
  });
});

test("rejects an unrelated existing branch before commit or push", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state, { existingBranchSha: "c".repeat(40) });
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish(publishRequest(state)),
      /branch is missing or conflicts/i
    );
    assert.equal(mock.calls.some((call) => call.args[0] === "commit"), false);
    assert.equal(mock.calls.some((call) => call.args[0] === "push"), false);
  });
});

test("rejects a Git remote that does not match the configured repository", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    for (const options of [
      { remoteUrl: "https://github.com/other/repository.git" },
      { pushRemoteUrl: "https://github.com/other/repository.git" },
    ]) {
      const mock = mockedGitRunner(state, options);
      const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
      await assert.rejects(
        publisher.publish(publishRequest(state)),
        /remote repository identity mismatch/i
      );
      assert.equal(mock.calls.some((call) => call.args[0] === "push"), false);
    }
  });
});

test("does not report success when the verified remote SHA differs", async () => {
  await withPublisher(async ({ repositoryPath, workspaceRoot, workspace, state }) => {
    const mock = mockedGitRunner(state, { remoteShaAfterPush: "c".repeat(40) });
    const publisher = publisherFor({ repositoryPath, workspaceRoot, workspace, runGit: mock.runGit });
    await assert.rejects(
      publisher.publish(publishRequest(state)),
      /commit verification failed/i
    );
  });
});
