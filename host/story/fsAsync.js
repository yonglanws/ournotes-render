// Non-blocking async filesystem helpers for asset caching and manifest writes:
// - `ensureDirCached`: caches mkdir(recursive) promises (bounded to 4096 entries) with ENOENT recovery.
// - `fileExistsNonEmptyAsync`: async stat check requiring size > 0.
// - `writeFileFastAsync`: direct async write for standalone non-shared small files (skips tmp+rename).
// - `writeAtomicAsync`: non-blocking async tmp+rename write for shared assets, indexes, and manifests.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ensuredDirs = new Map();
const MAX_ENSURED_DIRS = 4096;

export const clearEnsuredDirCache = () => {
  ensuredDirs.clear();
};

export const ensureDirCached = async (dir) => {
  const key = path.resolve(dir);
  const existing = ensuredDirs.get(key);
  if (existing) {
    await existing;
    return;
  }
  if (ensuredDirs.size >= MAX_ENSURED_DIRS) {
    ensuredDirs.clear();
  }
  const task = fs.promises.mkdir(key, { recursive: true }).then(() => undefined);
  ensuredDirs.set(key, task);
  try {
    await task;
  } catch (error) {
    if (ensuredDirs.get(key) === task) ensuredDirs.delete(key);
    throw error;
  }
};

export const fileExistsNonEmptyAsync = async (filePath) => {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
};

export const writeFileFastAsync = async (file, data) => {
  const dir = path.dirname(file);
  await ensureDirCached(dir);
  try {
    await fs.promises.writeFile(file, data);
  } catch (error) {
    if (error?.code === "ENOENT") {
      ensuredDirs.delete(path.resolve(dir));
      await ensureDirCached(dir);
      await fs.promises.writeFile(file, data);
      return;
    }
    throw error;
  }
};

export const writeAtomicAsync = async (file, data, { ignoreIfExists = false } = {}) => {
  const dir = path.dirname(file);
  await ensureDirCached(dir);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    try {
      await fs.promises.writeFile(tmp, data);
    } catch (error) {
      if (error?.code === "ENOENT") {
        ensuredDirs.delete(path.resolve(dir));
        await ensureDirCached(dir);
        await fs.promises.writeFile(tmp, data);
      } else {
        throw error;
      }
    }
    const isTransient = (code) => code === "EPERM" || code === "EBUSY" || code === "EACCES";
    const delays = [30, 60, 120];
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmp, file);
        return;
      } catch (error) {
        if (
          ignoreIfExists &&
          (error?.code === "EEXIST" || isTransient(error?.code)) &&
          (await fileExistsNonEmptyAsync(file))
        ) {
          await fs.promises.unlink(tmp).catch(() => {});
          return;
        }
        if (attempt < delays.length && (error?.code === "EPERM" || error?.code === "EBUSY")) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw error;
  }
};
