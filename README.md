# NightBench
Autonomous AI agent team for overnight software maintenance, powered by Tirion, Omega and SonarQube.

The production host supplies the GitHub pull-request client as `capabilities.github` and configures it with a real workspace publisher. `createGithubPullRequestsClient` can construct that publisher from `publisherConfiguration`, which must include `repositoryPath`, `workspaceRoot`, `allowedPaths`, `baseRef`, and the GitHub `repository` (`owner/name`). Set the worker runtime's `baseRef` and the run's `baseBranch` to the same configured reference. The client uses its GitHub token for both REST requests and ephemeral Git HTTPS authorization; the token is not written to Git config files or workspace metadata. Publishing proceeds only with Gatekeeper's Inspector approval and verifies the remote commit after a normal, non-force push.

## Production bootstrap

The production entry point is `src/production-main.js`. It requires explicit environment configuration and is invoked with `npm run start:production -- --run-id <id> --candidates '<json-array>'`.

Required environment:

- `NIGHTBENCH_REPOSITORY_PATH`, `NIGHTBENCH_WORKSPACE_ROOT`, `NIGHTBENCH_DATA_DIRECTORY`
- `NIGHTBENCH_REPOSITORY`, `NIGHTBENCH_BASE_REF`, `NIGHTBENCH_BASE_BRANCH`
- `NIGHTBENCH_ALLOWED_PATHS`, `NIGHTBENCH_TEST_PATHS`, `NIGHTBENCH_TEST_COMMANDS`
- `NIGHTBENCH_REQUIRED_CHECKS`, `NIGHTBENCH_DOCKER_IMAGE`, `NIGHTBENCH_TIRION_EXECUTABLE`
- `GITHUB_TOKEN`
- `SONARQUBE_URL`, `SONARQUBE_TOKEN`, `SONARQUBE_PROJECT_KEY`

`NIGHTBENCH_TEST_COMMANDS` must be a JSON array of objects with `executable` and `args`. Known shell fixture executables are rejected by production bootstrap. A configured Tirion executable is marked UNVERIFIED until source, checksum/signature, Linux execution, and Omega Docker evidence are established externally.
