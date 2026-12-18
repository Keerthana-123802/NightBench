import path from "node:path";
import { runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { openDurableTaskJournal } from "./journal.js";

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STEP_KINDS = new Set(["activity", "compute", "memory_write"]);
const STEP_FIELDS = new Set([
  "protocol",
  "stepId",
  "stepKind",
  "input",
  "idempotencyKey",
  "handler",
  "memoryWrite",
  "metadata",
]);

function assertIdentifier(value, name, pattern = TASK_ID_PATTERN) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`${name} must be 1-128 characters: start with a letter or digit and contain only letters, digits, '.', '_' or '-'.`);
  }
}

function isJsonValue(value, seen = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen))
    : Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value).every((item) => isJsonValue(item, seen));
  seen.delete(value);
  return valid;
}

function assertStepDefinitions(steps) {
  if (!Array.isArray(steps)) throw new TypeError("steps must be an array");

  const stepIds = new Set();
  for (const [index, step] of steps.entries()) {
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      throw new TypeError(`steps[${index}] must be a step definition object`);
    }
    for (const field of Object.keys(step)) {
      if (!STEP_FIELDS.has(field)) throw new TypeError(`steps[${index}] has unsupported field '${field}'`);
    }
    assertIdentifier(step.stepId, `steps[${index}].stepId`, STEP_ID_PATTERN);
    if (stepIds.has(step.stepId)) throw new TypeError(`stepId '${step.stepId}' must be unique within the epoch`);
    stepIds.add(step.stepId);

    if (!STEP_KINDS.has(step.stepKind)) {
      throw new TypeError(`steps[${index}].stepKind must be activity, compute, or memory_write`);
    }
    if (step.stepKind === "memory_write") {
      if (step.memoryWrite === null || typeof step.memoryWrite !== "object" || Array.isArray(step.memoryWrite)) {
        throw new TypeError(`steps[${index}].memoryWrite must be an object for a memory_write step`);
      }
    } else if (typeof step.handler !== "function") {
      throw new TypeError(`steps[${index}].handler must be a function for ${step.stepKind} steps`);
    }
    if (step.handler !== undefined && typeof step.handler !== "function") {
      throw new TypeError(`steps[${index}].handler must be a function`);
    }
    if (step.idempotencyKey !== undefined && (typeof step.idempotencyKey !== "string" || !step.idempotencyKey.trim())) {
      throw new TypeError(`steps[${index}].idempotencyKey must be a non-empty string`);
    }
    if (step.input !== undefined && !isJsonValue(step.input)) {
      throw new TypeError(`steps[${index}].input must be JSON data`);
    }
    if (step.metadata !== undefined &&
      (step.metadata === null || typeof step.metadata !== "object" || Array.isArray(step.metadata) || !isJsonValue(step.metadata))) {
      throw new TypeError(`steps[${index}].metadata must be a JSON object`);
    }
  }
}

/**
 * Execute an Omega durable-task epoch using a task-scoped file journal.
 * Activity replay and failure behavior are owned by Omega; this runner never retries.
 * A failed handler may already have performed an external side effect; the journal
 * does not make that effect exactly-once, so handlers should use their idempotency key.
 */
export async function executeTask({ taskId, epochId, steps, dataDirectory } = {}) {
  assertIdentifier(taskId, "taskId");
  assertIdentifier(epochId, "epochId");
  assertStepDefinitions(steps);

  const journal = openDurableTaskJournal(path.join("tasks", `${taskId}.jsonl`),
    dataDirectory === undefined ? undefined : { dataDirectory });

  // Pass Omega's step definitions and journal straight through: task input is data,
  // not an execution-options object, and cannot replace the journal or runner policy.
  return runOmegaDurableTaskEpoch({ taskId, epochId, steps, journal });
}

export default executeTask;
