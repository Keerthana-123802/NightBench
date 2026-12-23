NightBench 

**Ship while India sleeps. Trust nothing.**

NightBench is an autonomous developer-maintenance system designed to coordinate specialized AI agents to handle software maintenance tasks with durable execution, deterministic inspection, and human approval.

It combines Sonar Tirion, Future AGI Omega, GitHub, and SonarQube Cloud to create a controlled development workflow.

Problem Statement

Software developers spend considerable time handling repetitive maintenance tasks such as issue triage, bug investigation, small code changes, testing, and code-quality checks.

NightBench aims to automate this workflow while maintaining safety, traceability, recoverability, and human control.

Five-Agent Architecture

NightBench is designed around five specialized agents:

1. Planner
- Identifies and evaluates candidate development tasks.
- Selects suitable tasks for execution.
- Helps coordinate the workflow.

2. Worker
- Handles assigned development tasks.
- Uses Sonar Tirion for coding-agent execution.
- Works within configured repository and execution boundaries.

3. Inspector
- Applies deterministic inspection rules to proposed changes.
- Checks test results, skipped tests, warning suppressions, protected configuration, and change-size limits.
- Prevents changes from progressing when required checks fail.

4. Gatekeeper
- Controls authorization and pull-request progression.
- Uses configured quality and approval requirements.
- Does not automatically merge pull requests.

5. Reporter
- Generates HTML and Markdown execution reports.
- Uses recorded execution events and verified external evidence.
- Separates confirmed results from unavailable or indeterminate evidence.

Technology Stack

- JavaScript
- Node.js
- Future AGI Omega Core
- Future AGI Omega SDK
- Future AGI Omega Memory
- Sonar Tirion
- SonarQube Cloud
- GitHub integration
- Docker
- HTML, CSS, and JavaScript dashboard

AI and Orchestration Tools Besides Tirion

NightBench uses Future AGI's Omega framework for durable task orchestration, execution checkpoints, and workflow coordination.

Omega Core provides durable-task execution, while Omega SDK and Omega Memory are included in the project dependencies.

Architecture and Execution

The intended workflow is:

1. Planner identifies a suitable task.
2. Worker performs the assigned development work.
3. Inspector evaluates the proposed changes.
4. Gatekeeper controls authorization and pull-request progression.
5. Reporter generates an execution report.

Omega's durable-task journal records task execution and supports checkpoint-based recovery.

The system is designed to distinguish completed steps from in-flight steps during recovery. External side effects still require appropriate idempotency and verification.

Requirements

- Node.js with ES module support
- npm
- Docker, where required by the production execution configuration
- A configured Sonar Tirion executable
- GitHub repository access
- SonarQube Cloud project and credentials

Install Dependencies

```bash
npm install
```

Run the Test Suite

```bash
npm test
```

Start Production Execution

Configure the required production environment variables and integrations before running the production entry point.

```bash
npm run start:production -- --run-id "nightbench-run-001" --candidates "[]"
```

The production configuration is defined in `src/core/production-bootstrap.js`.

Do not commit access tokens, passwords, private keys, or other secrets to the repository.

Durability and Recovery

NightBench uses Omega's file-backed durable-task journal.

Task journals are stored under the configured data directory:

```text
tasks/<taskId>.jsonl
```

The journal supports durable execution and recovery through Omega's task execution mechanism.

The system is designed to avoid blindly repeating completed steps after an interruption.

Safety and Human Oversight

NightBench emphasizes controlled execution:

- Deterministic inspection before progression.
- Configured execution boundaries.
- Protected quality configuration.
- Durable task checkpoints.
- No automatic pull-request merging.
- Verified evidence in execution reports.
- Human approval for final changes.

Reporting

The Reporter generates:

- `report.html`
- `report.md`

Reports summarize task outcomes, verified pull requests, available CI evidence, quality-gate evidence, retry history, crashes, and resumes.

Unavailable evidence is reported as indeterminate rather than assumed to have passed.

Project Structure

The intended project organization includes:
NightBench/
├── src/
│   ├── agents/
│   └── core/
├── tests/
├── docs/
├── runs/
├── index.html
├── package.json
├── package-lock.json
├── README.md
└── LICENSE
Project Goal

NightBench aims to make overnight software maintenance more autonomous, recoverable, observable, and safe.

The objective is not simply to generate code, but to coordinate development work through durable orchestration, deterministic quality controls, and human oversight.
**Built for the Night Shift Hackathon.**
