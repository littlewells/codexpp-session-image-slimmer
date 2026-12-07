import fs from "node:fs/promises";
import path from "node:path";

const atomicWrite = async (filePath, value) => {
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

const readJob = async (filePath) => {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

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

export default async ({ codexHome, log } = {}) => {
  if (!codexHome) return;
  const queueDir = path.join(codexHome, "session-image-slimmer");
  const queuePath = path.join(queueDir, "deferred-job.json");
  const lockPath = path.join(queueDir, "deferred-job.lock");
  let job;
  try {
    job = await readJob(queuePath);
    if (!job || !["queued", "committing"].includes(job.status)) return;
    await fs.mkdir(queueDir, { recursive: true });
    const lock = await acquireWorkerLock(lockPath);
    if (!lock) return;
    try {
      job = await readJob(queuePath);
      if (!job || !["queued", "committing"].includes(job.status)) return;
      const originalStatus = job.status;
      const deadlineAt = Date.now() + 22_000;
      const attemptAt = new Date().toISOString();
      job = {
        ...job,
        status: "committing",
        message: "Codex 启动前正在安全检查并处理排队任务。",
        lastAttemptAt: attemptAt,
      };
      await atomicWrite(queuePath, job);

      try {
        process.env.CODEX_HOME = codexHome;
        const { runDeferredThread } = await import("../backend/main.mjs");
        const result = await runDeferredThread({
          id: job.id,
          threadId: job.threadId,
          options: job.options,
          deadlineAt,
        });
        const recovered = originalStatus === "committing" && result.noop;
        job = {
          ...job,
          status: result.noop ? "noop" : "done",
          message: recovered ? "复核发现当前会话无需瘦身（可能是上次提交已完成）。" : undefined,
          result,
          endedAt: new Date().toISOString(),
        };
      } catch (error) {
        const retryable = ["THREAD_LOCKED", "DEFERRED_TEMP_RECENT", "DEFERRED_DEADLINE"].includes(error.code);
        job = {
          ...job,
          status: retryable ? "queued" : "failed",
          message: String(error?.message ?? error).split(/\r?\n|\s+at\s/)[0].slice(0, 240),
          endedAt: retryable ? null : new Date().toISOString(),
        };
      }
      await atomicWrite(queuePath, job);
    } finally {
      await lock.close().catch(() => {});
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  } catch (error) {
    try { log?.(`session-image-slimmer deferred task: ${String(error?.message ?? error).slice(0, 300)}`); } catch { /* Startup must continue. */ }
  }
};
