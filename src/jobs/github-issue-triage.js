import { createHash } from "node:crypto";

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function validRepository(value) {
  return typeof value === "string" && REPOSITORY_PATTERN.test(value) && value.split("/").every((part) => part !== "." && part !== "..");
}
const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PRIORITIES = ["P0", "P1", "P2", "P3"];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value, maxLength = 20000) {
  return typeof value === "string" ? value.replace(/\0/g, "").trim().slice(0, maxLength) : "";
}

function classify(issue) {
  const text = `${issue.title}\n${issue.body}`.toLowerCase();
  const labels = issue.labels.map((label) => label.toLowerCase());
  const has = (...terms) => terms.some((term) => labels.includes(term) || text.includes(term));
  const type = has("security", "vulnerability", "cve") ? "security" :
    has("bug", "defect", "crash", "regression") ? "bug" :
      has("feature", "enhancement", "request") ? "feature" :
        has("documentation", "docs") ? "documentation" : "maintenance";
  const lowPriority = labels.includes("low") || /\blow\b/.test(text);
  const priority = has("p0", "critical", "sev0", "sev-0") ? "P0" :
    has("p1", "urgent", "sev1", "sev-1") ? "P1" :
      has("p3", "nice to have") || lowPriority ? "P3" : "P2";
  const severity = has("critical", "sev0", "sev-0", "sev1", "sev-1") ? "critical" :
    has("major", "high severity", "sev2", "sev-2") ? "high" :
      has("minor", "low severity", "sev3", "sev-3") ? "low" : "normal";
  return { type, priority, severity };
}

function summarize(issue, classification) {
  const description = issue.body.replace(/\s+/g, " ").trim();
  const summary = description ? `${issue.title}: ${description}` : issue.title;
  const recommendation = classification.type === "security" || classification.severity === "critical" ?
    "Immediately validate impact, reproduce in a controlled environment, and route to the security/on-call owner; avoid disclosing exploit details publicly." :
    classification.type === "bug" ? "Reproduce the reported behavior, identify affected versions, and add a regression test before fixing." :
      classification.type === "feature" ? "Clarify the user need and acceptance criteria, then estimate scope before implementation." :
        classification.type === "documentation" ? "Verify the documented behavior against the current product and submit a focused documentation update." :
          "Confirm the request and affected component, then split any independent work into reviewable changes.";
  return { summary: summary.slice(0, 1200), recommendation };
}

function normalizeIssue(raw, repository) {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.number) || raw.number < 1 || raw.pull_request ||
    typeof raw.title !== "string" || !raw.title.trim() || typeof raw.html_url !== "string" ||
    raw.html_url !== `https://github.com/${repository}/issues/${raw.number}`) return null;
  const title = cleanText(raw.title, 500);
  if (!title) return null;
  const labels = Array.isArray(raw.labels) ? raw.labels.flatMap((label) => {
    if (typeof label === "string") return [cleanText(label, 100)].filter(Boolean);
    return isRecord(label) && typeof label.name === "string" ? [cleanText(label.name, 100)].filter(Boolean) : [];
  }).slice(0, 100) : [];
  const body = cleanText(raw.body, 20000);
  const id = `issue-${createHash("sha256").update(`${repository}#${raw.number}`).digest("hex").slice(0, 32)}`;
  const issue = { taskId: id, jobType: "github_issue_triage", repository, number: raw.number, title, body,
    url: raw.html_url, labels: [...new Set(labels)], state: raw.state === "closed" ? "closed" : "open" };
  const classification = classify(issue);
  return { ...issue, ...classification, ...summarize(issue, classification) };
}

/** Triage issues from a trusted GitHub issues capability; issue content is always untrusted data. */
export function createGithubIssueTriage({ repositories, github, maxIssuesPerRepository = 100 } = {}) {
  if (!Array.isArray(repositories) || repositories.length === 0 || repositories.some((repository) =>
    !validRepository(repository)) || new Set(repositories).size !== repositories.length) {
    throw new TypeError("repositories must be a non-empty list of unique owner/repository names");
  }
  if (!Number.isSafeInteger(maxIssuesPerRepository) || maxIssuesPerRepository < 1 || maxIssuesPerRepository > 1000) {
    throw new TypeError("maxIssuesPerRepository must be an integer from 1 to 1000");
  }
  if (typeof github?.listIssues !== "function") throw new TypeError("github.listIssues must be a function");
  return Object.freeze({
    async findWork() {
      const issues = [];
      for (const repository of repositories) {
        let fetched;
        try {
          fetched = await github.listIssues({ repository, state: "open", perPage: Math.min(100, maxIssuesPerRepository),
            maxIssues: maxIssuesPerRepository });
        } catch {
          return { status: "failed", reason: "github_issue_retrieval_failed", tasks: [] };
        }
        if (!Array.isArray(fetched)) return { status: "failed", reason: "invalid_github_issue_response", tasks: [] };
        for (const raw of fetched) {
          const issue = normalizeIssue(raw, repository);
          if (issue) issues.push(issue);
        }
      }
      const unique = new Map();
      for (const issue of issues) if (!unique.has(issue.taskId)) unique.set(issue.taskId, issue);
      return { status: "ready", tasks: [...unique.values()].sort((a, b) => a.taskId.localeCompare(b.taskId)) };
    },
    triage(task) {
      if (!isRecord(task) || task.jobType !== "github_issue_triage" || typeof task.taskId !== "string" ||
        !ISSUE_ID_PATTERN.test(task.taskId) || !repositories.includes(task.repository) ||
        !Number.isSafeInteger(task.number) || task.number < 1 || typeof task.title !== "string" || !task.title.trim() ||
        task.url !== `https://github.com/${task.repository}/issues/${task.number}` ||
        task.taskId !== `issue-${createHash("sha256").update(`${task.repository}#${task.number}`).digest("hex").slice(0, 32)}`) {
        return { status: "rejected", reason: "invalid_or_unapproved_issue" };
      }
      const normalized = { ...task, title: cleanText(task.title, 500), body: cleanText(task.body),
        labels: Array.isArray(task.labels) ? task.labels.flatMap((label) =>
          typeof label === "string" ? [cleanText(label, 100)].filter(Boolean) :
            isRecord(label) && typeof label.name === "string" ? [cleanText(label.name, 100)].filter(Boolean) : []) : [] };
      const classification = classify(normalized);
      return { status: "triaged", issue: { taskId: task.taskId, repository: task.repository, number: task.number,
        title: normalized.title, url: task.url, ...classification,
        ...summarize(normalized, classification) } };
    },
  });
}

export default createGithubIssueTriage;
