import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { acquireWorkerLock, processQueued, queuedFiles } from "../launch/before.mjs";

const HISTORY_LIMIT = 30;
const RETRY_INTERVAL = 5 * 60_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CLIENT_NEW_THREAD = /^client-new-thread:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function validateThreadId(threadId) {
  if (typeof threadId !== "string" || !UUID.test(threadId)) {
    throw new Error("无法确认本地会话 ID。");
  }
}

export function validateThreadRef(threadRef) {
  if (typeof threadRef !== "string" || (!UUID.test(threadRef) && !CLIENT_NEW_THREAD.test(threadRef))) {
    throw new Error("无法确认本地会话 ID。");
  }
}

function shortError(error) {
  return String(error?.message ?? error).split(/\r?\n|\s+at\s/)[0].slice(0, 240);
}

export function createJobs({
  dataDir,
  deferredPath,
  emit = () => {},
  log,
  resolveThreadId = async (id) => { validateThreadId(id); return id; },
  inspectThread,
  writerLockStates,
  slimThread,
  queueDeferredThread,
}) {
  const historyPath = path.join(dataDir, "image-slimming-history.json");
  let active = null;
  let starting = false;
  let editingHistory = false;
  let latest;
  let history = [];
  let initialized;

  const save = async (rows) => {
    await fs.mkdir(dataDir, { recursive: true });
    const temporary = `${historyPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, historyPath);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  };

  const readDeferred = async (file) => {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };

  const bounded = rows => {
    let ended = 0;
    return rows.filter(row => row.status === "waiting" || ++ended <= HISTORY_LIMIT);
  };
  const replace = (job) => bounded([job, ...history.filter(({ id }) => id !== job.id)]);
  const pendingFiles = new Map();
  const prepared = new Map();
  const checkedAt = new Map();
  let retryTimer;
  let checking = false;
  let lastWake = 0;
  const eligible = job => job.status === "waiting" && job.retryOnUnlock && pendingFiles.has(job.id);

  // 检查锁时不占用任务槽，避免阻塞用户取消或扫描其他会话。
  function scheduleRetry(delay = RETRY_INTERVAL) {
    if (!history.some(eligible)) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      return;
    }
    if (checking) return;
    if (retryTimer && delay !== 0) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(async () => {
      retryTimer = undefined;
      checking = true;
      try {
        const jobs = history.filter(eligible);
        if (!jobs.length || active || starting || editingHistory) return;
        const states = await writerLockStates(jobs.map(job => job.threadId));
        if (active || starting || editingHistory) return;
        const now = new Date().toISOString();
        const busy = [];
        const ready = [];
        let errors = 0;
        for (const [i, job] of jobs.entries()) {
          if (!eligible(job) || !history.includes(job)) continue;
          if (states[i] === "free") ready.push(job);
          else if (states[i] === "busy") {
            job.checkedAt = now;
            checkedAt.set(job.id, now);
            busy.push(job.id);
          } else errors++;
        }
        if (busy.length) emit("lockChecked", {ids:busy, checkedAt:now});
        if (errors) emit("retryError", `${errors} 个会话的写入锁无法检查，未修改这些会话。`);
        // 同一批已就绪的任务依次处理，不在每次完成后重新启动探测进程。
        for (const job of ready) {
          if (active || starting || editingHistory) break;
          if (!eligible(job)) continue;
          await manageQueue(job.id, true, true);
        }
      } catch (error) {
        log(`自动检查排队任务失败：${shortError(error)}`);
        emit("retryError", shortError(error));
      } finally {
        checking = false;
        scheduleRetry();
      }
    }, delay);
    retryTimer.unref();
  }
  const notify = (job) => {
    try { emit("jobChanged", job); } catch { /* History can still be read after reconnecting. */ }
  };

  const load = () => initialized ??= (async () => {
    try {
      const rows = JSON.parse(await fs.readFile(historyPath, "utf8"));
      history = bounded(rows).map((row) => row.status === "running"
        ? { ...row, status: "interrupted", message: "上次退出时任务尚未确认结果，请重新扫描会话。", endedAt: null }
        : row);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    pendingFiles.clear();
    const completed = [];
    for (const file of deferredPath ? await queuedFiles(path.dirname(deferredPath)) : []) {
      const deferred = await readDeferred(file);
      if (!deferred) continue;
      const terminal = ["done", "noop", "failed", "cancelled"].includes(deferred.status);
      if (terminal) {
        completed.push(file);
        prepared.delete(deferred.id);
        checkedAt.delete(deferred.id);
      } else pendingFiles.set(deferred.id, file);
      history = replace({
        ...deferred, mode: "defer", status: terminal ? deferred.status : "waiting",
        preparedCount: prepared.get(deferred.id)?.plan.plan.size,
        checkedAt: checkedAt.get(deferred.id),
        endedAt: deferred.endedAt ?? null,
      });
    }
    history = history.map(row => row.status === "waiting" && !pendingFiles.has(row.id)
      ? { ...row, status: "interrupted", message: "排队文件已不存在，请重新扫描。" }
      : row);
    if (completed.length) {
      await save(history);
      for (const file of completed) await fs.rm(file);
    }
    if (!active) scheduleRetry(0);
  })();

  async function execute(job, input) {
    const phase = (name) => {
      job.phase = name;
      notify({ ...job });
    };
    try {
      if (job.mode === "run") {
        const rows = replace({ ...job });
        await save(rows);
        history = rows;
      }
      const operation = job.mode === "scan"
        ? inspectThread
        : job.mode === "defer"
          ? queueDeferredThread
          : slimThread;
      const cache = job.mode === "run" && input.waitForWrite && input.expectedVersion ? {} : undefined;
      try {
        job.result = await operation({...input, prepared:cache}, phase);
      } catch (error) {
        if (!cache || error.code !== "THREAD_LOCKED") throw error;
        job.result = await queueDeferredThread(input);
        job.mode = "defer";
        job.expectedVersion = input.expectedVersion;
        job.checkedAt = new Date().toISOString();
        job.preparedCount = cache.plan.plan.size;
        checkedAt.set(job.id, job.checkedAt);
        prepared.set(job.id, cache);
      }
      if (job.mode === "defer" && deferredPath) {
        job.retryOnUnlock = job.result.retryOnUnlock;
        pendingFiles.set(job.id, path.join(path.dirname(deferredPath), `deferred-job-${job.threadId}.json`));
      }
      job.status = job.mode === "defer"
        ? "waiting"
        : job.mode === "scan" && (job.result.canSlim || job.result.canDefer)
          ? "preview"
          : (job.mode === "scan" || job.result.noop ? "noop" : "done");
    } catch (error) {
      if (error.code === "THREAD_LOCKED" && job.mode === "run") {
        job.status = "preview";
        job.result = { canDefer: true, deferred: true, message: error.message };
      } else {
        job.status = "failed";
        job.message = shortError(error);
      }
    }
    job.endedAt = new Date().toISOString();
    if (job.status !== "preview") {
      const rows = replace({ ...job });
      try {
        await save(rows);
      } catch (error) {
        job.historyWarning = "本次结果尚未写入本地历史。";
        try { log?.(shortError(error)); } catch { /* The result remains available in memory. */ }
      }
      history = replace({ ...job });
    } else if (job.mode === "run") {
      const rows = history.filter(({ id }) => id !== job.id);
      try {
        await save(rows);
      } catch (error) {
        try { log?.(shortError(error)); } catch { /* Preview remains available in memory. */ }
      }
      history = rows;
    }
    active = null;
    latest = { ...job };
    notify({ ...job });
    scheduleRetry();
  }

  async function manageQueue(id, run, background = false) {
    await load();
    if (active || starting || editingHistory) throw new Error("正在处理任务，请稍后重试。");
    editingHistory = true;
    const lockPath = path.join(path.dirname(deferredPath), "deferred-job.lock");
    let lock;
    try {
      lock = await acquireWorkerLock(lockPath);
      if (!lock) throw new Error("已有进程在处理排队任务，请稍后重试。");
      const file = pendingFiles.get(id);
      if (!file) throw new Error("此任务已不在队列中。");
      const deferred = await readDeferred(file);
      if (!deferred || deferred.id !== id || !(deferred.status === "queued" || (run && deferred.status === "committing"))) {
        throw new Error("任务已开始处理或不再排队，请刷新任务历史。");
      }
      if (run) {
        deferred.retryOnUnlock = true;
        const job = { ...deferred, mode: "defer", status: "running", phase: "checking", message: "", background };
        active = job;
        if (background) notify({ ...job });
        const worker = lock;
        lock = null;
        const completion = (async () => {
          try {
            const cache = prepared.get(id) ?? {};
            const result = await processQueued(file, deferred, null, phase => {
              job.phase = phase;
              notify({ ...job });
            }, cache);
            if (result.waitReason === "THREAD_LOCKED") {
              if (cache.plan) prepared.set(id, cache);
              checkedAt.set(id, new Date().toISOString());
            } else {
              prepared.delete(id);
              checkedAt.delete(id);
            }
            initialized = undefined;
            await load();
            latest = { ...history.find(row => row.id === id), background };
          } catch (error) {
            latest = { ...job, status: "interrupted", message: shortError(error) };
          } finally {
            active = null;
            await worker.close();
            await fs.rm(lockPath);
          }
          notify(latest);
          scheduleRetry();
        })();
        return background ? completion : { ...job };
      }
      const job = { ...deferred, mode: "defer", status: "cancelled",
        message: "已取消延迟瘦身，未修改会话文件。", endedAt: new Date().toISOString() };
      await fs.rm(file);
      pendingFiles.delete(id);
      prepared.delete(id);
      checkedAt.delete(id);
      history = replace(job);
      scheduleRetry();
      await save(history);
      latest = job;
      notify(job);
      return job;
    } finally {
      editingHistory = false;
      if (lock) {
        await lock.close();
        await fs.rm(lockPath);
      }
    }
  }

  return {
    async startJob({ mode, threadId, title, options, expectedVersion, waitForWrite }) {
      validateThreadRef(threadId);
      if (!["scan", "run", "defer"].includes(mode)) throw new Error("未知任务类型。");
      await load();
      if (active || starting || editingHistory) throw new Error("已有任务正在运行或更新历史，请稍后重试。");
      starting = true;
      try {
        const resolvedThreadId = await resolveThreadId(threadId);
        validateThreadId(resolvedThreadId);
        const waiting = history.find(row => row.status === "waiting" && row.threadId === resolvedThreadId);
        if (waiting) return waiting;
        const job = {
          id: randomUUID(),
          mode,
          threadId: resolvedThreadId,
          requestedThreadId: threadId,
          title: typeof title === "string" ? title.split(/\r?\n/)[0].slice(0, 90) : "",
          status: "running",
          phase: "checking",
          startedAt: new Date().toISOString(),
        };
        active = job;
        const initial = { ...job };
        void execute(job, { id: job.id, threadId: resolvedThreadId, requestedThreadId: threadId, title: job.title, options, expectedVersion, waitForWrite, startedAt: job.startedAt });
        return initial;
      } finally {
        starting = false;
      }
    },
    cancelDeferred: ({ id }) => manageQueue(id, false),
    runDeferred: ({ id }) => manageQueue(id, true),
    async wakeQueue({threadId}) {
      await load();
      if (Date.now() - lastWake >= 60_000 && history.some(job => eligible(job) && job.threadId === threadId)) {
        lastWake = Date.now();
        scheduleRetry(0);
      }
      return true;
    },
    async deleteHistory({ id } = {}) {
      await load();
      if (active || starting || editingHistory) throw new Error("已有任务正在运行，请完成后再清理历史。");
      if (id !== undefined && (typeof id !== "string" || !UUID.test(id))) {
        throw new Error("任务编号无效。");
      }
      editingHistory = true;
      try {
        const protectedJob = (job) => pendingFiles.has(job.id)
          || ["running", "waiting", "queued", "committing"].includes(job.status);
        const chosen = id === undefined ? history : history.filter((job) => job.id === id);
        if (id !== undefined && chosen.some(protectedJob)) {
          throw new Error("此任务尚未结束，请先取消排队或等待完成后再删除记录。");
        }
        const deletedIds = chosen.filter((job) => !protectedJob(job)).map((job) => job.id);
        const removed = new Set(deletedIds);
        const next = history.filter((job) => !removed.has(job.id));
        await save(next);
        history = next;
        if (removed.has(latest?.id)) latest = undefined;
        return { deletedIds, history: next };
      } finally {
        editingHistory = false;
      }
    },
    async listJobs() {
      await load();
      return { active, latest, history: history.filter(({ id }) => id !== active?.id) };
    },
    getJob({ id }) {
      return active?.id === id ? active : latest?.id === id ? latest : null;
    },
  };
}
