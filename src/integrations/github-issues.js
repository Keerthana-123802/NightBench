const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const API_ROOT = "https://api.github.com";

function validRepository(value) {
  return typeof value === "string" && REPOSITORY_PATTERN.test(value) && value.split("/").every((part) => part !== "." && part !== "..");
}

/** Create a read-only GitHub Issues REST adapter. Token is captured privately, never returned. */
export function createGithubIssuesClient({ token = process.env.GITHUB_TOKEN, fetchImpl = globalThis.fetch,
  apiRoot = API_ROOT, timeoutMs = 15000 } = {}) {
  if (typeof token !== "string" || !token.trim()) throw new TypeError("GitHub token is required (set GITHUB_TOKEN)");
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  if (apiRoot !== API_ROOT) throw new TypeError("GitHub API root must be the trusted api.github.com origin");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive safe integer");
  const secret = token.trim();
  return Object.freeze({
    async listIssues({ repository, state = "open", perPage = 100, maxIssues = 100 } = {}) {
      if (!validRepository(repository)) throw new TypeError("repository must be owner/name");
      if (state !== "open" && state !== "closed" && state !== "all") throw new TypeError("invalid issue state");
      if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100 || !Number.isSafeInteger(maxIssues) || maxIssues < 1) {
        throw new TypeError("issue page limits are invalid");
      }
      const issues = [];
      for (let page = 1; issues.length < maxIssues; page += 1) {
        const size = Math.min(perPage, maxIssues - issues.length);
        const url = new URL(`/repos/${repository}/issues`, API_ROOT);
        url.searchParams.set("state", state);
        url.searchParams.set("per_page", String(size));
        url.searchParams.set("page", String(page));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response;
        try {
          response = await fetchImpl(url, { method: "GET", headers: { Accept: "application/vnd.github+json",
            Authorization: `Bearer ${secret}`, "X-GitHub-Api-Version": "2022-11-28" }, signal: controller.signal });
        } catch {
          throw new Error("GitHub issue request failed");
        } finally {
          clearTimeout(timer);
        }
        if (!response || response.status < 200 || response.status >= 300) {
          throw new Error(`GitHub issue request failed with HTTP ${Number.isInteger(response?.status) ? response.status : "unknown"}`);
        }
        let payload;
        try { payload = await response.json(); } catch { throw new Error("GitHub returned invalid JSON"); }
        if (!Array.isArray(payload)) throw new Error("GitHub returned an invalid issue list");
        issues.push(...payload);
        if (payload.length < size) break;
      }
      return issues.slice(0, maxIssues);
    },
  });
}

export default createGithubIssuesClient;
