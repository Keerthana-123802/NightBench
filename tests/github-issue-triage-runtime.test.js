import assert from "node:assert/strict";
import test from "node:test";
import { createGithubIssueTriageRuntime } from "../src/integrations/github-issue-triage-runtime.js";

test("composes secure GitHub transport with the configured Job 2 classifier", async () => {
  const runtime = createGithubIssueTriageRuntime({ token: "injected-secret", repositories: ["acme/app"] }, {
    fetchImpl: async (url, options) => {
      assert.equal(options.headers.Authorization, "Bearer injected-secret");
      return { status: 200, json: async () => [{ number: 5, title: "Docs", body: "", labels: ["documentation"],
        html_url: "https://github.com/acme/app/issues/5", state: "open" }] };
    },
  });
  const found = await runtime.findWork();
  assert.equal(found.tasks[0].type, "documentation");
  assert.equal(runtime.triage(found.tasks[0]).status, "triaged");
});
