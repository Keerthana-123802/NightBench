const SONARQUBE_STATUS = new Set(["PASSED", "FAILED", "PENDING", "UNKNOWN"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname === "/";
  } catch {
    return false;
  }
}

export function createSonarQubeClient({
  apiUrl,
  token,
  projectKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
} = {}) {
  if (!validUrl(apiUrl)) throw new TypeError("SonarQube API URL must be an HTTPS origin");
  if (typeof token !== "string" || !token.trim() ||
    /[\x00-\x1f\x7f]/.test(token)) {
    throw new TypeError("SonarQube token is required");
  }
  if (typeof projectKey !== "string" || !projectKey.trim() ||
    projectKey !== projectKey.trim() || projectKey.includes("\0") ||
    projectKey.length > 400) {
    throw new TypeError("SonarQube projectKey is required");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be positive");
  }

  const secret = token.trim();
  const origin = apiUrl.replace(/\/$/, "");

  async function request(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(new URL(path, `${origin}/`), {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${secret}`,
        },
        signal: controller.signal,
      });

      if (!response || response.status < 200 || response.status >= 300) {
        throw new Error("SonarQube API request failed");
      }

      const payload = await response.json();
      if (!isRecord(payload)) throw new Error("SonarQube API returned invalid JSON");
      return payload;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("SonarQube API returned invalid JSON");
      if (error.message === "SonarQube API request failed") throw error;
      throw new Error("SonarQube API request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    async waitForQualityGate({ repository, pullRequest } = {}) {
      if (typeof repository !== "string" || !repository.trim()) {
        throw new TypeError("repository is required");
      }
      if (!isRecord(pullRequest) || !Number.isSafeInteger(pullRequest.number) ||
        pullRequest.number < 1) {
        throw new TypeError("pull request number is required");
      }

      const url = new URL("/api/qualitygates/project_status", `${origin}/`);
      url.searchParams.set("projectKey", projectKey);
      url.searchParams.set("pullRequest", String(pullRequest.number));

      const payload = await request(`${url.pathname}${url.search}`);
      const projectStatus = payload.projectStatus;
      if (!isRecord(projectStatus)) {
        return { status: "UNKNOWN", verified: false };
      }

      const rawStatus =
        typeof projectStatus.status === "string"
          ? projectStatus.status.toUpperCase()
          : "UNKNOWN";
      const status = SONARQUBE_STATUS.has(rawStatus) ? rawStatus : "UNKNOWN";

      if (status === "UNKNOWN") {
        return { status, verified: false };
      }

      if (typeof projectStatus.projectKey === "string" &&
        projectStatus.projectKey !== projectKey) {
        return { status: "UNKNOWN", verified: false };
      }

      return {
        status,
        verified: status === "PASSED",
        projectKey,
        pullRequest: pullRequest.number,
      };
    },
  });
}

export default createSonarQubeClient;
