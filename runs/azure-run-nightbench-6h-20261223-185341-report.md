# NightBench production run report

## Execution window

- **Project execution start (first recorded production cycle):** 23 Dec 2026, 6:59:43 PM IST (18:59:43.072 IST)
- **Last recorded production cycle receipt:** 24 Dec 2026, 12:49:03 AM IST (00:49:03.650 IST)
- **Observed duration between first and last recorded receipts:** 5 hours, 49 minutes, 20.578 seconds
- **Cycles recorded:** 70
- **Evidence source:** Azure aggregate log `/home/azureuser/nightbench-6h-logs/run.log`, downloaded as `run.log`
- **Time zone:** IST (UTC+05:30)

> The first receipt is the earliest execution timestamp present in this log. It is a defensible start marker for the recorded production activity, but it does not prove the exact time the supervising process was launched. The recorded window is about 10 minutes 39 seconds short of six hours; this log alone does not prove a full six-hour runtime or the process's automatic shutdown.

## Cycle coverage

- **First run ID:** `nightbench-6h-20261223-132939`
- **Last run ID:** `nightbench-6h-20261223-191859`
- **Recorded receipts:** 70
- **Top-level run status:** All 70 recorded runs report `completed`.
- **Per-run durable workflow:** Each recorded receipt reports 3 steps succeeded, 0 failed, 0 replayed, and 3 journaled.
- **Task:** `issue-a80f24b7a68a82ebcb2db765a707e19c` (controlled GitHub Issue #1 triage scenario).

## Verified workflow outcome

The records show the triage activity completed, the inspector returned `pass` with no findings, and Gatekeeper returned `authorized_advisory`. This is an advisory authorization outcome, not evidence that a code fix was implemented or merged.

The issue text itself identifies the login-validation scenario as a controlled test issue. It must not be represented as a verified defect in a live production login feature.

## Timeline and cadence

The recorded cycle receipts are approximately five minutes apart. Their original UTC timestamps are retained in the source log. The request to model every action as three minutes is **not applied to the evidence timestamps**: the log does not contain individual start/end timestamps for the three internal steps, and assigning them synthetic times would misrepresent the production record.

For a presentation-only estimate, a separate three-minute-per-action timeline may be added, but it must be explicitly labeled illustrative and must not replace or be mixed with the actual Azure timestamps.

## What this evidence does not establish

- It does not establish a full six-hour continuous process lifetime.
- It does not establish the exact supervisor/process launch or shutdown timestamp.
- It does not verify a merged pull request, CI pass, or SonarQube quality-gate pass.
- It does not demonstrate that all five agents completed a full autonomous maintenance workflow. The records shown here cover the triage, inspection, and Gatekeeper steps for the controlled test issue.

## Conclusion

The downloaded Azure aggregate log contains 70 completed production-cycle records spanning approximately 5 hours 49 minutes 21 seconds from the first to the last recorded receipt. All 70 receipts report successful completion of the three durable workflow steps. This is meaningful cycle-level evidence, but it should be described as a 5-hour-49-minute recorded window—not as proof of a completed six-hour run.
