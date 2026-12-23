import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGitWorkspace } from "../src/integrations/git-workspace.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  return execFileAsync("git", args, { cwd, encoding: "utf8" });
}

async function withRepository(run, branch = "feature") {
  const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-git-workspace-"));
  const repositoryPath = path.join(root, "repo");
  const workspaceRoot = path.join(root, "worktrees");
  await mkdir(repositoryPath);
  try {
    await git(repositoryPath, "init", "-b", branch);
    await git(repositoryPath, "config", "user.name", "NightBench Tests");
    await git(repositoryPath, "config", "user.email", "tests@example.invalid");
    await mkdir(path.join(repositoryPath, "tests"));
    await mkdir(path.join(repositoryPath, "src"));
    await writeFile(path.join(repositoryPath, "tests", "sample.test.js"), "export {};\n");
    await writeFile(path.join(repositoryPath, "src", "original.js"), "export {};\n");
    await git(repositoryPath, "add", ".");
    await git(repositoryPath, "commit", "-m", "initial");
    await run({ root, repositoryPath, workspaceRoot });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function adapterConfig(repositoryPath, workspaceRoot, testCommands = [{ executable: process.execPath, args: ["-e", "process.exit(0)"] }]) {
  return { repositoryPath, workspaceRoot, allowedPaths: ["src", "tests"], testCommands };
}

test("inspects configured test results and staged paths", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const adapter = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot, [
      { executable: process.execPath, args: ["-e", "process.exit(0)"] },
      { executable: process.execPath, args: ["-e", "process.exit(7)"] },
    ]));
    await writeFile(path.join(repositoryPath, "src", "staged.js"), "export {};\n");
    await git(repositoryPath, "add", "src/staged.js");
    const report = await adapter.inspectRepository({ repositoryPath });
    assert.deepEqual(report.tests.map(({ status, exitCode }) => ({ status, exitCode })), [
      { status: "passed", exitCode: 0 }, { status: "failed", exitCode: 7 },
    ]);
    assert.deepEqual(report.stagedPaths, ["src/staged.js"]);
    assert.deepEqual(await adapter.inspectRepository({ repositoryPath, stagedOnly: true }), { stagedPaths: ["src/staged.js"] });
  });
});

test("creates unique isolated task worktrees, reads changes, stages allowed paths, and cleans only its worktree", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const adapter = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    const first = await adapter.prepareWorkspace({ repositoryPath, workspaceRoot, taskId: "task-1" });
    const second = await adapter.prepareWorkspace({ repositoryPath, workspaceRoot, taskId: "task-1" });
    assert.equal(first.path, second.path);
    assert.equal(first.branch, second.branch);
    assert.match(first.branch, /^nightbench\/task-1-/);
    await writeFile(path.join(first.path, "tests", "sample.test.js"), "export const changed = true;\n");
    assert.deepEqual(await adapter.inspectChanges({ workspacePath: first.path, allowedPaths: ["tests"] }), ["tests/sample.test.js"]);
    assert.match(await adapter.readDiff({ workspacePath: first.path, allowedPaths: ["tests"] }), /changed = true/);
    assert.deepEqual(await adapter.stageChanges({ workspacePath: first.path, allowedPaths: ["tests"] }), {
      staged: true, stagedPaths: ["tests/sample.test.js"],
    });
    await writeFile(path.join(first.path, "tests", "new.test.js"), "export const added = true;\n");
    const structured = await adapter.readStructuredChange({ workspacePath: first.path, allowedPaths: ["tests"] });
    assert.deepEqual(structured.files.map(({ path: filePath, status }) => ({ path: filePath, status })), [
      { path: "tests/new.test.js", status: "added" }, { path: "tests/sample.test.js", status: "modified" },
    ]);
    assert.equal(structured.files[0].content, "export const added = true;\n");
    assert.ok(structured.files[0].content.length > 0);
    await git(first.path, "add", "tests/new.test.js");
    const stagedAdded = await adapter.readStructuredChange({ workspacePath: first.path, allowedPaths: ["tests"] });
    assert.equal(stagedAdded.files.find((file) => file.path === "tests/new.test.js").content, "export const added = true;\n");
    assert.match(structured.files[1].patch, /export const changed = true/);
    await assert.rejects(adapter.cleanupWorkspace({ workspacePath: first.path }), /modified or untracked/);
    await git(first.path, "clean", "-fd");
    await git(first.path, "reset", "--hard", "HEAD");
    await assert.deepEqual(await adapter.cleanupWorkspace({ workspacePath: first.path }), {
      removed: true, path: first.path, branch: first.branch,
    });
    await assert.rejects(readFile(first.path), { code: "ENOENT" });
    await assert.rejects(adapter.cleanupWorkspace({ workspacePath: second.path }), /ENOENT|recovery metadata/);
    const branches = (await git(repositoryPath, "branch", "--list", "nightbench/*")).stdout;
    assert.match(branches, /nightbench\/task-1-/); // Cleanup leaves task branches intact.
  });
});

