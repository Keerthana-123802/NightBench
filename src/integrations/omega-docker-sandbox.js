import { DockerSandbox } from "@future-agi/omega-core";

/** Build the concrete Omega Docker policy used for one dedicated task worktree. */
export function createDockerSandboxPolicy({ image, root, timeoutMs, memory = "512m", cpus = 1 }) {
  if (typeof image !== "string" || !image.trim()) throw new TypeError("dockerImage must be configured");
  if (typeof root !== "string" || !root.trim()) throw new TypeError("sandbox root must be configured");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive safe integer");
  if (typeof memory !== "string" || !/^\d+(?:[kmg])?$/i.test(memory)) throw new TypeError("sandboxMemory must be a Docker memory limit");
  if (typeof cpus !== "number" || !Number.isFinite(cpus) || cpus <= 0) throw new TypeError("sandboxCpus must be positive");
  return Object.freeze({
    mode: "docker",
    image: image.trim(),
    root,
    containerWorkspaceRoot: "/workspace",
    network: "none",
    inheritEnv: false,
    env: Object.freeze({}),
    secretEnv: Object.freeze([]),
    timeoutMs,
    memory,
    cpus,
  });
}

/** Construct Omega's real DockerSandbox; never substitute another sandbox mode. */
export function createDockerSandbox(options) {
  const policy = createDockerSandboxPolicy(options);
  const sandbox = new DockerSandbox(policy);
  if (!sandbox || sandbox.mode !== "docker") throw new Error("Omega did not provide Docker sandbox mode");
  return sandbox;
}

export async function runInDockerSandbox({ sandbox, command, args, cwd, timeoutMs }) {
  if (!sandbox || sandbox.mode !== "docker" || typeof sandbox.run !== "function") {
    throw new Error("Docker sandbox restrictions are unavailable");
  }
  if (typeof cwd !== "string" || !cwd.trim()) throw new TypeError("sandbox command cwd must be configured");
  const result = await sandbox.run({ command, args: [...args], cwd: ".", timeoutMs });
  return { exitCode: result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export default createDockerSandbox;
