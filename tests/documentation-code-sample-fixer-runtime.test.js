import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDocumentationCodeSampleFixerRuntime } from "../src/integrations/documentation-code-sample-fixer-runtime.js";

const execFileAsync = promisify(execFile);
async function git(cwd, ...args) { return execFileAsync("git", args, { cwd, encoding: "utf8" }); }

async function withRepository(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "nightbench-docfix-runtime-"));
  const repositoryPath = path.join(root, "repo");
  const workspaceRoot = path.join(root, "worktrees");
  await mkdir(path.join(repositoryPath, "docs"), { recursive: true });
  try {
    await git(repositoryPath, "init", "-b", "feature");
    await git(repositoryPath, "config", "user.name", "NightBench Tests");
    await git(repositoryPath, "config", "user.email", "tests@example.invalid");
    await writeFile(path.join(repositoryPath, "README.md"), "[Guide](docs/guide.md)\n");
    await writeFile(path.join(repositoryPath, "docs", "Guide.md"), "# Guide\n\n```js\nconst = ;\n```\n");
    await git(repositoryPath, "add", ".");
    await git(repositoryPath, "commit", "-m", "initial");
    await run({ root, repositoryPath, workspaceRoot });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function configuration(repositoryPath, workspaceRoot) {
  return { repositoryPath, workspaceRoot, allowedPaths: ["README.md", "docs"], dockerImage: "nightbench-worker:stable",
    tirionExecutable: "trusted-tirion", timeoutMs: 10_000, maxChangedFiles: 4 };
}

test("scans real Markdown files, validates JavaScript without executing it, repairs in owned worktree, and proves stages", async () => {
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    let invocations = 0;
    const runtime = createDocumentationCodeSampleFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      invokeFixer: async ({ workspacePath, prompt }) => {
        invocations += 1;
        assert.match(prompt, /Do not push, merge/);
        const readme = path.join(workspacePath, "README.md");
        await writeFile(readme, (await readFile(readme, "utf8")).replace("docs/guide.md", "docs/Guide.md"));
        return { exitCode: 0 };
      },
    });
    const found = await runtime.findWork();
    assert.equal(found.status, "ready");
    assert.deepEqual(found.tasks.map((task) => task.kind).sort(), ["code_sample_syntax", "markdown_link_case"]);
    assert.match(found.tasks.find((task) => task.kind === "code_sample_syntax").explanation, /SyntaxError|Unexpected token/);
    const linkTask = found.tasks.find((task) => task.kind === "markdown_link_case");
    const repaired = await runtime.doWork(linkTask);
    assert.equal(repaired.status, "staged");
    assert.equal(invocations, 1);
    assert.deepEqual(await runtime.proveStages(linkTask), {
      status: "proven", reason: "documentation_change_staged", stagedPaths: ["README.md"],
    });
    assert.equal((await runtime.getStructuredChange(linkTask, repaired)).files[0].path, "README.md");
    await assert.rejects(runtime.assertChangeUnchanged(linkTask, repaired, { files: [] }), /worktree changed/);
  });
});

test("rejects invalid roots and never scans an unapproved path", async () => {
  assert.throws(() => createDocumentationCodeSampleFixerRuntime({ repositoryPath: "/repo", workspaceRoot: "/work",
    allowedPaths: ["../private"], dockerImage: "image", tirionExecutable: "tirion" }), /path traversal/);
  await withRepository(async ({ repositoryPath, workspaceRoot }) => {
    const runtime = createDocumentationCodeSampleFixerRuntime(configuration(repositoryPath, workspaceRoot), {
      invokeFixer: async () => ({ exitCode: 0 }),
    });
    assert.equal((await runtime.findWork()).tasks.length, 2);
  });
});
