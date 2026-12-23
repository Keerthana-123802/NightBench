const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertStringList(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new TypeError(`${name} must be an array of non-empty strings`);
  }
  if (new Set(value).size !== value.length) throw new TypeError(`${name} must not contain duplicates`);
}

function normalizeTaskPath(value, name) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/")) {
    throw new TypeError(`${name} must be a relative POSIX path`);
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new TypeError(`${name} must not contain empty, '.' or '..' path segments`);
  }
  return segments.join("/");
}

function isAllowedPath(candidatePath, allowedPaths) {
  return allowedPaths.some((allowed) => candidatePath === allowed || candidatePath.startsWith(`${allowed}/`));
}

function taskIdOf(candidate) {
  return candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate.taskId : undefined;
}

/**
 * Create a deterministic, side-effect-free planner. Candidate content is data only;
 * policy decisions use exclusively the trusted configuration and task metadata.
 */
export function createPlanner(configuration) {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) {
    throw new TypeError("configuration must be an object");
  }
  const { allowedRepositories, enabledJobTypes, maxTasksPerRun, allowedTaskPaths } = configuration;
  assertStringList(allowedRepositories, "allowedRepositories");
  assertStringList(enabledJobTypes, "enabledJobTypes");
  assertStringList(allowedTaskPaths, "allowedTaskPaths");
  if (!Number.isSafeInteger(maxTasksPerRun) || maxTasksPerRun < 1) {
    throw new TypeError("maxTasksPerRun must be a positive safe integer");
  }

  const repositories = new Set(allowedRepositories);
  const jobTypes = new Set(enabledJobTypes);
  const paths = allowedTaskPaths.map((taskPath, index) => normalizeTaskPath(taskPath, `allowedTaskPaths[${index}]`));

  return Object.freeze({
    plan(candidates) {
      if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");

      const ids = new Map();
      for (const candidate of candidates) {
        const id = taskIdOf(candidate);
        if (typeof id === "string" && TASK_ID_PATTERN.test(id)) ids.set(id, (ids.get(id) ?? 0) + 1);
      }

      const selected = [];
      const rejected = [];
      const ordered = candidates.map((candidate, index) => ({ candidate, index }))
        .sort((left, right) => {
          const leftId = taskIdOf(left.candidate);
          const rightId = taskIdOf(right.candidate);
          const leftKey = String(leftId ?? "");
          const rightKey = String(rightId ?? "");
          return (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0) || left.index - right.index;
        });

      for (const { candidate } of ordered) {
        const id = taskIdOf(candidate);
        let reason;
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
          reason = "invalid_candidate";
        } else if (typeof id !== "string" || !TASK_ID_PATTERN.test(id)) {
          reason = "invalid_task_id";
        } else if (ids.get(id) > 1) {
          reason = "duplicate_task_id";
        } else if (typeof candidate.jobType !== "string" || !jobTypes.has(candidate.jobType)) {
          reason = "unsupported_job_type";
        } else if (typeof candidate.repository !== "string" || !repositories.has(candidate.repository)) {
          reason = "disallowed_repository";
        } else if (!Array.isArray(candidate.paths) || candidate.paths.length === 0 ||
          candidate.paths.some((taskPath, index) => {
            try {
              return !isAllowedPath(normalizeTaskPath(taskPath, `paths[${index}]`), paths);
            } catch {
              return true;
            }
          })) {
          reason = "disallowed_path";
        } else if (selected.length >= maxTasksPerRun) {
          reason = "task_limit_exceeded";
        }

        if (reason) {
          rejected.push({ taskId: typeof id === "string" ? id : null, reason });
        } else {
          selected.push({
            taskId: id,
            jobType: candidate.jobType,
            repository: candidate.repository,
            paths: candidate.paths.map((taskPath) => normalizeTaskPath(taskPath, "path")),
            reason: "matches_trusted_configuration",
          });
        }
      }
      return { selected, rejected };
    },
  });
}

export default createPlanner;
