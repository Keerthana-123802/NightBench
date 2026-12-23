import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { openDurableTaskJournal } from "../src/core/journal.js";

const execFileAsync = promisify(execFile);

async function withJournal(run) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-journal-"));
  try {
    await run("journal.jsonl", dataDirectory);
  } finally {
    await rm(dataDirectory, { recursive: true, force: true });
  }
}

const startedRecord = {
  taskId: "task-1",
  epochId: "epoch-1",
  stepId: "step-1",
  idempotencyKey: "task-1:step-1",
  stepKind: "activity",
  status: "started",
  input: { value: 1 },
};

test("journal records persist after reopening the file store", async () => {
  await withJournal(async (filePath, dataDirectory) => {
    const first = openDurableTaskJournal(filePath, { dataDirectory });
    const saved = await first.save(startedRecord);

    const reopened = openDurableTaskJournal(filePath, { dataDirectory });
    assert.deepEqual(await reopened.get(startedRecord.idempotencyKey), saved);
    assert.deepEqual(await reopened.list(), [saved]);
  });
});

test("identical idempotent saves return the existing record; identity conflicts reject", async () => {
  await withJournal(async (filePath, dataDirectory) => {
    const journal = openDurableTaskJournal(filePath, { dataDirectory });
    const saved = await journal.save(startedRecord);

    assert.deepEqual(await journal.save(startedRecord), saved);
    await assert.rejects(
      journal.save({ ...startedRecord, input: { value: 2 } }),
      /identity conflict/,
    );
    assert.deepEqual(await journal.get(startedRecord.idempotencyKey), saved);
  });
});

test("Omega rejects transitions outside its legal state machine", async () => {
  await withJournal(async (filePath, dataDirectory) => {
    const journal = openDurableTaskJournal(filePath, { dataDirectory });
    await journal.save(startedRecord);

    await assert.rejects(
      journal.save({ ...startedRecord, status: "compensated" }),
      /transition conflict.*cannot replace started with compensated/,
    );

    const succeeded = await journal.save({
      ...startedRecord,
      status: "succeeded",
      result: { value: "done" },
    });
    assert.equal(succeeded.status, "succeeded");
  });
});

test("journal rejects traversal and absolute paths outside its data directory", async () => {
  await withJournal(async (_filePath, dataDirectory) => {
    assert.throws(
      () => openDurableTaskJournal("../outside.jsonl", { dataDirectory }),
      /stay inside the NightBench data directory/,
    );
    assert.throws(
      () => openDurableTaskJournal(path.join(dataDirectory, "outside.jsonl"), { dataDirectory }),
      /must be relative/,
    );
  });
});

test("journal rejects symlinked path components that escape the data directory", async (context) => {
  await withJournal(async (_filePath, dataDirectory) => {
    const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), "nightbench-outside-"));
    try {
      try {
        await symlink(outsideDirectory, path.join(dataDirectory, "redirect"), "junction");
      } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) {
          context.skip(`symlink fixture unavailable: ${error.code}`);
          return;
        }
        throw error;
      }

      assert.throws(
        () => openDurableTaskJournal(path.join("redirect", "journal.jsonl"), { dataDirectory }),
        /symlink or reparse point/,
      );
      const linkedDataDirectory = path.join(path.dirname(dataDirectory), `${path.basename(dataDirectory)}-link`);
      try {
        await symlink(outsideDirectory, linkedDataDirectory, "junction");
      } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) {
          context.skip(`data-directory symlink fixture unavailable: ${error.code}`);
          return;
        }
        throw error;
      }
      try {
        assert.throws(
          () => openDurableTaskJournal("journal.jsonl", { dataDirectory: linkedDataDirectory }),
          /data directory cannot be a symlink or reparse point/,
        );
      } finally {
        await rm(linkedDataDirectory, { force: true });
      }
    } finally {
      await rm(outsideDirectory, { recursive: true, force: true });
    }
  });
});

test("journal records persist across separate Node processes", async () => {
  await withJournal(async (filePath, dataDirectory) => {
    const moduleUrl = new URL("../src/core/journal.js", import.meta.url).href;
    const writeScript = `
      import { openDurableTaskJournal } from ${JSON.stringify(moduleUrl)};
      const journal = openDurableTaskJournal(process.argv[1], { dataDirectory: process.argv[2] });
      const saved = await journal.save(JSON.parse(process.argv[3]));
      process.stdout.write(JSON.stringify(saved));
    `;
    const readScript = `
      import assert from "node:assert/strict";
      import { openDurableTaskJournal } from ${JSON.stringify(moduleUrl)};
      const journal = openDurableTaskJournal(process.argv[1], { dataDirectory: process.argv[2] });
      const record = await journal.get(process.argv[3]);
      assert.deepEqual(record, JSON.parse(process.argv[4]));
      assert.deepEqual(await journal.list(), [record]);
    `;

    const { stdout: savedRecord } = await execFileAsync(process.execPath, [
      "--input-type=module", "-e", writeScript, filePath, dataDirectory,
      JSON.stringify(startedRecord),
    ]);
    await execFileAsync(process.execPath, [
      "--input-type=module", "-e", readScript, filePath, dataDirectory,
      startedRecord.idempotencyKey, savedRecord,
    ]);
    assert.equal(JSON.parse(savedRecord).idempotencyKey, startedRecord.idempotencyKey);
  });
});
