import assert from "node:assert/strict";
import test from "node:test";
import { createSonarQubeClient } from "../src/integrations/sonarqube.js";

function mockSonar(status, projectKey = "nightbench-app") {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      status: 200,
      async json() {
        return {
          projectStatus: status === "UNKNOWN"
            ? {}
            : { status, projectKey },
        };
      },
    };
  };
  return { fetchImpl, calls };
}

test("retrieves a verified PASSED quality gate for the exact pull request", async () => {
  const mock = mockSonar("PASSED");
  const sonar = createSonarQubeClient({
    apiUrl: "https://sonar.example.com",
    token: "sonar-secret",
    projectKey: "nightbench-app",
    fetchImpl: mock.fetchImpl,
  });
  const result = await sonar.waitForQualityGate({
    repository: "acme/app",
    pullRequest: { number: 42 },
  });
  assert.deepEqual(result, {
    status: "PASSED",
    verified: true,
    projectKey: "nightbench-app",
    pullRequest: 42,
  });
  assert.match(mock.calls[0].url, /projectKey=nightbench-app/);
  assert.match(mock.calls[0].url, /pullRequest=42/);
});

test("distinguishes FAILED, PENDING and missing/stale quality-gate results", async (t) => {
  for (const status of ["FAILED", "PENDING", "UNKNOWN"]) {
    await t.test(status, async () => {
      const mock = mockSonar(status);
      const sonar = createSonarQubeClient({
        apiUrl: "https://sonar.example.com",
        token: "sonar-secret",
        projectKey: "nightbench-app",
        fetchImpl: mock.fetchImpl,
      });
      const result = await sonar.waitForQualityGate({
        repository: "acme/app",
        pullRequest: { number: 42 },
      });
      assert.equal(result.status, status);
      assert.equal(result.verified, status === "PASSED");
    });
  }
});

test("rejects wrong project identity and incomplete PR evidence", async () => {
  const wrongProject = mockSonar("PASSED", "other-project");
  const sonar = createSonarQubeClient({
    apiUrl: "https://sonar.example.com",
    token: "sonar-secret",
    projectKey: "nightbench-app",
    fetchImpl: wrongProject.fetchImpl,
  });
  const result = await sonar.waitForQualityGate({
    repository: "acme/app",
    pullRequest: { number: 42 },
  });
  assert.deepEqual(result, { status: "UNKNOWN", verified: false });

  await assert.rejects(
    sonar.waitForQualityGate({
      repository: "acme/app",
      pullRequest: {},
    }),
    /pull request number/
  );
});

test("fails closed on SonarQube HTTP and invalid JSON", async (t) => {
  await t.test("HTTP", async () => {
    const sonar = createSonarQubeClient({
      apiUrl: "https://sonar.example.com",
      token: "sonar-secret",
      projectKey: "nightbench-app",
      fetchImpl: async () => ({ status: 500, async json() { return {}; } }),
    });
    await assert.rejects(
      sonar.waitForQualityGate({ repository: "acme/app", pullRequest: { number: 42 } }),
      /SonarQube API request failed/
    );
  });

  await t.test("JSON", async () => {
    const sonar = createSonarQubeClient({
      apiUrl: "https://sonar.example.com",
      token: "sonar-secret",
      projectKey: "nightbench-app",
      fetchImpl: async () => ({
        status: 200,
        async json() { throw new SyntaxError("invalid"); },
      }),
    });
    await assert.rejects(
      sonar.waitForQualityGate({ repository: "acme/app", pullRequest: { number: 42 } }),
      /SonarQube API/
    );
  });
});
