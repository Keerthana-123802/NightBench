import assert from "node:assert/strict";
import test from "node:test";
import { createGithubIssuesClient } from "../src/integrations/github-issues.js";

function response(payload, status = 200) { return { status, json: async () => payload }; }

test("uses authenticated read-only GitHub API requests and paginates", async () => {
  const requests = [];
  const client = createGithubIssuesClient({ token: "secret", fetchImpl: async (url, options) => {
    requests.push({ url: String(url), options });
    return response(requests.length === 1 ? [{ number: 1 }, { number: 2 }] : [{ number: 3 }]);
  } });
  const issues = await client.listIssues({ repository: "acme/app", perPage: 2, maxIssues: 3 });
  assert.equal(issues.length, 3);
  assert.equal(requests[0].options.method, "GET");
  assert.equal(requests[0].options.headers.Authorization, "Bearer secret");
  assert.match(requests[0].url, /state=open.*per_page=2.*page=1/);
  assert.equal(Object.keys(client).includes("token"), false);
});

test("limits retrieval, validates trusted inputs, and never leaks token in request errors", async () => {
  const client = createGithubIssuesClient({ token: "very-secret", fetchImpl: async () => response([{ number: 1 }, { number: 2 }]) });
  assert.equal((await client.listIssues({ repository: "acme/app", perPage: 2, maxIssues: 1 })).length, 1);
  await assert.rejects(client.listIssues({ repository: "acme/../app" }), /repository/);
  const failing = createGithubIssuesClient({ token: "very-secret", fetchImpl: async () => { throw new Error("very-secret"); } });
  await assert.rejects(failing.listIssues({ repository: "acme/app" }), (error) => !error.message.includes("very-secret"));
  assert.throws(() => createGithubIssuesClient({ token: "", fetchImpl: async () => {} }), /token is required/);
});

test("rejects API errors, invalid payloads and malformed JSON", async () => {
  const fail = createGithubIssuesClient({ token: "token", fetchImpl: async () => response({}, 403) });
  await assert.rejects(fail.listIssues({ repository: "acme/app" }), /HTTP 403/);
  const invalid = createGithubIssuesClient({ token: "token", fetchImpl: async () => response({ items: [] }) });
  await assert.rejects(invalid.listIssues({ repository: "acme/app" }), /invalid issue list/);
  const malformed = createGithubIssuesClient({ token: "token", fetchImpl: async () => ({ status: 200, json: async () => { throw Error(); } }) });
  await assert.rejects(malformed.listIssues({ repository: "acme/app" }), /invalid JSON/);
});
