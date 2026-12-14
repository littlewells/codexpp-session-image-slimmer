(() => {
  const extensionId = "session-image-slimmer";
  const lightning = `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.6 1.2 4.5 13.1h6.1l-1 9.7 9.9-13h-6.1l1.2-8.6Z" fill="#ffd43b" stroke="#d62828" stroke-width="1.25" stroke-linejoin="round"/></svg>`;
  const labels = {
    running: "运行中", preview: "等待确认", done: "瘦身完成",
    waiting: "已排队", noop: "无需瘦身", failed: "任务未完成",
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
      let tab = "task";
      let target;
      let visibleThread;
      let current;
      let backgroundJob;
      let history = [];
      let selected;
      let page = 0;
      let pending = false;
      let errorText = "";
      let loadingHistory = false;
      let historyLoaded = false;
      let previewOptions;
      let autoRun = false;
      let panelTheme = "system";
      try { panelTheme = localStorage.getItem("sis-theme") || "system"; } catch {}
      let refreshVersion = 0;
      let stopStatusCheck;
      let themeButton;
      let themeHeader;
      const launch = node("button", null, "sis-launch");
      const notified = new Set();

      ctx.effect(() => {
        const style = node("style");
        style.id = "codex-plus-ext-session-image-slimmer-style";
        style.textContent = `
          [data-codex-plus-side-panel-toggles] button[data-codex-plus-ext="user:${extensionId}"]{display:none!important}
          .sis-titlebar{position:fixed;z-index:41;-webkit-app-region:no-drag}
          .sis-launch{display:flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:6px;background:transparent;cursor:pointer;-webkit-app-region:no-drag}
          .sis-launch:hover{background:var(--color-secondary-ghost-hover,#8882)}
          .sis-launch:focus-visible{outline:2px solid #5298dc}
          .sis-panel{box-sizing:border-box;display:flex;flex-direction:column;min-width:0;height:100%;min-height:0;padding:12px 14px;color:var(--codex-plus-text,inherit);font:inherit}
          .sis-panel *{box-sizing:border-box;letter-spacing:0}
          .sis-panel{font-size:13px;line-height:1.55;--line:var(--codex-plus-border,#8884);--accent:light-dark(#175eb4,#85bcff)}
          .sis-panel[data-theme=light]{color:#202124;background:#fff;color-scheme:light;--line:#d9dce1;--accent:#175eb4;--codex-plus-border:#d9dce1;--codex-plus-bg-elevated:#f0f2f5}
          .sis-panel[data-theme=dark]{color:#edeff3;background:#191a1d;color-scheme:dark;--line:#383b40;--accent:#85bcff;--codex-plus-border:#383b40;--codex-plus-bg-elevated:#252930}
          .sis-theme-toggle{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;margin-left:8px;padding:0;border:1px solid var(--codex-plus-border,#8885);border-radius:6px;background:transparent;color:inherit;vertical-align:middle;cursor:pointer}
          .sis-native-header[data-sis-theme=light]{background:#fff!important;color:#202124!important;border-bottom:1px solid #d9dce1}
          .sis-native-header[data-sis-theme=dark]{background:#191a1d!important;color:#edeff3!important;border-bottom:1px solid #383b40}
          .sis-theme-toggle:hover{background:var(--codex-plus-bg-elevated,#8882)}
          .sis-session-label{font-size:11px;font-weight:600;opacity:.65}
          .sis-tabs,.sis-actions,.sis-row-head,.sis-pager{display:flex;align-items:center;gap:8px;min-width:0}
          .sis-row-head,.sis-pager{justify-content:space-between}
          .sis-tabs{border-bottom:1px solid var(--line);gap:20px}
          .sis-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:16px 3px 0;overflow-wrap:anywhere}
          .sis-body > *{margin:0 0 10px}
          .sis-control,.sis-job{appearance:none;color:inherit;font:inherit;cursor:pointer;border:1px solid var(--codex-plus-border,#8885);border-radius:6px;background:transparent;padding:6px 9px;min-height:28px}
          .sis-control:hover,button.sis-job:hover,.sis-control[aria-pressed=true]{background:var(--codex-plus-bg-elevated,#8882)}
          div.sis-job{cursor:default;grid-template-columns:minmax(0,1fr)}
          .sis-control:focus-visible,.sis-job:focus-visible{outline:2px solid #5298dc;outline-offset:1px}
          .sis-control:disabled{opacity:.5;cursor:default}
          .sis-primary{background:#2a69a8;color:#fff;border-color:#2a69a8}
          .sis-primary:not(:disabled):hover{background:#245b91}
          .sis-tabs .sis-control{border:0;border-bottom:2px solid transparent;border-radius:0;padding:5px 1px 10px;opacity:.7;font-weight:600}
          .sis-tabs .sis-control[aria-pressed=true]{border-color:var(--accent);background:transparent;opacity:1;color:var(--accent)}
          .sis-title{font-size:19px;line-height:1.4;font-weight:650;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
          .sis-state{display:inline-flex;align-items:center;gap:6px;color:var(--accent);font-weight:600}
          .sis-state:before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
          .sis-state[data-status=done]{color:light-dark(#08734b,#64d9ae)}
          .sis-state[data-status=failed],.sis-state[data-status=interrupted]{color:light-dark(#b83327,#ff9589)}
          .sis-state[data-status=waiting],.sis-state[data-status=preview]{color:light-dark(#905800,#f5bd61)}
          .sis-row-head{flex-wrap:wrap}
          .sis-metric{font-size:21px;font-weight:650;line-height:1.4;font-variant-numeric:tabular-nums}
          .sis-meter{height:5px;border-radius:3px;background:var(--line);overflow:hidden}
          .sis-meter span{display:block;height:100%;background:var(--accent)}
          .sis-actions .sis-primary{flex:1;font-weight:600}
          .sis-actions .sis-control{min-height:36px}
          .sis-row-head .sis-control{font-size:12px;padding:3px 7px}
          .sis-clip{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
          .sis-caption,.sis-muted{font-size:12px;opacity:.82;overflow-wrap:anywhere}
          .sis-summary{font-size:14px;font-weight:600;overflow-wrap:anywhere}
          .sis-actions{flex-wrap:wrap}
          .sis-status{padding:8px 0;overflow-wrap:anywhere}
          .sis-status > *+*{margin-top:9px}
          .sis-list{display:grid;grid-template-columns:minmax(0,1fr)}
          .sis-item{min-width:0;border-bottom:1px solid var(--line)}
          .sis-item>.sis-actions{margin:6px 0 12px}
          .sis-entry{display:flex;align-items:center;gap:8px;min-width:0}
          .sis-job{display:grid;grid-template-columns:minmax(0,1fr) 14px;align-items:center;gap:5px 10px;flex:1;min-width:0;text-align:left;padding:12px 4px;border:0}
          .sis-delete{display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;padding:0;border:0;border-radius:5px;background:transparent;color:inherit;opacity:.65;cursor:pointer}
          .sis-delete:hover:not(:disabled){background:var(--codex-plus-bg-elevated,#8882);opacity:1}
          .sis-delete:disabled{opacity:.3;cursor:default}
          .sis-delete:focus-visible,.sis-theme-toggle:focus-visible{outline:2px solid #5298dc;outline-offset:1px}
          .sis-job .sis-clip{font-weight:600;font-size:14px}
          .sis-job .sis-row-head{grid-column:1;justify-content:flex-start;font-size:12px}
          button.sis-job:after{content:"";grid-column:2;grid-row:1/3;width:7px;height:7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);opacity:.7}
          .sis-job[aria-expanded=true]:after{transform:rotate(225deg)}
          .sis-detail{padding:0 4px 12px;min-width:0}
          .sis-detail>.sis-summary,.sis-actions+.sis-summary{margin-top:20px}
          .sis-image{padding:7px 0;border-top:1px solid var(--codex-plus-border,#8885);overflow-wrap:anywhere}
          .sis-image > div + div{margin-top:3px}
          .sis-pager{margin-top:8px}
          @media(prefers-reduced-motion:no-preference){.sis-working{animation:sis-pulse 1.4s ease-in-out infinite}@keyframes sis-pulse{50%{opacity:.55}}}
        `;
        document.head.append(style);
        return () => style.remove();
      });
      ctx.effect(() => () => {
        themeButton?.remove();
        themeHeader?.classList.remove("sis-native-header");
        themeHeader?.removeAttribute("data-sis-theme");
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

      const isBusy = () => pending || !!backgroundJob || current?.status === "running";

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

      function stateLine(job) {
        const row = node("span", null, "sis-row-head");
        const deferred = job.status === "preview" && (job.result?.deferred || job.result?.canDefer);
        const waiting = job.status === "waiting" && job.checkedAt;
        const state = node("span", deferred ? "等待排队确认" : waiting ? "等待写回" : labels[job.status], "sis-state");
        state.dataset.status = job.status;
        if (job.status === "waiting") state.dataset.sisWaiting = job.id;
        row.append(state, node("span", time(job.startedAt), "sis-muted"));
        return row;
      }

      function drawJob(body, job, historyDetail = false) {
        const status = node("div", null, "sis-status");
        status.setAttribute("role", job.status === "failed" ? "alert" : "status");
        if (!historyDetail) status.append(stateLine(job));
        if (job.status === "waiting") {
          if (!historyDetail) body.append(status);
          return;
        }
        if (job.status === "running") status.append(node("div", phases[job.phase], "sis-caption"));
        if (job.message && !(job.status === "done" && job.message.startsWith("已排队"))) status.append(node("div", job.message, "sis-caption"));
        if (job.historyWarning) status.append(node("div", job.historyWarning, "sis-caption"));
        const result = job.result;
        if (result) {
          if (result.deferred === true || (result.canDefer && !result.version)) {
            status.append(node("div", result.message || "当前会话仍由 Codex 加载。确认后会将任务排入下次启动前处理。", "sis-caption"));
            body.append(status);
            return;
          }
          if (result.afterBytes == null) {
            status.append(node("div", `会话大小 ${bytes(result.beforeBytes)}`, "sis-summary"));
          } else {
            const saved = Math.max(0, result.beforeBytes - result.afterBytes);
            const ratio = result.beforeBytes ? saved / result.beforeBytes : 0;
            const meter = node("div", null, "sis-meter");
            const fill = node("span");
            fill.style.width = `${ratio * 100}%`;
            meter.append(fill);
            status.append(node("div", `节省 ${bytes(saved)}`, "sis-metric"), meter,
              node("div", `${bytes(result.beforeBytes)} → ${bytes(result.afterBytes)} · 减少 ${Math.round(ratio * 100)}%`, "sis-muted"));
          }
          const counts = job.status === "preview"
            ? `预计压缩 ${Number(result.imagesToCompress ?? 0)} 张 · 占位 ${(result.toolImagesToOmit ?? 0) + (result.userImagesToOmit ?? 0)} 张`
            : `压缩 ${(result.toolImagesCompressed ?? 0) + (result.userImagesCompressed ?? 0)} 张 · 占位 ${(result.toolImagesOmitted ?? 0) + (result.userImagesOmitted ?? 0)} 张`;
          status.append(node("div", counts, "sis-caption"));
          if (result.message) status.append(node("div", result.message, "sis-caption"));
          if (result.failedCount) status.append(node("div", `${result.failedCount} 张解码失败，保持原样。`, "sis-caption"));
          if (result.skippedSmallImages) status.append(node("div", `跳过小图 ${result.skippedSmallImages} 张。`, "sis-caption"));
          if (job.status === "done") status.append(node("div", "重新打开会话后可读取优化结果。", "sis-caption"));
        }
        body.append(status);
      }

      function updateLaunchTitle() {
        const queued = history.filter(job => job.status === "waiting" &&
          job.id !== backgroundJob?.id && !(current?.status === "running" && current.id === job.id));
        const checked = queued.map(job => job.checkedAt).filter(Boolean).sort().at(-1);
        launch.title = "图片瘦身" + (queued.length ? ` · ${queued.length} 个排队` : "") +
          (checked ? ` · 最近检查 ${new Date(checked).toLocaleTimeString()}` : "");
      }

      function draw() {
        updateLaunchTitle();
        if (!container?.isConnected) return;
        const oldBody = container.querySelector(".sis-body");
        const scrollTop = oldBody?.scrollTop ?? 0;
        const root = node("section", null, "sis-panel");
        root.dataset.theme = panelTheme === "system" ? "system" : panelTheme;
        root.setAttribute("aria-label", "图片瘦身");

        const tabs = node("div", null, "sis-tabs");
        for (const [key, label] of [["task", "当前任务"], ["history", "任务历史"]]) {
          const toggle = button(label, () => {
            if (tab === key) return;
            tab = key;
            selected = null;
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
          if (target || current) {
            body.append(node("div", "会话名称：", "sis-session-label"));
            const title = node("div", truncate(current?.title || target?.title || target?.id || current?.threadId), "sis-title");
            title.title = title.textContent;
            body.append(title);
          }
          if (current) drawJob(body, current);
          else if (pending) {
            const starting = node("div", "正在连接本地后台…", "sis-status sis-working");
            starting.setAttribute("role", "status");
            body.append(starting);
          } else if (!target) {
            body.append(node("div", "尚未选择本地会话", "sis-clip"));
          }
          const actions = node("div", null, "sis-actions");
          if (current?.status === "preview") {
            const deferred = current.result?.deferred === true || current.result?.canDefer === true;
            const execute = button(
              deferred ? "排队，解锁后执行" : "确认瘦身",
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
            if (deferred && current.result.version) {
              const retry = button("立即执行", () => void start("run"));
              retry.disabled = isBusy();
              actions.prepend(retry);
            }
          } else if (current?.status === "waiting") {
            body.append(node("div", current.expectedVersion ? "仅处理确认时的版本，会话变化后需重新扫描。" : "按排队时的设置处理此会话的最新记录。", "sis-caption"));
            queueButtons(actions, current);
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
          const removable = (entry) => !["running", "waiting", "queued", "committing"].includes(entry.status);
          const actions = node("div", null, "sis-row-head");
          const clear = button("一键清空历史", () => void deleteHistory());
          clear.disabled = isBusy() || loadingHistory || !history.some(removable);
          clear.title = "清除已结束的任务记录，保留排队中的任务";
          actions.append(node("span", `共 ${history.length} 条记录`, "sis-muted"), clear);
          body.append(actions);
          for (const job of history) {
            const item = node("div", null, "sis-item");
            const expanded = job.id === selected;
            const row = node("div", null, "sis-entry");
            const remove = node("button", null, "sis-delete");
            remove.type = "button";
            remove.title = "删除此任务记录";
            remove.setAttribute("aria-label", `删除任务记录：${truncate(job.title || job.threadId)}`);
            remove.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2m3 0-.9 14H5.9L5 6"/><path d="M10 11v5m4-5v5"/></svg>';
            remove.disabled = isBusy() || loadingHistory || !removable(job);
            remove.onclick = () => void deleteHistory(job.id);
            const entry = job.status === "waiting" ? node("div", null, "sis-job") : button("", () => {
              selected = expanded ? null : job.id;
              page = 0;
              draw();
              container.querySelectorAll(".sis-job")[history.indexOf(job)]?.focus();
            }, "sis-job");
            if (job.status !== "waiting") entry.setAttribute("aria-expanded", String(expanded));
            entry.title = truncate(job.title || job.threadId);
            const running = backgroundJob?.id === job.id ? backgroundJob :
              job.id === current?.id && current.status === "running" ? current : null;
            entry.append(node("span", entry.title, "sis-clip"), stateLine(running || job));
            if (job.status !== "waiting") row.append(remove);
            row.append(entry);
            item.append(row);
            if (job.status === "waiting") {
              if (running) item.append(node("div", phases[running.phase], "sis-caption"));
              if (!running) {
                const controls = node("div", null, "sis-actions");
                queueButtons(controls, job);
                item.append(controls);
              }
            }
            if (expanded && job.status !== "waiting") {
              const detail = node("div", null, "sis-detail");
              drawJob(detail, job, true);
              drawImages(detail, job.result?.images);
              item.append(detail);
            }
            list.append(item);
          }
          body.append(list);
        }
        root.append(tabs, body);
        container.replaceChildren(root);
        body.dataset.tab = tab;
        if (oldBody?.dataset.tab === tab) body.scrollTop = scrollTop;
      }

      function receive(job) {
        if (!job || (current?.id === job.id && current.status === job.status && !["running","waiting"].includes(job.status))) return;
        refreshVersion += 1;
        if (job.background) {
          backgroundJob = job.status === "running" ? job : null;
          if (job.status !== "running") notified.delete(job.id);
        }
        if (!job.background || current?.id === job.id) {
          current = job;
          target = { id: job.threadId, title: job.title };
          errorText = "";
        }
        if (job.status !== "running" && job.status !== "preview") {
          history = [job, ...history.filter(({ id }) => id !== job.id)];
          if (!notified.has(job.id)) {
            notified.add(job.id);
            const summary = job.status === "done"
              ? `图片瘦身完成，节省 ${bytes(Math.max(0, job.result.beforeBytes - job.result.afterBytes))}`
              : job.status === "waiting"
                ? job.preparedCount ? `已准备 ${job.preparedCount} 张图片，解锁后自动写回` :
                  job.lastAttemptAt ? job.message : "已排队，释放写入锁后自动执行"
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
      const lockMessage = value => `${new Date(value).toLocaleTimeString()} 检查：写入锁被占用。`;
      ctx.backend.on("lockChecked", ({ids, checkedAt}) => {
        const busy = new Set(ids);
        for (const job of [current, ...history]) {
          if (job?.status === "waiting" && busy.has(job.id)) job.checkedAt = checkedAt;
        }
        updateLaunchTitle();
        if (!container?.isConnected) return;
        for (const el of container.querySelectorAll("[data-sis-waiting]")) {
          if (!busy.has(el.dataset.sisWaiting)) continue;
          el.textContent = el.dataset.status === "waiting" ? "等待写回" : lockMessage(checkedAt);
        }
      });
      ctx.backend.on("retryError", message => {
        errorText = `自动重试检查失败：${message}`;
        draw();
      });

      function watchStatus() {
        stopStatusCheck?.();
        stopStatusCheck = null;
        const running = backgroundJob || current;
        if (running?.status !== "running") return;
        const id = running.id;
        const stillRunning = () => (backgroundJob || current)?.id === id && (backgroundJob || current).status === "running";
        stopStatusCheck = ctx.setTimeout(async () => {
          if (!stillRunning()) return;
          try {
            const job = await ctx.backend.call("getJob", { id });
            if (!stillRunning()) return;
            if (job) receive(job);
            else {
              backgroundJob = null;
              if (current?.id === id) current = { ...current, status: "interrupted", message: "后台已重启，任务结果需要重新确认。" };
              draw();
              void refresh();
            }
          } catch (error) {
            if (!stillRunning()) return;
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
            if (snapshot.active) {
              if (snapshot.active.background) history.unshift(snapshot.active);
              receive(snapshot.active);
            }
            else if (backgroundJob) {
              const finished = history.find(row => row.id === backgroundJob.id);
              backgroundJob = null;
              if (finished) receive({ ...finished, background: true });
            }
            else if (!current && !pending && target) current = waitingFor(target.id);
            else if (current?.status === "waiting") current = history.find(job => job.id === current.id);
            else if (current?.status === "running") {
              const finished = [snapshot.latest, ...history].find((job) => job?.id === current.id);
              if (finished) receive(finished);
            }
          } else {
            const ids = new Set(history.map(({ id }) => id));
            history = [...history, ...snapshot.history.filter(({ id }) => !ids.has(id))];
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
            waitForWrite: mode === "run" && current?.result?.canDefer === true,
          });
          if (version === refreshVersion) {
            current = job;
            if (job.status === "waiting") {
              autoRun = false;
              target = { id: job.threadId, title: job.title };
            }
          }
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

      function queueButtons(controls, job) {
        const hint = node("div", null, "sis-caption");
        if (job.expectedVersion && tab === "history") hint.append(node("div", "仅处理已确认的预览版本。"));
        if (job.preparedCount) hint.append(node("div", `已准备 ${job.preparedCount} 张图片，尚未写回。`));
        const status = node("div", job.checkedAt ? lockMessage(job.checkedAt) :
          job.lastAttemptAt && job.message && !job.message.startsWith("Codex 仍加载") ? `上次尝试：${job.message}` : "");
        status.dataset.sisWaiting = job.id;
        hint.append(status);
        hint.append(node("div", job.retryOnUnlock
          ? "每 5 分钟自动检查，解锁后写回。"
          : "点立即执行后若仍被占用，将在解锁后自动重试。"));
        hint.style.flexBasis = "100%";
        controls.append(hint);
        controls.append(button("立即执行", () => void manageQueue("runDeferred", job.id), "sis-primary"),
          button("取消排队", () => void manageQueue("cancelDeferred", job.id)));
        for (const control of controls.querySelectorAll("button")) control.disabled = isBusy() || loadingHistory;
      }

      async function manageQueue(method, id) {
        if (isBusy() || loadingHistory) return;
        notified.delete(id);
        errorText = "";
        const version = refreshVersion;
        pending = true;
        draw();
        try {
          const job = await ctx.backend.call(method, { id });
          if (version === refreshVersion) receive(job);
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
          if (!history.some((job) => job.id === selected)) selected = null;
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
        visibleThread = currentTarget()?.id;
        tab = "task";
        target = selection;
        current = null;
        previewOptions = options();
        autoRun = ctx.config.confirmBeforeRun === false;
        return start("scan");
      }

      const waitingFor = id => history.find(job => job.status === "waiting" &&
        (job.threadId === id || job.requestedThreadId === id));

      // 页面刷新或拓展重载会停止后台；恢复队列不应依赖用户再次打开面板。
      void refresh();

      function followThread() {
        if (isBusy() || !container?.isConnected) return;
        const selection = currentTarget();
        if (!selection || selection.id === visibleThread) return;
        const previous = waitingFor(visibleThread);
        if (visibleThread && previous?.retryOnUnlock) {
          ctx.setTimeout(() => {
            void ctx.backend.call("wakeQueue", {threadId:previous.threadId}).catch(error => ctx.fail(error));
          }, 750);
        }
        visibleThread = selection.id;
        target = selection;
        autoRun = false;
        errorText = "";
        page = 0;
        current = waitingFor(selection.id);
        draw();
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
        render({ container: nextContainer }) {
          container = nextContainer;
          followThread();
          installThemeButton();
          draw();
          void refresh();
        },
      });

      function installThemeButton() {
        if (themeButton?.isConnected) return;
        let scope = container;
        for (let depth = 0; depth < 5 && scope; depth++, scope = scope.parentElement) {
          const title = [...scope.querySelectorAll("h1,h2,[role=heading],div,span")]
            .find((element) => element !== container && !container.contains(element) &&
              element.textContent.trim() === "图片瘦身" && element.getClientRects().length);
          if (!title) continue;
          themeButton = node("button", null, "sis-theme-toggle");
          themeButton.type = "button";
          const updateThemeButton = () => {
            const dark = panelTheme === "dark" ||
              (panelTheme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
            themeHeader = themeButton.parentElement;
            themeHeader.classList.add("sis-native-header");
            if (panelTheme === "system") themeHeader.removeAttribute("data-sis-theme");
            else themeHeader.dataset.sisTheme = panelTheme;
            themeButton.title = dark ? "切换到浅色主题" : "切换到深色主题";
            themeButton.setAttribute("aria-label", themeButton.title);
            themeButton.innerHTML = dark
              ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>'
              : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/></svg>';
          };
          themeButton.onclick = () => {
            panelTheme = panelTheme === "dark" ? "light" : "dark";
            try { localStorage.setItem("sis-theme", panelTheme); } catch {}
            if (container?.isConnected) draw();
            updateThemeButton();
          };
          title.after(themeButton);
          updateThemeButton();
          return;
        }
      }

      ctx.effect(() => {
        launch.type = "button";
        launch.title = "图片瘦身";
        launch.setAttribute("aria-label", launch.title);
        launch.innerHTML = lightning;
        launch.onclick = () => {
          panel.open();
          tab = "task";
          if (isBusy()) { draw(); return; }
          const selection = currentTarget();
          if (selection && (current?.threadId === selection.id || current?.requestedThreadId === selection.id)) {
            draw();
          } else if (selection) void scan(selection);
          else showMissingTarget();
        };
        // Keep the button static so the Token extension's fixed-button scan won't chase it.
        const host = node("div", null, "sis-titlebar");
        host.append(launch);
        const size = 30, gap = 8;
        let frame = 0;
        const observed = new Set();
        const schedule = () => {
          if (!frame) frame = requestAnimationFrame(place);
        };
        const observer = new ResizeObserver(schedule);
        function place() {
          frame = 0;
          followThread();
          const menu = document.querySelector('[role="menubar"]');
          const bar = menu?.parentElement;
          const token = document.getElementById("codex-daily-token-usage");
          const targets = new Set([menu, bar, token].filter(Boolean));
          for (const item of observed) {
            if (!targets.has(item)) { observer.unobserve(item); observed.delete(item); }
          }
          for (const item of targets) {
            if (!observed.has(item)) { observer.observe(item); observed.add(item); }
          }
          const bounds = bar?.getBoundingClientRect();
          const usage = token?.getBoundingClientRect();
          const hasBar = bounds && bounds.top <= 4 && bounds.height >= size && bounds.height <= 64;
          const hasToken = usage?.width && usage.height && usage.top >= 0 && usage.top < 10 &&
            getComputedStyle(token).visibility !== "hidden";
          if (!hasBar && !hasToken) return host.remove();
          const row = hasBar ? bounds : usage;
          const top = Math.max(0, Math.round(row.top + (row.height - size) / 2));
          const min = (hasBar ? menu.getBoundingClientRect().right : 0) + gap;
          const reserved = hasBar ? parseFloat(getComputedStyle(bar).paddingRight) : 0;
          const right = innerWidth - Math.max(132, reserved);
          let left = Math.floor(Math.min(right, hasToken ? usage.left - gap : right) - size);
          // Check only the proposed title-bar area, including overlays outside the native bar.
          while (left >= min) {
            let next = left;
            for (const y of [top + 2, top + size / 2, top + size - 2]) {
              for (let x = left - 4; x <= left + size + 4; x += 3) {
                for (const el of document.elementsFromPoint(x, y)) {
                  if (el === bar || el.contains(bar) || host.contains(el)) continue;
                  const rect = el.getBoundingClientRect();
                  if (rect.height > 64 || rect.width >= innerWidth * 0.9) continue;
                  next = Math.min(next, Math.floor(rect.left - size - gap));
                }
                if (next < left) break;
              }
            }
            if (next === left) break;
            left = next;
          }
          if (left < min) return host.remove();
          if (host.style.left !== `${left}px`) host.style.left = `${left}px`;
          if (host.style.top !== `${top}px`) host.style.top = `${top}px`;
          if (!host.isConnected) document.body.append(host);
        }
        ctx.onScan(schedule);
        ctx.listen(window, "resize", schedule);
        schedule();
        return () => {
          cancelAnimationFrame(frame);
          observer.disconnect();
          host.remove();
        };
      });

      ctx.registerRowAction({
        label: "图片瘦身",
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
