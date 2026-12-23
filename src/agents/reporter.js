import { lstat, mkdir, rename, writeFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const RESULT_LABELS = ["attempted", "completed", "rejected", "failed", "blocked"];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value, fallback = "Not provided") {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function eventKind(event) {
  return String(event.type ?? event.event ?? event.kind ?? "").toLowerCase().replace(/[.\s-]+/g, "_");
}

function taskOutcomes(events) {
  const outcomes = new Map();
  for (const event of events) {
    if (!isRecord(event)) continue;
    const kind = eventKind(event);
    const taskId = typeof event.taskId === "string" ? event.taskId : null;
    if (!taskId) continue;
    const task = outcomes.get(taskId) ?? { id: taskId, status: "attempted", reason: null, evidence: null };
    if (event.status === "completed" || ["task_completed", "completed", "succeeded"].includes(kind)) task.status = "completed";
    else if (event.status === "rejected" || ["task_rejected", "rejected"].includes(kind)) task.status = "rejected";
    else if (event.status === "blocked" || ["task_blocked", "blocked"].includes(kind)) task.status = "blocked";
    else if (event.status === "failed" || ["task_failed", "failed", "crashed"].includes(kind)) task.status = "failed";
    if (typeof event.reason === "string") task.reason = event.reason;
    if (event.evidence !== undefined) task.evidence = event.evidence;
    outcomes.set(taskId, task);
  }
  return [...outcomes.values()];
}

function buildSummary(run, events, tasks) {
  const taskEvents = new Map();
  for (const event of events) {
    if (!isRecord(event)) continue;
    const kind = eventKind(event);
    const taskId = typeof event.taskId === "string" ? event.taskId : null;
    if (!taskId) continue;
    let task = taskEvents.get(taskId);
    if (!task) {
      task = { id: taskId, attempted: false, completed: false, rejected: false, failed: false };
      taskEvents.set(taskId, task);
    }
    if (["task_attempted", "task_started", "attempted", "started"].includes(kind) || event.status === "started") task.attempted = true;
    if (["task_completed", "completed", "succeeded"].includes(kind) || event.status === "succeeded" || event.status === "completed") {
      task.attempted = true; task.completed = true;
    }
    if (["task_rejected", "rejected"].includes(kind) || event.status === "rejected") {
      task.attempted = true; task.rejected = true;
    }
    if (["task_failed", "failed", "crashed"].includes(kind) || event.status === "failed") {
      task.attempted = true; task.failed = true;
    }
    if (["task_blocked", "blocked"].includes(kind) || event.status === "blocked") task.attempted = true;
  }
  return {
    runId: text(run?.id ?? run?.runId),
    status: text(run?.status),
    attempted: [...taskEvents.values()].filter((task) => task.attempted).length,
    completed: [...taskEvents.values()].filter((task) => task.completed).length,
    rejected: [...taskEvents.values()].filter((task) => task.rejected).length,
    failed: [...taskEvents.values()].filter((task) => task.failed).length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    reason: text(run?.reason, ""),
  };
}

function verifiedCi(evidence) {
  if (!isRecord(evidence) || evidence.verified !== true || !Array.isArray(evidence.tests)) return null;
  return evidence.tests.map((test) => isRecord(test) && typeof test.name === "string" &&
    ["passed", "failed", "skipped"].includes(test.status)
    ? { name: test.name, status: test.status, detail: typeof test.detail === "string" ? test.detail : "" }
    : { name: "Test result", status: "indeterminate", detail: "Invalid or incomplete test evidence" });
}

function verifiedPullRequests(evidence) {
  if (!isRecord(evidence) || evidence.verified !== true || !Array.isArray(evidence.pullRequests)) return [];
  return evidence.pullRequests.filter((pr) => isRecord(pr) && typeof pr.url === "string" &&
    /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?:[/?#].*)?$/.test(pr.url))
    .map((pr) => ({ title: text(pr.title, pr.url), url: pr.url }));
}

function gateStatus(evidence) {
  if (!isRecord(evidence) || evidence.verified !== true) return "Indeterminate (no verified SonarQube evidence)";
  if (evidence.status === "PASSED") return "Passed";
  if (evidence.status === "FAILED") return "Failed";
  return `Indeterminate (${text(evidence.status, "status not reported")})`;
}

function history(events, kinds) {
  return events.filter((event) => isRecord(event) && kinds.includes(eventKind(event))).map((event) => ({
    kind: eventKind(event),
    task: text(event.taskId, "Run"),
    detail: text(event.message ?? event.reason ?? event.status, "No details recorded"),
  }));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function renderMarkdown(report) {
  const lines = ["# NightBench run report", "", `- **Run:** ${report.summary.runId}`, `- **Status:** ${report.summary.status}`, "",
    ...(report.summary.reason ? [`- **Run reason:** ${report.summary.reason}`, ""] : []),
    "## Tasks", "", ...RESULT_LABELS.map((label) => `- **${label[0].toUpperCase()}${label.slice(1)}:** ${report.summary[label]}`), "",
    "### Task outcomes", "", ...(report.tasks.length ? report.tasks.map((task) => `- ${task.id}: **${task.status}**${task.reason ? ` — ${task.reason}` : ""}${task.evidence ? ` — Evidence: ${JSON.stringify(task.evidence)}` : ""}`) : ["No task outcomes recorded."]), "",
    "## Pull requests", "", ...(report.pullRequests.length ? report.pullRequests.map((pr) => `- [${pr.title}](${pr.url})`) : ["No verified PR links available."]),
    "", "## Test results", "", ...(report.tests.length ? report.tests.map((item) => `- ${item.name}: **${item.status}**${item.detail ? ` — ${item.detail}` : ""}`) : ["Indeterminate: no verified CI test evidence."]),
    "", `## SonarQube quality gate`, "", report.qualityGate, "", "## Retry history", "", ...(report.retries.length ? report.retries.map((item) => `- ${item.task}: ${item.detail}`) : ["No retry events recorded."]),
    "", "## Crashes and resumes", "", ...(report.crashes.length || report.resumes.length
      ? [...report.crashes.map((item) => `- Crash — ${item.task}: ${item.detail}`), ...report.resumes.map((item) => `- Resume — ${item.task}: ${item.detail}`)]
      : ["No crash or resume events recorded."]), ""];
  return lines.join("\n");
}

function renderHtml(report) {
  const list = (items, empty) => items.length ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : `<p>${escapeHtml(empty)}</p>`;
  const prItems = report.pullRequests.map((pr) => `<li><a href="${escapeHtml(pr.url)}">${escapeHtml(pr.title)}</a></li>`);
  const tests = (report.tests ?? []).map((item) => `${escapeHtml(item.name)}: ${escapeHtml(item.status)}${item.detail ? ` — ${escapeHtml(item.detail)}` : ""}`);
  const descriptions = (items, prefix = "") => items.map((item) => `${prefix}${item.task}: ${item.detail}`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NightBench run report</title><style>body{font:16px system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#20242a}h1,h2{color:#16324f}table{border-collapse:collapse}th,td{padding:.45rem .8rem;border:1px solid #bbb;text-align:left}</style></head><body><h1>NightBench run report</h1><p><strong>Run:</strong> ${escapeHtml(report.summary.runId)}<br><strong>Status:</strong> ${escapeHtml(report.summary.status)}</p><h2>Tasks</h2><table><thead><tr>${RESULT_LABELS.map((label) => `<th>${escapeHtml(label[0].toUpperCase() + label.slice(1))}</th>`).join("")}</tr></thead><tbody><tr>${RESULT_LABELS.map((label) => `<td>${report.summary[label]}</td>`).join("")}</tr></tbody></table><h3>Task outcomes</h3>${list(report.tasks.map((task) => `${task.id}: ${task.status}${task.reason ? ` — ${task.reason}` : ""}${task.evidence ? ` — Evidence: ${JSON.stringify(task.evidence)}` : ""}`), "No task outcomes recorded.")}<h2>Pull requests</h2>${prItems.length ? `<ul>${prItems.join("")}</ul>` : "<p>No verified PR links available.</p>"}<h2>Test results</h2>${list(tests, "Indeterminate: no verified CI test evidence.")}<h2>SonarQube quality gate</h2><p>${escapeHtml(report.qualityGate)}</p><h2>Retry history</h2>${list(descriptions(report.retries), "No retry events recorded.")}<h2>Crashes and resumes</h2>${list([...descriptions(report.crashes, "Crash — "), ...descriptions(report.resumes, "Resume — ")], "No crash or resume events recorded.")}</body></html>`;
}

async function ensureSafeDirectory(directory) {
  await mkdir(directory, { recursive: true });
  const stats = await lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new TypeError("Report output directory must be a real directory");
}

async function atomicWrite(directory, filename, content) {
  const target = path.resolve(directory, filename);
  const relative = path.relative(path.resolve(directory), target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TypeError("Report path must stay inside the configured output directory");
  }
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink() || !stats.isFile()) throw new TypeError("Report target must be a regular file");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = path.join(directory, `.${filename}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Create HTML and Markdown reports only from supplied persisted events and verified evidence. */
export function createReporter({ outputDirectory = path.join(os.homedir(), ".nightbench", "reports") } = {}) {
  if (typeof outputDirectory !== "string" || !outputDirectory.trim()) throw new TypeError("outputDirectory must be a non-empty path");
  const directory = path.resolve(outputDirectory);
  return Object.freeze({
    async generate({ run = {}, events, github, ci, sonarqube } = {}) {
      if (!Array.isArray(events)) throw new TypeError("events must be the persisted event array");
      await ensureSafeDirectory(directory);
      const retries = history(events, ["retry", "task_retry", "retry_attempted"]);
      const crashes = history(events, ["crash", "run_crashed", "task_failed"]);
      const resumes = history(events, ["resume", "run_resumed"]);
      const tasks = taskOutcomes(events);
      const report = { summary: buildSummary(run, events, tasks), tasks, pullRequests: verifiedPullRequests(github), tests: verifiedCi(ci) ?? [],
        qualityGate: gateStatus(sonarqube), retries, crashes, resumes };
      const html = renderHtml(report);
      const markdown = renderMarkdown(report);
      await atomicWrite(directory, "report.html", html);
      await atomicWrite(directory, "report.md", markdown);
      return { htmlPath: path.join(directory, "report.html"), markdownPath: path.join(directory, "report.md"), summary: report.summary };
    },
  });
}

export default createReporter;
