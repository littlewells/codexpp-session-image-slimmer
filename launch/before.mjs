import path from "node:path";
import { isPending, readQueue, runBatch } from "../backend/queue.mjs";

export default async ({ codexHome, log } = {}) => {
  if (!codexHome) return;
  const deadlineAt = Date.now() + 22_000;
  const filePath = path.join(codexHome, "session-image-slimmer", "deferred-job.json");
  const previousHome = process.env.CODEX_HOME;
  try {
    if (!(await readQueue(filePath)).some(isPending)) return;
    process.env.CODEX_HOME = codexHome;
    const { runDeferredThread } = await import("../backend/main.mjs");
    await runBatch(filePath, runDeferredThread, deadlineAt);
  } catch (error) {
    try { log?.(`session-image-slimmer deferred task: ${String(error?.message ?? error).slice(0, 300)}`); } catch { /* Startup must continue. */ }
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
};
