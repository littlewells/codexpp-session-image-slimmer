import fs from "node:fs/promises";
import path from "node:path";

const writeQueue = async (filePath, jobs) => {
  if (!jobs.length) return fs.rm(filePath, { force: true });
  const value = { schemaVersion: 2, jobs };
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(value), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
};

export const readQueue = async (filePath) => {
  let value;
  try {
    value = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  // v1 stored one job directly in deferred-job.json.
  const jobs = value?.schemaVersion === 2 ? value.jobs : [value];
  const ids = new Set();
  if (!Array.isArray(jobs)) throw new Error("无法识别延迟任务队列，已保留原文件。");
  for (const job of jobs) {
    if (!job?.id || ids.has(job.id) || typeof job.threadId !== "string" ||
        !["queued", "committing", "done", "noop", "failed", "cancelled"].includes(job.status)) {
      throw new Error("延迟任务记录无效，已保留原文件。");
    }
    ids.add(job.id);
  }
  return jobs;
};

export const isPending = job => job.status === "queued" || job.status === "committing";

const acquireWorkerLock = async (lockPath) => {
  const createLock = async () => {
    let handle;
    try {
      handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), "utf8");
      await handle.sync();
      return handle;
    } catch (error) {
      await handle?.close().catch(() => {});
      if (handle) await fs.rm(lockPath, { force: true }).catch(() => {});
      if (error.code === "EEXIST") return null;
      throw error;
    }
  };
  const lock = await createLock();
  if (lock) return lock;

  try {
    const stat = await fs.stat(lockPath);
    let owner;
    try {
      owner = JSON.parse(await fs.readFile(lockPath, "utf8"));
    } catch {
      owner = null;
    }
    if (Number.isInteger(owner?.pid) && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0);
        return null;
      } catch (error) {
        if (error.code === "EPERM") return null;
        if (error.code !== "ESRCH") return null;
      }
    } else if (Date.now() - stat.mtimeMs <= 120_000) {
      return null;
    }
    await fs.rm(lockPath, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return createLock();
};

// A launch worker, a cancellation and an enqueue must not overwrite one another.
export async function withQueue(filePath, operation) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = path.join(path.dirname(filePath), "deferred-job.lock");
  const lock = await acquireWorkerLock(lockPath);
  if (!lock) throw new Error("正在处理延迟任务队列，请稍后重试。");
  try {
    return await operation(await readQueue(filePath), jobs => writeQueue(filePath, jobs));
  } finally {
    await lock.close().catch(() => {});
    await fs.rm(lockPath, { force: true });
  }
}

export async function runBatch(filePath, run, deadlineAt) {
  await withQueue(filePath, async (jobs, save) => {
    for (const job of jobs) {
      if (!isPending(job)) continue;
      if (Date.now() >= deadlineAt) break;
      const recovering = job.status === "committing";
      job.status = "committing";
      job.lastAttemptAt = new Date().toISOString();
      job.message = "启动前处理尚未确认结果，下次启动时会复核。";
      await save(jobs);
      let timedOut = false;
      try {
        const { id, threadId, options } = job;
        const result = await run({ id, threadId, options, deadlineAt });
        job.result = result;
        job.status = result.noop ? "noop" : "done";
        job.message = recovering && result.noop ? "复核发现当前会话无需瘦身（可能是上次提交已完成）。" : undefined;
      } catch (error) {
        timedOut = error.code === "DEFERRED_DEADLINE";
        const retry = timedOut || ["THREAD_LOCKED", "DEFERRED_TEMP_RECENT"].includes(error.code);
        job.status = retry ? "queued" : "failed";
        job.message = String(error?.message ?? error).split(/\r?\n|\s+at\s/)[0].slice(0, 240);
      }
      job.endedAt = isPending(job) ? null : new Date().toISOString();
      // Persist this outcome before touching the next rollout.
      await save(jobs);
      if (timedOut) break;
    }
  });
}
