import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReporter } from "../src/agents/reporter.js";

async function withDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nightbench-reporter-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

const events = [
  { type: "task_started", taskId: "one" }, { type: "task_completed", taskId: "one" },
  { type: "task_rejected", taskId: "two", reason: "policy" }, { type: "task_failed", taskId: "three", message: "boom" },
  { type: "retry", taskId: "three", message: "attempt 2" }, { type: "crash", taskId: "three", message: "worker stopped" },
  { type: "resume", taskId: "three", message: "recovered" },
];

test("reports event-backed task counts and verified GitHub, CI, SonarQube evidence", async () => {
  await withDirectory(async (directory) => {
    const result = await createReporter({ outputDirectory: directory }).generate({ run: { id: "run-1", status: "finished" }, events,
      github: { verified: true, pullRequests: [{ title: "Fix bug", url: "https://github.com/acme/app/pull/12" }] },
      ci: { verified: true, tests: [{ name: "unit", status: "passed" }, { name: "integration", status: "failed" }] },
      sonarqube: { verified: true, status: "FAILED" } });
    assert.deepEqual(result.summary, { runId: "run-1", status: "finished", attempted: 3, completed: 1, rejected: 1, failed: 1, blocked: 0, reason: "" });
    const html = await readFile(result.htmlPath, "utf8");
    const markdown = await readFile(result.markdownPath, "utf8");
    assert.match(html, /github\.com\/acme\/app\/pull\/12/);
    assert.match(markdown, /unit: \*\*passed\*\*/);
    assert.match(markdown, /SonarQube quality gate[\s\S]*Failed/);
    assert.match(markdown, /attempt 2/);
    assert.match(markdown, /Crash — three/);
    assert.match(markdown, /Resume — three/);
  });
});

test("marks absent or unverified evidence indeterminate rather than successful", async () => {
  await withDirectory(async (directory) => {
    await createReporter({ outputDirectory: directory }).generate({ events: [], github: { pullRequests: [{ url: "https://github.com/x/y/pull/1" }] },
      ci: { verified: false, tests: [{ name: "unit", status: "passed" }] }, sonarqube: { status: "PASSED", verified: false } });
    const markdown = await readFile(path.join(directory, "report.md"), "utf8");
    assert.match(markdown, /No verified PR links/);
    assert.match(markdown, /no verified CI test evidence/);
    assert.match(markdown, /Indeterminate \(no verified SonarQube evidence\)/);
  });
});

test("renders blocked outcomes and task evidence without treating them as success", async () => {
  await withDirectory(async (directory) => {
    const result = await createReporter({ outputDirectory: directory }).generate({ run: { id: "blocked-run", status: "blocked", reason: "verification_indeterminate" },
      events: [{ type: "task_started", taskId: "blocked-task" }, { type: "task_blocked", taskId: "blocked-task", status: "blocked",
        reason: "checks_unknown", evidence: { workerStatus: "pending_inspection", gatekeeperStatus: "blocked" } }] });
    assert.deepEqual(result.summary, { runId: "blocked-run", status: "blocked", attempted: 1, completed: 0, rejected: 0, failed: 0,
      blocked: 1, reason: "verification_indeterminate" });
    const markdown = await readFile(result.markdownPath, "utf8");
    assert.match(markdown, /blocked-task: \*\*blocked\*\* — checks_unknown — Evidence:/);
    assert.match(markdown, /workerStatus/);
    assert.doesNotMatch(markdown, /Completed:\*\* 1/);
  });
});

test("renders failed run outcome accurately", async () => {
  await withDirectory(async (directory) => {
    await createReporter({ outputDirectory: directory }).generate({ run: { status: "failed" }, events: [{ type: "task_failed", taskId: "bad" }] });
    const html = await readFile(path.join(directory, "report.html"), "utf8");
    assert.match(html, /Status:<\/strong> failed/);
    assert.match(html, /<td>1<\/td><td>0<\/td><td>0<\/td><td>1<\/td>/);
  });
});

test("escapes untrusted event text in self-contained HTML", async () => {
  await withDirectory(async (directory) => {
    await createReporter({ outputDirectory: directory }).generate({ events: [{ type: "retry", taskId: "<img src=x onerror=alert(1)>", message: "<script>alert('x')</script>&" }] });
    const html = await readFile(path.join(directory, "report.html"), "utf8");
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt;&amp;/);
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /<style>/);
  });
});

test("writes both report files via temporary files and leaves no temporary artifacts", async () => {
  await withDirectory(async (directory) => {
    await createReporter({ outputDirectory: directory }).generate({ events: [] });
    assert.deepEqual((await readdir(directory)).sort(), ["report.html", "report.md"]);
    assert.ok((await readFile(path.join(directory, "report.html"), "utf8")).startsWith("<!doctype html>"));
  });
});

test("rejects invalid configured output paths and symlink directories", async () => {
  assert.throws(() => createReporter({ outputDirectory: "" }), /outputDirectory/);
  await withDirectory(async (directory) => {
    const output = path.join(directory, "reports");
    await symlink(directory, output, "junction");
    await assert.rejects(createReporter({ outputDirectory: output }).generate({ events: [] }), /real directory/);
  });
});
