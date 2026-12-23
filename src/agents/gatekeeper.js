const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validInspection(result) {
  return isRecord(result) &&
    result.status === "pass" &&
    result.pass === true &&
    Array.isArray(result.findings) &&
    result.findings.length === 0;
}

function checkStatus(checks, requiredChecks) {
  if (!Array.isArray(checks)) return "unknown";

  const byName = new Map();

  for (const check of checks) {
    if (isRecord(check) && typeof check.name === "string") {
      byName.set(check.name, check.status);
    }
  }

  return requiredChecks.every((name) => byName.get(name) === "passed")
    ? "passed"
    : requiredChecks.some((name) => byName.get(name) === "failed")
      ? "failed"
      : "unknown";
}

function qualityStatus(result) {
  if (!isRecord(result)) return "unknown";

  if (result.status === "PASSED" && result.verified === true) {
    return "passed";
  }

  if (result.status === "FAILED") {
    return "failed";
  }

  return "unknown";
}

/**
 * Orchestrate a proposal through trusted capability adapters only.
 *
 * Adapter contract:
 * github.getBranch/findPullRequest/createBranch/pushBranch/
 * createPullRequest/waitForRequiredChecks
 *
 * Optional:
 * github.retryChecks
 * sonarqube.retryQualityGate
 *
 * Wait methods must return structured, terminal evidence.
 * The gatekeeper does not call networks or poll directly.
 * A single retry total is allowed.
 */
