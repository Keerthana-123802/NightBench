const DEFAULT_MAX_FILES = 100;
const DEFAULT_MAX_DIFF_LINES = 10_000;
const DEFAULT_MAX_DIFF_BYTES = 1_000_000;
const TEST_PATH_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const PROTECTED_CONFIG_PATTERN = /(^|\/)(?:sonar(?:\.properties|cloud\.properties)?|\.github\/workflows\/[^/]+|\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile|\.circleci\/config\.yml|\.buildkite\/pipeline\.yml)$/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(value, label) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/")) {
    throw new TypeError(`${label} must be a relative POSIX path`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new TypeError(`${label} must not contain empty, '.' or '..' path segments`);
  }
  return segments.join("/");
}

function validatePathList(value, label, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new TypeError(`${label} must be ${allowEmpty ? "an array" : "a non-empty array"}`);
  }
  const paths = value.map((item, index) => normalizePath(item, `${label}[${index}]`));
  if (new Set(paths).size !== paths.length) throw new TypeError(`${label} must not contain duplicates`);
  return paths;
}

function withinAllowedPaths(path, roots) {
  return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

function validatePolicy(policy) {
  if (!isRecord(policy)) throw new TypeError("policy must be an object");
  const allowedPaths = validatePathList(policy.allowedPaths, "allowedPaths");
  const protectedPaths = validatePathList(policy.protectedPaths ?? [], "protectedPaths", { allowEmpty: true });
  const requiredTests = policy.requiredTests ?? [];
  if (!Array.isArray(requiredTests) || requiredTests.some((name) => typeof name !== "string" || !name.trim()) ||
    new Set(requiredTests).size !== requiredTests.length) {
    throw new TypeError("requiredTests must be an array of unique non-empty strings");
  }
  for (const [name, value, fallback] of [
    ["maxChangedFiles", policy.maxChangedFiles, DEFAULT_MAX_FILES],
    ["maxDiffLines", policy.maxDiffLines, DEFAULT_MAX_DIFF_LINES],
    ["maxDiffBytes", policy.maxDiffBytes, DEFAULT_MAX_DIFF_BYTES],
  ]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new TypeError(`${name} must be a positive safe integer`);
    }
    if (value === undefined) policy = { ...policy, [name]: fallback };
  }
  return { allowedPaths, protectedPaths, requiredTests: [...requiredTests],
    maxChangedFiles: policy.maxChangedFiles ?? DEFAULT_MAX_FILES,
    maxDiffLines: policy.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES,
    maxDiffBytes: policy.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES };
}

function addFinding(findings, file, reason) {
  findings.push({ severity: "error", file: file ?? null, reason });
}

function diffTextOf(file) {
  return [file.patch, file.diff, file.content].filter((value) => typeof value === "string").join("\n");
}

function evidencePasses(evidence, requiredTests) {
  if (!isRecord(evidence) || !Array.isArray(evidence.tests)) return false;
  const passed = new Set(evidence.tests.filter((test) => isRecord(test) && test.status === "passed" && test.exitCode === 0)
    .map((test) => test.name));
  return requiredTests.every((name) => passed.has(name));
}

/**
 * Inspect structured patch data using trusted policy only. Candidate text is never
 * interpreted as instructions and no candidate code, command, or worker approval is run.
 */