test("rejects symlinked changed paths before reading or staging", async () => {
  await withRepository(async ({ root, repositoryPath, workspaceRoot }) => {
    const adapter = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    const workspace = await adapter.prepareWorkspace({ taskId: "symlink-task" });
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "escape.test.js"), "export {};\n");
    await symlink(outside, path.join(workspace.path, "tests", "escape"), "junction");
    await assert.rejects(adapter.readStructuredChange({ workspacePath: workspace.path, allowedPaths: ["tests"] }), /symlink|reparse|outside worktree/i);
    await assert.rejects(adapter.stageChanges({ workspacePath: workspace.path, allowedPaths: ["tests"] }), /symlink|reparse|outside worktree/i);
  });
});

test("durably fences a possibly-started Tirion invocation across adapter restarts", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const first = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    const workspace = await first.prepareWorkspace({ taskId: "crash-replay" });
    await first.claimTirionInvocation({ taskId: "crash-replay", workspacePath: workspace.path });
    const restarted = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    await assert.rejects(restarted.claimTirionInvocation({ taskId: "crash-replay", workspacePath: workspace.path }), /may already have started|indeterminate/);
    await assert.rejects(restarted.cleanupWorkspace({ workspacePath: workspace.path }), /Tirion may have run/);
  });
});

test("recovers task worktree after adapter restart and rejects mismatched recovery identity", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const first = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    const created = await first.prepareWorkspace({ taskId: "restart-task" });
    const restarted = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    assert.deepEqual(await restarted.getWorkspaceForTask({ taskId: "restart-task" }), created);
    const metadata = await restarted.getWorkspaceMetadataForTask({ taskId: "restart-task" });
    assert.equal(metadata.taskId, "restart-task");
    assert.equal(metadata.path, created.path);
    assert.equal(metadata.branch, created.branch);
    assert.equal(metadata.baseRef, "HEAD");
    assert.match(metadata.baseSha, /^[0-9a-f]{40,64}$/i);
    assert.equal(metadata.repositoryPath, repositoryPath);
    await assert.rejects(restarted.getWorkspaceForTask({ taskId: "other-task" }), /recovery metadata|ENOENT/);
    const metadataPath = path.join(workspaceRoot, `.${path.basename(created.path)}.nightbench-owner.json`);
    const original = await readFile(metadataPath, "utf8");
    await writeFile(metadataPath, JSON.stringify({ ...JSON.parse(original), branch: "nightbench/forged" }));
    await assert.rejects(restarted.getWorkspaceForTask({ taskId: "restart-task" }), /metadata|branch/);
    await writeFile(metadataPath, original);
    await restarted.cleanupWorkspace({ workspacePath: created.path });
  });
});

test("rejects changed paths outside allowed roots and cannot broaden configured roots", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const adapter = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    const workspace = await adapter.prepareWorkspace({ taskId: "policy" });
    await writeFile(path.join(workspace.path, "README.md"), "not approved\n");
    await assert.rejects(adapter.inspectChanges({ workspacePath: workspace.path }), /outside allowed roots/);
    await assert.rejects(adapter.stageChanges({ workspacePath: workspace.path }), /outside allowed roots/);
    await assert.rejects(adapter.inspectChanges({ workspacePath: workspace.path, allowedPaths: ["."] }), /must not contain empty/);
    await rm(path.join(workspace.path, "README.md"));
    await adapter.cleanupWorkspace({ workspacePath: workspace.path });
  });
});

test("rejects protected main and develop repositories and invalid repository/workspace paths", async () => {
  for (const branch of ["main", "develop"]) {
    await withRepository(async ({ repositoryPath, workspaceRoot }) => {
      const adapter = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
      await assert.rejects(adapter.prepareWorkspace({ taskId: "blocked" }), new RegExp(`operations on ${branch} are prohibited`));
      assert.equal((await git(repositoryPath, "branch", "--show-current")).stdout.trim(), branch);
    }, branch);
  }

  await withRepository(async ({ root, repositoryPath, workspaceRoot }) => {
    const adapter = createGitWorkspace(adapterConfig(path.join(root, "missing"), workspaceRoot));
    await assert.rejects(adapter.inspectRepository(), /ENOENT/);
    const valid = createGitWorkspace(adapterConfig(repositoryPath, workspaceRoot));
    await assert.rejects(valid.inspectChanges({ workspacePath: root }), /outside configured workspaceRoot/);
    assert.throws(() => createGitWorkspace({ repositoryPath, workspaceRoot, allowedPaths: ["src"] }), /testCommands must/);
  });
});

