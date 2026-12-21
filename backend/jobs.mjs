import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPending, readQueue, withQueue } from "./queue.mjs";

const HISTORY_LIMIT = 30;
const queuedMessage = "已排队。可继续添加其他会话，或在「任务历史」中取消排队。";
function limitHistory(rows) {
  let finished = 0;
  return rows.filter(row => row.status === "waiting" || ++finished <= HISTORY_LIMIT);
}

function historyRow(job) {
  const { id, threadId, requestedThreadId = threadId, title, startedAt, result } = job;
  return {
    id, mode: "defer", threadId, requestedThreadId, title, startedAt, result,
    status: isPending(job) ? "waiting" : job.status,
    message: job.message, endedAt: job.endedAt ?? null,
  };
}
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
  slimThread,
  mergeOptions = options => options,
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

  const replace = (job) => limitHistory([job, ...history.filter(({ id }) => id !== job.id)]);
  const notify = (job) => {
    try { emit("jobChanged", job); } catch { /* History can still be read after reconnecting. */ }
  };

  const load = () => initialized ??= (async () => {
    try {
      const rows = JSON.parse(await fs.readFile(historyPath, "utf8"));
      history = limitHistory(rows).map((row) => row.status === "running"
        ? { ...row, status: "interrupted", message: "上次退出时任务尚未确认结果，请重新扫描会话。", endedAt: null }
        : row);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    if (!deferredPath) return;
    await withQueue(deferredPath, async (jobs, persist) => {
      const ids = new Set(jobs.map(job => job.id));
      const previous = history.filter(row => !ids.has(row.id)).map(row => row.status === "waiting"
        ? { ...row, status: "interrupted", message: "未找到排队记录，请重新扫描。", result: undefined }
        : row);
      history = limitHistory([...jobs.map(historyRow).reverse(), ...previous]);
      const pending = jobs.filter(isPending);
      if (jobs.length !== pending.length) {
        // Keep the worker's receipts until the history file has been replaced.
        await save(history);
        await persist(pending);
      }
    });
  })().catch(error => {
    initialized = undefined;
    throw error;
  });

  const queueDeferredThread = async ({ id, threadId, requestedThreadId, title, options, startedAt }) =>
    withQueue(deferredPath, async (jobs, persist) => {
      if (jobs.some(job => isPending(job) && job.threadId.toLowerCase() === threadId.toLowerCase())) {
        throw new Error("此会话已排队，可在「任务历史」中查看或取消。");
      }
      jobs.push({
        id, threadId, requestedThreadId, title, options: mergeOptions(options), startedAt,
        status: "queued", queuedAt: new Date().toISOString(), message: queuedMessage,
      });
      await persist(jobs);
      return { deferred: true, message: queuedMessage };
    });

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
      job.result = await operation(input, phase);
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
    job.endedAt = job.status === "waiting" ? null : new Date().toISOString();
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
  }

  return {
    async startJob({ mode, threadId, title, options, expectedVersion }) {
      validateThreadRef(threadId);
      if (!["scan", "run", "defer"].includes(mode)) throw new Error("未知任务类型。");
      await load();
      if (active || starting || editingHistory) throw new Error("已有任务正在运行或更新历史，请稍后重试。");
      starting = true;
      try {
        const resolvedThreadId = await resolveThreadId(threadId);
        validateThreadId(resolvedThreadId);
        const waiting = history.find(row => row.status === "waiting" &&
          row.threadId.toLowerCase() === resolvedThreadId.toLowerCase());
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
        void execute(job, { id: job.id, threadId: resolvedThreadId, requestedThreadId: threadId, title: job.title, options, expectedVersion, startedAt: job.startedAt });
        return initial;
      } finally {
        starting = false;
      }
    },
    async cancelDeferred({ id }) {
      await load();
      if (active || starting || editingHistory) throw new Error("正在处理任务，请稍后重试。");
      editingHistory = true;
      try {
        const job = await withQueue(deferredPath, async (jobs, persist) => {
          const deferred = jobs.find(row => row.id === id);
          if (!deferred || !isPending(deferred)) {
            throw new Error("此任务不再等待，无法取消。");
          }
          // Holding the worker lock means a committing record is a previous interrupted attempt.
          deferred.message = deferred.status === "committing"
            ? "已取消重试。上次处理结果未确认，请重新扫描。"
            : "已取消延迟瘦身。";
          deferred.status = "cancelled";
          deferred.endedAt = new Date().toISOString();
          await persist(jobs);
          const cancelled = historyRow(deferred);
          history = replace(cancelled);
          try {
            await save(history);
            await persist(jobs.filter(row => row.id !== id));
          } catch {
            cancelled.historyWarning = "已取消排队，历史记录将在下次加载时同步。";
          }
          return cancelled;
        });
        latest = job;
        notify(job);
        return job;
      } finally {
        editingHistory = false;
      }
    },
    async deleteHistory({ id } = {}) {
      await load();
      if (active || starting || editingHistory) throw new Error("已有任务正在运行，请完成后再清理历史。");
      if (id !== undefined && (typeof id !== "string" || !UUID.test(id))) {
        throw new Error("任务编号无效。");
      }
      editingHistory = true;
      try {
        const deferred = deferredPath ? await readQueue(deferredPath) : [];
        const protectedJob = (job) => deferred.some(row => row.id === job.id && isPending(row))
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
