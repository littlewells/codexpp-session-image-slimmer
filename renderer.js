(() => {
  const extensionId = "session-image-slimmer";
  const lightning = `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.6 1.2 4.5 13.1h6.1l-1 9.7 9.9-13h-6.1l1.2-8.6Z" fill="#ffd43b" stroke="#d62828" stroke-width="1.25" stroke-linejoin="round"/></svg>`;
  const labels = {
    running: "运行中", preview: "等待确认", done: "瘦身完成",
    waiting: "等待下次启动", noop: "无需瘦身", failed: "任务未完成",
    interrupted: "任务中断", cancelled: "已取消",
  };
  const phases = {
    checking: "正在检查会话和写入锁…",
    scanning: "正在扫描图片并计算可节省的空间…",
    preparing: "正在复核预览并压缩图片…",
    writing: "正在写入临时文件…",
    committing: "正在更新会话文件和历史索引…",
  };
  const truncate = (value, length = 72) => {
    const line = String(value ?? "").trim().split(/\r?\n/)[0];
    return line.length > length ? `${line.slice(0, length - 1)}…` : line;
  };
  const bytes = (value) => {
    if (!Number.isFinite(value)) return "未知";
    if (value < 1024) return `${value} B`;
    if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 ** 2).toFixed(2)} MB`;
  };
  const imageSize = (value) => value?.width && value?.height ? `${value.width}×${value.height}` : "";
  const time = (value) => value ? new Date(value).toLocaleString() : "";
  const shortError = (error) => {
    const message = String(error?.message ?? error).split(/\r?\n|\s+at\s/)[0].replace(/^Error:\s*/, "");
    if (message.includes("没有找到 Node 运行时")) {
      return "Codex++ 未能启动 Node。请完全退出 Codex++ 后重新打开，确认已配置 CODEX_PLUS_NODE。";
    }
    return truncate(message, 240) || "无法取得任务状态。";
  };
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    element.dataset.codexPlusExt = extensionId;
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };

  codexPlus.extension({
    apply(ctx) {
      let container;
      let closePanel;
      let tab = "task";
      let target;
      let current;
      let history = [];
      let selected;
      let page = 0;
      let pending = false;
      let errorText = "";
      let loadingHistory = false;
      let historyLoaded = false;
      let previewOptions;
      let autoRun = false;
      let refreshVersion = 0;
      let stopStatusCheck;
      const notified = new Set();

      ctx.effect(() => {
        const style = node("style");
        style.id = "codex-plus-ext-session-image-slimmer-style";
        style.textContent = `
          .sis-panel{box-sizing:border-box;display:flex;flex-direction:column;min-width:0;height:100%;min-height:0;padding:12px 14px;color:var(--codex-plus-text,inherit);font:inherit}
          .sis-panel *{box-sizing:border-box;letter-spacing:0}
          .sis-head,.sis-tabs,.sis-actions,.sis-row-head,.sis-pager{display:flex;align-items:center;gap:8px;min-width:0}
          .sis-head,.sis-row-head,.sis-pager{justify-content:space-between}
          .sis-head strong{font-size:14px}
          .sis-tabs{margin-top:12px;padding-bottom:8px;border-bottom:1px solid var(--codex-plus-border,#8885)}
          .sis-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding-top:12px}
          .sis-body > *{margin:0 0 10px}
          .sis-control,.sis-job{appearance:none;color:inherit;font:inherit;cursor:pointer;border:1px solid var(--codex-plus-border,#8885);border-radius:6px;background:transparent;padding:6px 9px;min-height:28px}
          .sis-control:hover,.sis-job:hover,.sis-control[aria-pressed=true]{background:var(--codex-plus-bg-elevated,#8882)}
          .sis-control:focus-visible,.sis-job:focus-visible{outline:2px solid #5298dc;outline-offset:1px}
          .sis-control:disabled{opacity:.5;cursor:default}
          .sis-primary{background:#2a69a8;color:#fff;border-color:#2a69a8}
          .sis-primary:not(:disabled):hover{background:#245b91}
          .sis-icon{padding:0;width:28px;flex:none;font-size:18px;line-height:1}
          .sis-clip{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
          .sis-caption,.sis-muted{font-size:12px;opacity:.82;overflow-wrap:anywhere}
          .sis-summary{font-size:14px;font-weight:600;overflow-wrap:anywhere}
          .sis-actions{flex-wrap:wrap}
          .sis-status{padding:8px 0;overflow-wrap:anywhere}
          .sis-status > *{margin:0 0 4px}
          .sis-list{display:grid;gap:6px;max-height:174px;overflow:auto;align-content:start}
          .sis-job{width:100%;text-align:left}
          .sis-job[aria-pressed=true]{border-color:#5298dc}
          .sis-image{padding:7px 0;border-top:1px solid var(--codex-plus-border,#8885);overflow-wrap:anywhere}
          .sis-image > div + div{margin-top:3px}
          .sis-pager{margin-top:8px}
          @media(prefers-reduced-motion:no-preference){.sis-working{animation:sis-pulse 1.4s ease-in-out infinite}@keyframes sis-pulse{50%{opacity:.55}}}
        `;
        document.head.append(style);
        return () => style.remove();
      });

      const button = (label, action, extra = "") => {
        const element = node("button", label, `sis-control ${extra}`);
        element.type = "button";
        element.onclick = action;
        return element;
      };

      const currentTarget = () => {
        const rows = [...document.querySelectorAll(
          '[data-app-action-sidebar-thread-active="true"][data-app-action-sidebar-thread-host-id="local"][aria-current="page"]',
        )];
        if (rows.length !== 1) return null;
        const row = rows[0];
        const id = row.getAttribute("data-app-action-sidebar-thread-id")?.replace(/^local:/, "");
        return id ? { id, title: truncate(row.getAttribute("data-app-action-sidebar-thread-title")) } : null;
      };

      const options = () => Object.fromEntries(
        ["keepToolImages", "keepUserImages", "maxDimension", "jpegQuality", "minCompressBytes"]
          .map((key) => [key, ctx.config[key]]),
      );

      const isBusy = () => pending || current?.status === "running";

      function drawImages(body, images = [], preview = false) {
        if (!images.length) return;
        const pageSize = 12;
        const count = Math.ceil(images.length / pageSize);
        const activePage = Math.min(page, count - 1);
        body.append(node("div", `${preview ? "计划处理" : "已处理"} ${images.length} 张`, "sis-summary"));
        const list = node("div");
        for (const image of images.slice(activePage * pageSize, (activePage + 1) * pageSize)) {
          const row = node("div", null, "sis-image");
          const location = image.ordinal == null ? `第 ${image.line} 行` : `记录 ${image.ordinal} · 第 ${image.line} 行`;
          const type = image.category === "tool" ? "工具图" : "用户图";
          const action = image.action === "compress" ? "压缩" : "替换为文字占位";
          const before = [image.beforeMime?.split("/")[1]?.toUpperCase(), imageSize(image.beforeDimensions), bytes(image.beforeBytes)].filter(Boolean).join(" · ");
          const after = image.action === "compress"
            ? ["JPEG", imageSize(image.afterDimensions), bytes(image.afterBytes)].filter(Boolean).join(" · ")
            : "文字占位";
          row.append(
            node("div", `${type} · ${action}`),
            node("div", `${location} · 图 ${image.index}${image.timestamp ? ` · ${time(image.timestamp)}` : ""}`, "sis-muted"),
            node("div", `${before} → ${after}`, "sis-caption"),
          );
          list.append(row);
        }
        if (count > 1) {
          const pager = node("div", null, "sis-pager");
          const previous = button("上一页", () => { page = activePage - 1; draw(); });
          const next = button("下一页", () => { page = activePage + 1; draw(); });
          previous.disabled = activePage === 0;
          next.disabled = activePage === count - 1;
          pager.append(previous, node("span", `${activePage + 1} / ${count}`, "sis-caption"), next);
          list.append(pager);
        }
        body.append(list);
      }

      function drawJob(body, job) {
        const status = node("div", null, "sis-status");
        status.setAttribute("role", job.status === "failed" ? "alert" : "status");
        const deferredPreview = job.status === "preview" && (job.result?.deferred === true || job.result?.canDefer === true);
        status.append(node("div", deferredPreview ? "等待排队确认" : labels[job.status], `sis-summary${job.status === "running" ? " sis-working" : ""}`));
        if (job.status === "running") status.append(node("div", phases[job.phase], "sis-caption"));
        if (job.message) status.append(node("div", job.message, "sis-caption"));
        if (job.historyWarning) status.append(node("div", job.historyWarning, "sis-caption"));
        if (job.title) status.append(node("div", truncate(job.title), "sis-clip sis-muted"));
        const when = time(job.startedAt);
        if (when) status.append(node("div", when, "sis-caption"));
        const result = job.result;
        if (result) {
          if (result.deferred === true || result.canDefer === true) {
            status.append(node("div", result.message || "当前会话仍由 Codex 加载。确认后会将任务排入下次启动前处理。", "sis-caption"));
            body.append(status);
            return;
          }
          const size = result.afterBytes == null
            ? `会话大小 ${bytes(result.beforeBytes)}`
            : `${bytes(result.beforeBytes)} → ${bytes(result.afterBytes)} · 节省 ${bytes(Math.max(0, result.beforeBytes - result.afterBytes))}`;
          status.append(node("div", size, "sis-summary"));
          const counts = job.status === "preview"
            ? `预计压缩 ${Number(result.imagesToCompress ?? 0)} 张 · 占位 ${(result.toolImagesToOmit ?? 0) + (result.userImagesToOmit ?? 0)} 张`
            : `压缩 ${(result.toolImagesCompressed ?? 0) + (result.userImagesCompressed ?? 0)} 张 · 占位 ${(result.toolImagesOmitted ?? 0) + (result.userImagesOmitted ?? 0)} 张`;
          status.append(node("div", counts, "sis-caption"));
          if (result.failedCount) status.append(node("div", `${result.failedCount} 张解码失败，保持原样。`, "sis-caption"));
          if (result.skippedSmallImages) status.append(node("div", `跳过小图 ${result.skippedSmallImages} 张。`, "sis-caption"));
          if (job.status === "done") status.append(node("div", "重新打开会话后可读取优化结果。", "sis-caption"));
        }
        body.append(status);
      }

      function draw() {
        if (!container?.isConnected) return;
        const oldBody = container.querySelector(".sis-body");
        const scrollTop = oldBody?.scrollTop ?? 0;
        const historyScroll = container.querySelector(".sis-list")?.scrollTop ?? 0;
        const root = node("section", null, "sis-panel");
        root.setAttribute("aria-label", "图片瘦身");
        const head = node("div", null, "sis-head");
        const close = button("×", () => closePanel?.(), "sis-icon");
        close.title = "关闭图片瘦身侧栏";
        close.setAttribute("aria-label", close.title);
        head.append(node("strong", "图片瘦身"), close);

        const tabs = node("div", null, "sis-tabs");
        for (const [key, label] of [["task", "当前任务"], ["history", "任务历史"]]) {
          const toggle = button(label, () => {
            tab = key;
            page = 0;
            draw();
            if (key === "history") void refresh();
          });
          toggle.setAttribute("aria-pressed", String(key === tab));
          tabs.append(toggle);
        }
        const body = node("div", null, "sis-body");
        if (errorText) {
          const error = node("div", errorText, "sis-status");
          error.setAttribute("role", "alert");
          body.append(error);
        }
        if (tab === "task") {
          if (current) drawJob(body, current);
          else if (pending) {
            const starting = node("div", "正在连接本地后台…", "sis-status sis-working");
            starting.setAttribute("role", "status");
            body.append(starting);
          } else {
            body.append(node("div", target ? truncate(target.title || target.id) : "尚未选择本地会话", "sis-clip"));
          }
          const actions = node("div", null, "sis-actions");
          if (current?.status === "preview") {
            const deferred = current.result?.deferred === true || current.result?.canDefer === true;
            const execute = button(
              deferred ? "排队并在下次启动前执行" : "确认瘦身",
              () => void start(deferred ? "defer" : "run"),
              "sis-primary",
            );
            execute.disabled = isBusy();
            const cancel = button(deferred ? "暂不排队" : "取消预览", () => {
              current = null;
              autoRun = false;
              draw();
            });
            cancel.disabled = isBusy();
            actions.append(execute, cancel);
          } else if (current?.status === "waiting") {
            actions.append(button("取消排队", () => void cancelDeferred(), "sis-primary"));
          } else if (!isBusy()) {
            actions.append(button("扫描当前会话", () => {
              const selection = currentTarget();
              if (selection) void scan(selection);
              else showMissingTarget();
            }, "sis-primary"));
            if (target && current?.status === "failed") {
              actions.append(button("重试此会话", () => void scan(target)));
            }
          } else {
            actions.append(node("div", "关闭侧栏后可从任务历史查看结果。", "sis-caption"));
          }
          body.append(actions);
          if (current?.result) drawImages(body, current.result.images, current.status === "preview");
        } else if (!history.length) {
          body.append(node("div", loadingHistory && !historyLoaded ? "正在读取任务历史…" : "暂无任务记录", "sis-caption"));
        } else {
          const list = node("div", null, "sis-list");
          if (!selected || !history.some(({ id }) => id === selected)) selected = history[0].id;
          for (const job of history) {
            const entry = button("", () => { selected = job.id; page = 0; draw(); }, "sis-job");
            entry.setAttribute("aria-pressed", String(job.id === selected));
            entry.append(
              node("span", truncate(job.title || job.threadId), "sis-clip"),
              node("span", `${labels[job.status]} · ${time(job.startedAt)}`, "sis-clip sis-muted"),
            );
            list.append(entry);
          }
          body.append(list);
          const job = history.find(({ id }) => id === selected);
          const actions = node("div", null, "sis-actions");
          const removable = (entry) => !["running", "waiting", "queued", "committing"].includes(entry.status);
          const remove = button("删除选中记录", () => void deleteHistory(job.id));
          remove.disabled = isBusy() || loadingHistory || !removable(job);
          const clear = button("一键清空历史", () => void deleteHistory());
          clear.disabled = isBusy() || loadingHistory || !history.some(removable);
          clear.title = "清除已结束的任务记录，保留排队中的任务";
          actions.append(remove, clear);
          body.append(actions);
          drawJob(body, job);
          drawImages(body, job.result?.images);
        }
        root.append(head, tabs, body);
        container.replaceChildren(root);
        body.scrollTop = scrollTop;
        const historyList = body.querySelector(".sis-list");
        if (historyList) historyList.scrollTop = historyScroll;
      }

      function receive(job) {
        if (!job || (current?.id === job.id && current.status === job.status && current.status !== "running")) return;
        refreshVersion += 1;
        current = job;
        target = { id: job.threadId, title: job.title };
        errorText = "";
        if (job.status !== "running" && job.status !== "preview") {
          history = [job, ...history.filter(({ id }) => id !== job.id)].slice(0, 30);
          if (!notified.has(job.id)) {
            notified.add(job.id);
            const summary = job.status === "done"
              ? `图片瘦身完成，节省 ${bytes(Math.max(0, job.result.beforeBytes - job.result.afterBytes))}`
              : job.status === "waiting"
                ? "已排队；完全退出 Codex 后再通过 Codex++ 启动即可执行"
                : `图片瘦身 · ${labels[job.status]}${job.message ? `：${job.message}` : ""}`;
            ctx.toast(summary, {
              type: job.status === "done" ? "success" : ["noop", "waiting", "cancelled"].includes(job.status) ? "info" : "warn",
            });
          }
        }
        draw();
        watchStatus();
        if (job.status === "preview" && autoRun) {
          autoRun = false;
          if (!pending) void start(job.result?.deferred === true || job.result?.canDefer === true ? "defer" : "run");
          else autoRun = true;
        }
      }

      ctx.backend.on("jobChanged", receive);

      function watchStatus() {
        stopStatusCheck?.();
        stopStatusCheck = null;
        if (current?.status !== "running") return;
        const id = current.id;
        stopStatusCheck = ctx.setTimeout(async () => {
          if (current?.id !== id || current.status !== "running") return;
          try {
            const job = await ctx.backend.call("getJob", { id });
            if (current?.id !== id || current.status !== "running") return;
            if (job) receive(job);
            else {
              current = { ...current, status: "interrupted", message: "后台已重启，任务结果需要重新确认。" };
              draw();
              void refresh();
            }
          } catch (error) {
            if (current?.id !== id || current.status !== "running") return;
            errorText = `暂时无法读取任务状态。${shortError(error)}`;
            draw();
            watchStatus();
          }
        }, 4000);
      }

      async function refresh() {
        if (loadingHistory || pending) return;
        loadingHistory = true;
        const version = refreshVersion;
        draw();
        try {
          const snapshot = await ctx.backend.call("listJobs");
          if (version === refreshVersion) {
            history = snapshot.history;
            if (snapshot.active) receive(snapshot.active);
            else if (!current && !pending) current = history[0] ?? null;
            else if (current?.status === "running") {
              const finished = [snapshot.latest, ...history].find((job) => job?.id === current.id);
              if (finished) receive(finished);
            }
          } else {
            const ids = new Set(history.map(({ id }) => id));
            history = [...history, ...snapshot.history.filter(({ id }) => !ids.has(id))].slice(0, 30);
          }
          historyLoaded = true;
        } catch (error) {
          if (!isBusy()) errorText = shortError(error);
        } finally {
          loadingHistory = false;
          draw();
        }
      }

      async function start(mode) {
        if (isBusy() || !target) return;
        const selection = target;
        const expectedVersion = mode === "run" ? current?.result?.version : undefined;
        if (mode === "run" && !expectedVersion) {
          errorText = "预览缺少会话版本信息，未执行任何写入。请重新扫描；若会话仍被锁定，请选择延迟排队。";
          ctx.toast(errorText, { type: "warn" });
          draw();
          return;
        }
        pending = true;
        errorText = "";
        page = 0;
        draw();
        const version = refreshVersion;
        try {
          const job = await ctx.backend.call("startJob", {
            mode, threadId: selection.id, title: selection.title,
            options: previewOptions, expectedVersion,
          });
          if (version === refreshVersion) current = job;
        } catch (error) {
          errorText = shortError(error);
          autoRun = false;
          ctx.toast(errorText, { type: "warn" });
          ctx.fail(error);
        } finally {
          pending = false;
          draw();
          watchStatus();
          if (mode === "scan" && current?.status === "preview" && autoRun) {
            autoRun = false;
            void start(
              current.result?.deferred === true || current.result?.canDefer === true
                ? "defer"
                : "run",
            );
          }
        }
      }

      async function cancelDeferred() {
        if (pending || current?.status !== "waiting") return;
        pending = true;
        draw();
        try {
          const job = await ctx.backend.call("cancelDeferred", { id: current.id });
          receive(job);
        } catch (error) {
          errorText = shortError(error);
          ctx.toast(errorText, { type: "warn" });
          ctx.fail(error);
        } finally {
          pending = false;
          draw();
        }
      }

      async function deleteHistory(id) {
        if (isBusy() || loadingHistory) return;
        pending = true;
        errorText = "";
        refreshVersion += 1;
        draw();
        try {
          const result = await ctx.backend.call("deleteHistory", id === undefined ? {} : { id });
          refreshVersion += 1;
          history = result.history;
          if (result.deletedIds.includes(current?.id)) current = null;
          selected = history.some((job) => job.id === selected) ? selected : history[0]?.id;
          page = 0;
          ctx.toast(result.deletedIds.length ? `已删除 ${result.deletedIds.length} 条任务记录` : "没有可删除的任务记录", { type: "info" });
        } catch (error) {
          errorText = shortError(error);
          ctx.toast(errorText, { type: "warn" });
        } finally {
          pending = false;
          draw();
        }
      }

      function scan(selection) {
        if (isBusy()) return;
        tab = "task";
        target = selection;
        current = null;
        previewOptions = options();
        autoRun = ctx.config.confirmBeforeRun === false;
        return start("scan");
      }

      function showMissingTarget() {
        if (isBusy()) return;
        current = null;
        target = null;
        autoRun = false;
        errorText = "无法确认当前本地会话。请从会话列表的「更多操作」选择图片瘦身。";
        draw();
      }

      const panel = ctx.registerSidePanel({
        title: "图片瘦身",
        icon: lightning,
        width: 390,
        render({ container: nextContainer, close }) {
          container = nextContainer;
          closePanel = close || (() => panel.close());
          draw();
          void refresh();
        },
      });

      ctx.registerComposerAction({
        label: "图片瘦身",
        icon: lightning,
        onActivate({ close } = {}) {
          close?.();
          panel.open();
          tab = "task";
          if (isBusy()) { draw(); return; }
          const selection = currentTarget();
          if (selection && (current?.threadId === selection.id || current?.requestedThreadId === selection.id)) {
            draw();
          } else if (selection) void scan(selection);
          else showMissingTarget();
        },
      });

      ctx.registerRowAction({
        label: "图片瘦身",
        icon: lightning,
        async onActivate({ session_id, title, resolve, close } = {}) {
          close?.();
          panel.open();
          if (isBusy()) return;
          const id = session_id || (resolve ? await Promise.resolve().then(resolve).catch(() => null) : null);
          if (typeof id !== "string" || !id) { showMissingTarget(); return; }
          void scan({ id: id.replace(/^local:/, ""), title: truncate(title) });
        },
      });
    },
  });
})();