export function createInspector(policy) {
  const trusted = validatePolicy(policy);
  return Object.freeze({
    inspectTriage(task, triage) {
      const findings = [];
      if (!isRecord(task) ||
        typeof task.taskId !== "string" ||
        task.jobType !== "github_issue_triage" ||
        typeof task.repository !== "string") {
        addFinding(findings, null, "invalid_triage_task");
      }
      if (!isRecord(triage) ||
        triage.status !== "triaged" ||
        !isRecord(triage.issue)) {
        addFinding(findings, null, "invalid_triage_output");
      } else {
        const issue = triage.issue;
        if (issue.taskId !== task.taskId ||
          issue.repository !== task.repository ||
          !Number.isSafeInteger(issue.number) ||
          issue.number < 1 ||
          typeof issue.summary !== "string" ||
          typeof issue.recommendation !== "string") {
          addFinding(findings, null, "triage_identity_or_evidence_mismatch");
        }
      }
      return {
        status: findings.length ? "reject" : "pass",
        pass: findings.length === 0,
        findings,
      };
    },

    inspect(proposal, evidence) {
      const findings = [];
      if (!isRecord(proposal) || !Array.isArray(proposal.files)) {
        addFinding(findings, null, "invalid_structured_diff");
        return { status: "reject", pass: false, findings };
      }
      const files = proposal.files;
      if (files.length > trusted.maxChangedFiles) addFinding(findings, null, "changed_file_limit_exceeded");
      let totalBytes = 0;
      let totalLines = 0;
      const seen = new Set();
      for (const file of files) {
        if (!isRecord(file)) {
          addFinding(findings, null, "invalid_diff_file");
          continue;
        }
        let path;
        try {
          path = normalizePath(file.path, "diff file path");
        } catch {
          addFinding(findings, typeof file.path === "string" ? file.path : null, "invalid_diff_path");
          continue;
        }
        if (seen.has(path)) addFinding(findings, path, "duplicate_diff_file");
        seen.add(path);
        if (!withinAllowedPaths(path, trusted.allowedPaths)) addFinding(findings, path, "path_outside_allowlist");
        if (trusted.protectedPaths.some((protectedPath) => path === protectedPath || path.startsWith(`${protectedPath}/`)) ||
          PROTECTED_CONFIG_PATTERN.test(path)) addFinding(findings, path, "protected_configuration_modified");
        if (file.status !== undefined && !["added", "modified", "deleted", "renamed"].includes(file.status)) {
          addFinding(findings, path, "invalid_file_status");
        }
        if (file.status === "deleted" && TEST_PATH_PATTERN.test(path)) addFinding(findings, path, "test_file_deleted");
        const text = diffTextOf(file);
        totalBytes += Buffer.byteLength(text, "utf8");
        totalLines += text ? text.split(/\r?\n/).length : 0;
        const removed = text.split(/\r?\n/).filter((line) => /^\s*-(?![-])/.test(line)).join("\n");
        if (TEST_PATH_PATTERN.test(path) && /\b(?:test|it|describe)\s*\.\s*(?:skip|only)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/i.test(text)) {
          addFinding(findings, path, "test_skipped_or_filtered");
        }
        if (/\b(?:eslint-disable(?:-next-line|-line)?|tslint:disable|@SuppressWarnings|NOSONAR|sonar\.ignore(?:\.all)?|\bnoqa\b|\btype:\s*ignore\b)/i.test(text)) {
          addFinding(findings, path, "warnings_suppressed");
        }
        if (/sonar\.(?:qualitygate\.wait|qualitygate\.timeout|coverage\.exclusions|exclusions)\s*[:=]\s*(?:false|true|\*|[^\s#]*\*|\d+)|\b(?:continue-on-error|allow_failure)\s*:\s*true|\bfail_on_quality_gate\s*[:=]\s*false|\bsonar\.qualitygate\.wait\s*[:=]\s*false/i.test(text)) {
          addFinding(findings, path, "quality_gate_weakened");
        }
        if (TEST_PATH_PATTERN.test(path) && removed && /\b(?:test|it|describe)\s*\(/i.test(removed)) {
          addFinding(findings, path, "test_coverage_removed");
        }
      }
      if (totalBytes > trusted.maxDiffBytes) addFinding(findings, null, "diff_byte_limit_exceeded");
      if (totalLines > trusted.maxDiffLines) addFinding(findings, null, "diff_line_limit_exceeded");
      if (!evidencePasses(evidence, trusted.requiredTests)) addFinding(findings, null, "required_test_evidence_missing_or_failed");
      return { status: findings.length ? "reject" : "pass", pass: findings.length === 0, findings };
    },
  });
}

export default createInspector;
