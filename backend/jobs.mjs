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
  emit = () => {},
  log,
  resolveThreadId = async (id) => { validateThreadId(id); return id; },
  inspectThread,
  slimThread,
}) {
  const historyPath = path.join(dataDir, "image-slimming-history.json");
  let active = null;
  let starting = false;
  let latest;
  let history = [];
  let initialized;

  const load = () => initialized ??= (async () => {
    try {
      const rows = JSON.parse(await fs.readFile(historyPath, "utf8"));
      history = rows.slice(0, HISTORY_LIMIT).map((row) => row.status === "running"
        ? { ...row, status: "interrupted", message: "上次退出时任务尚未确认结果，请重新扫描会话。", endedAt: null }
        : row);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  })();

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

  const replace = (job) => [job, ...history.filter(({ id }) => id !== job.id)].slice(0, HISTORY_LIMIT);
  const notify = (job) => {
    try { emit("jobChanged", job); } catch { /* History can still be read after reconnecting. */ }
  };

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
      const operation = job.mode === "scan" ? inspectThread : slimThread;
      job.result = await operation(input, phase);
      job.status = job.mode === "scan" && job.result.canSlim
        ? "preview"
        : (job.mode === "scan" || job.result.noop ? "noop" : "done");
    } catch (error) {
      job.status = "failed";
      job.message = shortError(error);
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
    }
    active = null;
    latest = { ...job };
    notify({ ...job });
  }

  return {
    async startJob({ mode, threadId, title, options, expectedVersion }) {
      validateThreadRef(threadId);
      if (mode !== "scan" && mode !== "run") throw new Error("未知任务类型。");
      await load();
      if (active || starting) throw new Error("已有图片瘦身任务正在运行。");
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
        void execute(job, { threadId: resolvedThreadId, options, expectedVersion });
        return initial;
      } finally {
        starting = false;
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