export function createGatekeeper({
  github,
  sonarqube,
  inspector,
  requiredChecks = [],
} = {}) {
  if (
    !Array.isArray(requiredChecks) ||
    requiredChecks.some(
      (name) => typeof name !== "string" || !name.trim()
    ) ||
    new Set(requiredChecks).size !== requiredChecks.length
  ) {
    throw new TypeError(
      "requiredChecks must be an array of unique non-empty strings"
    );
  }

  return Object.freeze({
    async submit(proposal, evidence) {
      const base = {
        status: "rejected",
        decision: null,
        reason: null,
        branch: null,
        pullRequest: null,
        checks: null,
        qualityGate: null,
        retry: null,
      };

      if (
        !isRecord(proposal) ||
        typeof proposal.taskId !== "string" ||
        !proposal.taskId.trim() ||
        typeof proposal.workspacePath !== "string" ||
        !proposal.workspacePath.trim() ||
        typeof proposal.repository !== "string" ||
        !proposal.repository.trim() ||
        typeof proposal.branch !== "string" ||
        !BRANCH_PATTERN.test(proposal.branch) ||
        !proposal.branch.startsWith("nightbench/") ||
        proposal.branch
          .split("/")
          .some((part) => !part || part === "." || part === "..") ||
        ["main", "master"].includes(proposal.branch.toLowerCase()) ||
        typeof proposal.baseBranch !== "string" ||
        !proposal.baseBranch.trim() ||
        !isRecord(proposal.change) ||
        typeof inspector?.inspect !== "function"
      ) {
        return {
          ...base,
          reason: "invalid_proposal_or_inspector_unavailable",
        };
      }

      let inspection;

      try {
        inspection = await inspector.inspect(
          proposal.change,
          evidence
        );
      } catch {
        return {
          ...base,
          reason: "inspector_failed",
        };
      }

      if (!validInspection(inspection)) {
        return {
          ...base,
          reason: "inspector_approval_required",
        };
      }

      const githubMethods = [
        "getBranch",
        "findPullRequest",
        "createBranch",
        "pushBranch",
        "createPullRequest",
        "waitForRequiredChecks",
      ];

      const missing = githubMethods.filter(
        (name) => typeof github?.[name] !== "function"
      );

      if (typeof sonarqube?.waitForQualityGate !== "function") {
        missing.push("sonarqube.waitForQualityGate");
      }

      if (missing.length) {
        return {
          ...base,
          status: "blocked",
          reason: "capability_unavailable",
          missingCapabilities: missing,
        };
      }

      const repository = proposal.repository;
      const branch = proposal.branch;

      let pullRequest;
      let branchExists;

      try {
        // Both lookups happen before any mutating capability call.
        // This prevents duplicate work.
        const [branchResult, existingPullRequest] =
          await Promise.all([
            github.getBranch({
              repository,
              branch,
            }),

            github.findPullRequest({
              repository,
              head: branch,
              base: proposal.baseBranch,
            }),
          ]);

        branchExists =
          isRecord(branchResult) &&
          branchResult.exists === true;

        if (
          isRecord(existingPullRequest) &&
          existingPullRequest.exists === true
        ) {
          pullRequest = existingPullRequest.pullRequest;

          if (!isRecord(pullRequest)) {
            return {
              ...base,
              status: "blocked",
              reason: "invalid_existing_pull_request",
            };
          }
        } else {
          if (!branchExists) {
            await github.createBranch({
              repository,
              branch,
              base: proposal.baseBranch,
            });
          }

          const publishResult = await github.pushBranch({
            repository,
            branch,
            change: proposal.change,
            taskId: proposal.taskId,
            workspacePath: proposal.workspacePath,
            baseRef: proposal.baseBranch,
            inspection,
          });

          if (!isRecord(publishResult) ||
            publishResult.published !== true ||
            publishResult.branch !== branch ||
            typeof publishResult.commitSha !== "string" ||
            !COMMIT_SHA_PATTERN.test(publishResult.commitSha)) {
            throw new Error("workspace publishing was not verified");
          }

          pullRequest = await github.createPullRequest({
            repository,
            head: branch,
            base: proposal.baseBranch,
            title: proposal.title,
            body: proposal.body,
          });

          if (!isRecord(pullRequest)) {
            throw new Error("invalid pull request result");
          }
        }
      } catch {
        return {
          ...base,
          status: "failed",
          reason: "github_submission_failed",
          branch,
        };
      }

      const retry = {
        attempted: false,
        reason: null,
      };

      const collect = async () => {
        const [checks, gate] = await Promise.all([
          github.waitForRequiredChecks({
            repository,
            pullRequest,
            requiredChecks: [...requiredChecks],
          }),

          sonarqube.waitForQualityGate({
            repository,
            pullRequest,
          }),
        ]);

        return {
          checks,
          checkStatus: checkStatus(checks, requiredChecks),
          qualityGate: gate,
          qualityStatus: qualityStatus(gate),
        };
      };

      let verification;

      try {
        verification = await collect();
      } catch {
        return {
          ...base,
          status: "blocked",
          reason: "verification_indeterminate",
          branch,
          pullRequest,
          retry,
          checks: null,
          qualityGate: null,
        };
      }

      if (
        verification.checkStatus !== "passed" ||
        verification.qualityStatus !== "passed"
      ) {
        const retryReason =
          verification.checkStatus !== "passed"
            ? `required_checks_${verification.checkStatus}`
            : `sonarqube_${verification.qualityStatus}`;

        const retryCapability =
          verification.checkStatus !== "passed"
            ? github.retryChecks
            : sonarqube.retryQualityGate;

        if (typeof retryCapability === "function") {
          retry.reason = retryReason;

          try {
            if (verification.checkStatus !== "passed") {
              await github.retryChecks({
                repository,
                pullRequest,
                reason: retryReason,
              });
            } else {
              await sonarqube.retryQualityGate({
                repository,
                pullRequest,
                reason: retryReason,
              });
            }

            retry.attempted = true;
            verification = await collect();
          } catch {
            return {
              ...base,
              status: "blocked",
              reason: "verification_indeterminate_after_retry",
              branch,
              pullRequest,
              retry,
              checks: verification.checks,
              qualityGate: verification.qualityGate,
            };
          }
        } else {
          retry.reason =
            `${retryReason}; retry_capability_unavailable`;
        }
      }

      const checksPassed =
        verification.checkStatus === "passed";

      const gatePassed =
        verification.qualityStatus === "passed";

      if (!checksPassed || !gatePassed) {
        return {
          ...base,
          status: "blocked",
          reason: !checksPassed
            ? `required_checks_${verification.checkStatus}`
            : `sonarqube_${verification.qualityStatus}`,
          branch,
          pullRequest,
          retry,
          checks: verification.checks,
          qualityGate: verification.qualityGate,
        };
      }

      return {
        ...base,
        status: "approved_for_human_review",
        decision: "approved_for_human_review",
        reason:
          "all_required_checks_and_verified_quality_gate_passed",
        branch,
        pullRequest,
        retry,
        checks: verification.checks,
        qualityGate: verification.qualityGate,
      };
    },

    async authorizeTriage(proposal, evidence) {
      const base = {
        status: "rejected",
        decision: null,
        reason: null,
      };
      if (!isRecord(proposal) ||
        !isRecord(proposal.task) ||
        !isRecord(proposal.triage) ||
        proposal.triage.status !== "triaged" ||
        typeof proposal.task.taskId !== "string" ||
        proposal.task.jobType !== "github_issue_triage" ||
        typeof inspector?.inspectTriage !== "function") {
        return {
          ...base,
          reason: "triage_inspector_unavailable",
        };
      }

      let inspection;
      try {
        inspection = await inspector.inspectTriage(
          proposal.task,
          proposal.triage,
          evidence
        );
      } catch {
        return {
          ...base,
          reason: "triage_inspector_failed",
        };
      }

      if (!validInspection(inspection)) {
        return {
          ...base,
          reason: "triage_inspector_approval_required",
        };
      }

      return {
        status: "authorized_advisory",
        decision: "authorized_advisory",
        reason: "triage_inspector_and_gatekeeper_approved",
        taskId: proposal.task.taskId,
        inspection,
      };
    },
  });
}

export default createGatekeeper;