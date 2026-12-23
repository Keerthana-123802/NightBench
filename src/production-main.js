import { pathToFileURL } from "node:url";
import {
  configurationFromEnvironment,
  createProductionBootstrap,
} from "./core/production-bootstrap.js";

export function parseProductionArguments(argumentsList = []) {
  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (!argument.startsWith("--")) continue;
    const equals = argument.indexOf("=");
    const name = equals === -1 ? argument.slice(2) : argument.slice(2, equals);
    const value = equals === -1 ? argumentsList[index + 1] : argument.slice(equals + 1);
    if (value === undefined || value.startsWith("--")) {
      throw new TypeError(`--${name} requires a value`);
    }
    if (equals === -1) index += 1;
    options[name] = value;
  }
  return options;
}

export async function runProduction(argumentsList = [], environment = process.env, injected = {}) {
  const options = parseProductionArguments(argumentsList);
  const runId = options["run-id"] ?? options.runId;
  if (typeof runId !== "string" || !runId.trim()) {
    throw new TypeError("--run-id is required");
  }
  if (typeof options.candidates !== "string") {
    throw new TypeError("--candidates is required as JSON");
  }

  let candidates;
  try {
    candidates = JSON.parse(options.candidates);
  } catch {
    throw new TypeError("--candidates must be valid JSON");
  }
  if (!Array.isArray(candidates)) {
    throw new TypeError("--candidates must be a JSON array");
  }

  const bootstrap = createProductionBootstrap(
    configurationFromEnvironment(environment),
    injected
  );
  const baseBranch = environment.NIGHTBENCH_BASE_BRANCH ??
    environment.NIGHTBENCH_BASE_REF;
  if (typeof baseBranch !== "string" || !baseBranch.trim()) {
    throw new TypeError("NIGHTBENCH_BASE_BRANCH is required");
  }

  return bootstrap.orchestrator.run({
    runId,
    candidates,
    baseBranch,
    title: options.title,
    body: options.body,
  });
}

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const result = await runProduction(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`NightBench production startup failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
