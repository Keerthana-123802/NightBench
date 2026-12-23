import { createGithubIssueTriage } from "../jobs/github-issue-triage.js";
import { createGithubIssuesClient } from "./github-issues.js";

/** Compose Job 2 with the real, read-only GitHub Issues REST integration. */
export function createGithubIssueTriageRuntime(configuration = {}, injected = {}) {
  const github = injected.github ?? createGithubIssuesClient({ token: configuration.token,
    fetchImpl: injected.fetchImpl, timeoutMs: configuration.timeoutMs });
  return createGithubIssueTriage({ repositories: configuration.repositories, github,
    maxIssuesPerRepository: configuration.maxIssuesPerRepository });
}

export default createGithubIssueTriageRuntime;
