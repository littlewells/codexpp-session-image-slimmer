import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const HISTORY_LIMIT = 30;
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

  const readDeferred = async () => {
    if (!deferredPath) return null;
    try {
      return JSON.parse(await fs.readFile(deferredPath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };

  const replace = (job) => [job, ...history.filter(({ id }) => id !== job.id)].slice(0, HISTORY_LIMIT);
  const notify = (job) => {
    try { emit("jobChanged", job); } catch { /* History can still be read after reconnecting. */ }
  };

  const load = () => initialized ??= (async () => {
    try {
      const rows = JSON.parse(await fs.readFile(historyPath, "utf8"));
      history = rows.slice(0, HISTORY_LIMIT).map((row) => row.status === "running"
        ? { ...row, status: "interrupted", message: "上次退出时任务尚未确认结果，请重新扫描会话。", endedAt: null }
        : row);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const deferred = await readDeferred();
    if (!deferred?.id) return;
    const terminal = ["done", "noop", "failed", "cancelled"].includes(deferred.status);
    const row = {
      id: deferred.id,
      mode: "defer",
      threadId: deferred.threadId,
      requestedThreadId: deferred.requestedThreadId ?? deferred.threadId,
      title: deferred.title ?? "",
      status: terminal ? deferred.status : "waiting",
      message: deferred.message || (deferred.status === "committing"
        ? "上次启动前的处理未完成确认；安全检查后会在下次启动时重试。"
        : "已排队；请完全退出 Codex，再通过 Codex++ 启动 Codex。"),
      result: deferred.result,
      startedAt: deferred.startedAt,
      endedAt: deferred.endedAt ?? null,
    };
    const next = [row, ...history.filter(({ id }) => id !== row.id)].slice(0, HISTORY_LIMIT);
    if (terminal) {
      await save(next);
      history = next;
      await fs.rm(deferredPath, { force: true }).catch(() => {});
    } else {
      history = next;
    }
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
  }

  return {
    async startJob({ mode, threadId, title, options, expectedVersion }) {
      validateThreadRef(threadId);
      if (!["scan", "run", "defer"].includes(mode)) throw new Error("未知任务类型。");
      await load();
      if (active || starting || editingHistory) throw new Error("已有任务正在运行或更新历史，请稍后重试。");
      if (history.some(({ status }) => status === "waiting")) {
        throw new Error("已有一个延迟瘦身任务等待启动，请先执行或取消它。");
      }
      starting = true;
      try {
        const resolvedThreadId = await resolveThreadId(threadId);
        validateThreadId(resolvedThreadId);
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
        const deferred = await readDeferred();
        if (!deferred || deferred.id !== id || deferred.status !== "queued") {
          throw new Error("此任务已开始处理或不再等待，无法取消。");
        }
        await fs.rm(deferredPath, { force: true });
        const job = {
          ...deferred,
          mode: "defer",
          status: "cancelled",
          message: "已取消延迟瘦身，未修改会话文件。",
          endedAt: new Date().toISOString(),
        };
        const rows = replace(job);
        await save(rows);
        history = rows;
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
        const deferred = await readDeferred();
        const protectedJob = (job) => job.id === deferred?.id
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
