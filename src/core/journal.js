import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Open Omega's file-backed durable-task journal under NightBench's data directory.
 *
 * `filePath` is a relative path within `dataDirectory`; it cannot escape that
 * directory. The store loads lazily on its first operation, and creates the parent
 * directory on its first save. Omega owns record normalization, idempotency, and
 * transition validation; this adapter intentionally does not reshape records or
 * add a close operation (the store exposes none).
 */
function assertNoSymlinkComponents(root, target) {
  const rootPath = path.resolve(root);
  const targetPath = path.resolve(target);
  const rootRelativePath = path.relative(rootPath, targetPath);
  const rootExists = (() => {
    try {
      lstatSync(rootPath);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  })();

  if (rootExists) {
    const rootStats = lstatSync(rootPath);
    if (rootStats.isSymbolicLink()) {
      throw new TypeError("Journal data directory cannot be a symlink or reparse point");
    }
    if (!rootStats.isDirectory()) {
      throw new TypeError("Journal data directory must be a directory");
    }
  }

  const components = rootRelativePath === "" ? [] : rootRelativePath.split(path.sep);
  let currentPath = rootPath;
  for (const component of components) {
    currentPath = path.join(currentPath, component);
    let stats;
    try {
      stats = lstatSync(currentPath);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new TypeError("Journal path cannot contain a symlink or reparse point");
    }
    if (currentPath !== targetPath && !stats.isDirectory()) {
      throw new TypeError("Journal parent path must be a directory");
    }
  }

  // realpath also catches Windows junctions and other reparse points that redirect
  // outside the configured directory, even where lstat does not classify them as
  // symbolic links. lstat above additionally rejects links that redirect internally.
  if (rootExists) {
    const realRoot = realpathSync(rootPath);
    const realParent = realpathSync(path.dirname(rootPath));
    const expectedRoot = path.resolve(realParent, path.basename(rootPath));
    if (path.relative(expectedRoot, realRoot) !== "" || path.relative(realRoot, expectedRoot) !== "") {
      throw new TypeError("Journal data directory cannot be a symlink or reparse point");
    }

    let existingPath = targetPath;
    while (true) {
      try {
        const realExistingPath = realpathSync(existingPath);
        const relativePath = path.relative(realRoot, realExistingPath);
        if (
          relativePath === ".." ||
          relativePath.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relativePath)
        ) {
          throw new TypeError("Journal path must stay inside the NightBench data directory");
        }
        break;
      } catch (error) {
        if (error instanceof TypeError || error.code !== "ENOENT") throw error;
        const parentPath = path.dirname(existingPath);
        if (parentPath === existingPath) break;
        existingPath = parentPath;
      }
    }
  }
}

export function openDurableTaskJournal(
  filePath,
  { dataDirectory = path.join(os.homedir(), ".nightbench", "data") } = {},
) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new TypeError("Journal file path must be a non-empty relative path");
  }
  if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)) {
    throw new TypeError("Journal file path must be relative to the NightBench data directory");
  }

  const root = path.resolve(dataDirectory);
  const resolvedFilePath = path.resolve(root, filePath);
  const relativePath = path.relative(root, resolvedFilePath);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    throw new TypeError("Journal file path must stay inside the NightBench data directory");
  }

  assertNoSymlinkComponents(root, resolvedFilePath);
  const store = new FileOmegaDurableTaskJournalStore(resolvedFilePath);

  return {
    save(record) {
      assertNoSymlinkComponents(root, resolvedFilePath);
      return store.save(record);
    },
    get(idempotencyKey) {
      assertNoSymlinkComponents(root, resolvedFilePath);
      return store.get(idempotencyKey);
    },
    list(filter) {
      assertNoSymlinkComponents(root, resolvedFilePath);
      return store.list(filter);
    },
  };
}
