import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeTask } from "../src/core/runner.js";

async function withDataDirectory(run) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-runner-"));
  try {
    await run(dataDirectory);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
}

test("executes steps in definition order", async () => {
  await withDataDirectory(async (dataDirectory) => {
    const order = [];
    const receipt = await executeTask({
      taskId: "ordered-task",
      epochId: "epoch-1",
      dataDirectory,
      steps: [
        { stepId: "first", stepKind: "activity", input: { value: 1 }, handler: () => { order.push("first"); return { result: 1 }; } },
        { stepId: "second", stepKind: "compute", handler: ({ priorResults }) => { order.push("second"); return { result: priorResults.first + 1 }; } },
      ],
    });

    assert.deepEqual(order, ["first", "second"]);
    assert.equal(receipt.status, "succeeded");
    assert.deepEqual(receipt.steps.map(({ stepId }) => stepId), ["first", "second"]);
  });
});

test("a failed step stops subsequent work", async () => {
  await withDataDirectory(async (dataDirectory) => {
    const order = [];
    const receipt = await executeTask({
      taskId: "failing-task",
      epochId: "epoch-1",
      dataDirectory,
      steps: [
        { stepId: "failure", stepKind: "activity", handler: () => { order.push("failure"); throw new Error("deliberate failure"); } },
        { stepId: "later", stepKind: "activity", handler: () => { order.push("later"); return { result: null }; } },
      ],
    });

    assert.deepEqual(order, ["failure"]);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.steps.length, 1);
    assert.equal(receipt.steps[0].status, "failed");
  });
});

test("re-running a successful activity replays its result without invoking its handler again", async () => {
  await withDataDirectory(async (dataDirectory) => {
    let invocations = 0;
    const steps = [{
      stepId: "charge",
      stepKind: "activity",
      input: { orderId: "order-1" },
      handler: () => { invocations += 1; return { result: { charged: true } }; },
    }];
    const first = await executeTask({ taskId: "replay-task", epochId: "epoch-1", steps, dataDirectory });
    const replay = await executeTask({ taskId: "replay-task", epochId: "epoch-1", steps, dataDirectory });

    assert.equal(invocations, 1);
    assert.equal(first.status, "succeeded");
    assert.equal(replay.status, "succeeded");
    assert.equal(replay.steps[0].replayed, true);
    assert.deepEqual(replay.steps[0].result, { charged: true });
  });
});
