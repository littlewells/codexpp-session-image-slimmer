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
      let panelTheme = "system";
      try { panelTheme = localStorage.getItem("sis-theme") || "system"; } catch {}
      let refreshVersion = 0;
      let stopStatusCheck;
      let themeButton;
      let themePanel;
      const darkTheme = () => panelTheme === "dark" || (panelTheme === "system" &&
        (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark");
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
          [data-sis-theme=light]{--sis-bg:#fff;--sis-text:#202124;--sis-line:#d9dce1;--sis-hover:#e9eff8;--sis-tint:#f0f5ff;--sis-action:#174f9f;color-scheme:light}
          [data-sis-theme=dark]{--sis-bg:#191a1d;--sis-text:#edeff3;--sis-line:#41454e;--sis-hover:#333c4b;--sis-tint:#252e3b;--sis-action:#b4d5ff;color-scheme:dark}
          [data-sis-theme], [data-sis-theme]>.codex-plus-side-panel-header{background:var(--sis-bg)!important;color:var(--sis-text)!important;border-color:var(--sis-line)!important}
          [data-sis-theme] .codex-plus-side-panel-close{color:var(--sis-text)!important;opacity:1!important;flex:none}
          [data-sis-theme] .codex-plus-side-panel-close svg{color:inherit!important}
          [data-sis-theme] .codex-plus-side-panel-close path{stroke:currentColor!important}
          [data-sis-theme] .sis-theme-toggle{display:inline-flex;align-items:center;justify-content:center;flex:none;gap:6px;height:28px;padding:0 9px;border:1px solid var(--sis-line);border-radius:7px;background:var(--sis-tint);color:var(--sis-action);font-family:inherit;font-size:12px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer}
          [data-sis-theme=dark] .sis-theme-toggle svg{color:#ffcf70}
          [data-sis-theme] :is(.sis-theme-toggle,.codex-plus-side-panel-close):hover{background:var(--sis-hover)}
          .sis-session-label{font-size:11px;font-weight:600;opacity:.65}
          .sis-tabs,.sis-actions,.sis-row-head,.sis-pager{display:flex;align-items:center;gap:8px;min-width:0}
          .sis-row-head,.sis-pager{justify-content:space-between}
          .sis-tabs{border-bottom:1px solid var(--line);gap:20px}
          .sis-body{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:16px 3px 0;overflow-wrap:anywhere}
          .sis-body > *{margin:0 0 10px}
          .sis-body:has(>.sis-lock-note){display:flex;flex-direction:column}
          .sis-body:has(>.sis-lock-note)>*{flex-shrink:0}
          .sis-body>.sis-lock-note{margin: auto 0 4px;padding:12px 14px;border:1px solid var(--line);border-radius:8px;background:color-mix(in srgb,var(--accent) 5%,transparent);line-height:1.65;font-size:12px}
          .sis-lock-note strong{display:block;margin-bottom:4px;font-size:13px}
          .sis-lock-note div{opacity:.85}
          .sis-entry .sis-cancel{flex:none;font-size:12px;padding:4px 7px;color:var(--accent)}
          .sis-control,.sis-job{appearance:none;color:inherit;font:inherit;cursor:pointer;border:1px solid var(--codex-plus-border,#8885);border-radius:6px;background:transparent;padding:6px 9px;min-height:28px}
          .sis-control:hover,.sis-job:hover,.sis-control[aria-pressed=true]{background:var(--codex-plus-bg-elevated,#8882)}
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
          .sis-entry{display:flex;align-items:center;gap:8px;min-width:0}
          .sis-job{display:grid;grid-template-columns:minmax(0,1fr) 14px;align-items:center;gap:5px 10px;flex:1;min-width:0;text-align:left;padding:12px 4px;border:0}
          .sis-delete{display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;padding:0;border:0;border-radius:5px;background:transparent;color:inherit;opacity:.65;cursor:pointer}
          .sis-delete:hover:not(:disabled){background:var(--codex-plus-bg-elevated,#8882);opacity:1}
          .sis-delete:disabled{opacity:.3;cursor:default}
          .sis-delete:focus-visible,.sis-theme-toggle:focus-visible{outline:2px solid #5298dc;outline-offset:1px}
          .sis-job .sis-clip{font-weight:600;font-size:14px}
          .sis-job .sis-row-head{grid-column:1;justify-content:flex-start;font-size:12px}
          .sis-job:after{content:"";grid-column:2;grid-row:1/3;width:7px;height:7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);opacity:.7}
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
        themePanel?.removeAttribute("data-sis-theme");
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
      function cancelButton(job, style) {
        const cancel = button("取消排队", () => void cancelDeferred(job.id), style);
        cancel.disabled = isBusy() || loadingHistory;
        cancel.title = `取消排队：${truncate(job.title || job.threadId)}`;
        return cancel;
      }

      function limitHistory(rows) {
        let finished = 0;
        return rows.filter(row => row.status === "waiting" || ++finished <= 30);
      }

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
        const state = node("span", deferred ? "等待排队确认" : labels[job.status], "sis-state");
        state.dataset.status = job.status;
        row.append(state, node("span", time(job.startedAt), "sis-muted"));
        return row;
      }

      function drawJob(body, job, historyDetail = false) {
        const status = node("div", null, "sis-status");
        status.setAttribute("role", job.status === "failed" ? "alert" : "status");
        if (!historyDetail) status.append(stateLine(job));
        if (job.status === "running") status.append(node("div", phases[job.phase], "sis-caption"));
        if (job.message && !(job.status === "done" && job.message.startsWith("已排队"))) status.append(node("div", job.message, "sis-caption"));
        if (job.historyWarning) status.append(node("div", job.historyWarning, "sis-caption"));
        const result = job.result;
        if (result) {
          if (result.deferred === true || result.canDefer === true) {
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
        const root = node("section", null, "sis-panel");
        root.dataset.theme = darkTheme() ? "dark" : "light";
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
            actions.append(cancelButton(current, "sis-primary"));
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
          if (current?.status === "waiting" || (current?.status === "preview" &&
              (current.result?.deferred || current.result?.canDefer))) {
            const note = node("div", null, "sis-lock-note");
            note.setAttribute("role", "note");
            note.append(
              node("strong", "为什么需要重启？"),
              node("div", "对话结束后，Codex 仍可能持有写入锁。为避免同时修改会话文件，请完全退出 Codex，再通过 Codex++ 启动。拓展会在加载前依次处理已解锁的会话。"),
            );
            body.append(note);
          }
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
            const entry = button("", () => {
              selected = expanded ? null : job.id;
              page = 0;
              draw();
              container.querySelectorAll(".sis-job")[history.indexOf(job)]?.focus();
            }, "sis-job");
            entry.setAttribute("aria-expanded", String(expanded));
            entry.title = truncate(job.title || job.threadId);
            entry.append(node("span", entry.title, "sis-clip"), stateLine(job));
            if (job.status === "waiting") row.append(entry, cancelButton(job, "sis-cancel"));
            else row.append(remove, entry);
            item.append(row);
            if (expanded) {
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
        if (!job || (current?.id === job.id && current.status === job.status && current.status !== "running")) return;
        if (job.status === "cancelled" && history.some(row => row.id === job.id && row.status === "cancelled")) return;
        refreshVersion += 1;
        if (job.status !== "cancelled" || current?.id === job.id) {
          current = job;
          target = { id: job.threadId, title: job.title };
          errorText = "";
        }
        if (job.status !== "running" && job.status !== "preview") {
          history = limitHistory([job, ...history.filter(({ id }) => id !== job.id)]);
          const notification = `${job.id}:${job.status}`;
          if (!notified.has(notification)) {
            notified.add(notification);
            const summary = job.status === "done"
              ? `图片瘦身完成，节省 ${bytes(Math.max(0, job.result.beforeBytes - job.result.afterBytes))}`
              : job.status === "cancelled"
                ? `已取消排队：${truncate(job.title || job.threadId, 32)}`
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
            else if (current?.status === "running") {
              const finished = [snapshot.latest, ...history].find((job) => job?.id === current.id);
              if (finished) receive(finished);
            }
          } else {
            const ids = new Set(history.map(({ id }) => id));
            history = limitHistory([...history, ...snapshot.history.filter(({ id }) => !ids.has(id))]);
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
          if (version === refreshVersion) {
            current = job;
            if (job.status === "waiting") {
              autoRun = false;
              history = limitHistory([job, ...history.filter(row => row.id !== job.id)]);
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

      async function cancelDeferred(id) {
        if (isBusy() || loadingHistory) return;
        pending = true;
        errorText = "";
        draw();
        try {
          const job = await ctx.backend.call("cancelDeferred", { id });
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
        render({ container: nextContainer }) {
          container = nextContainer;
          installThemeButton();
          draw();
          void refresh();
        },
      });

      function installThemeButton() {
        const panelRoot = container.closest(".codex-plus-side-panel") || container.parentElement;
        const close = panelRoot?.querySelector(":scope > .codex-plus-side-panel-header .codex-plus-side-panel-close");
        if (!close) return;
        if (themePanel !== panelRoot) {
          themePanel?.removeAttribute("data-sis-theme");
          themePanel = panelRoot;
        }
        if (!themeButton) {
          themeButton = node("button", null, "sis-theme-toggle");
          themeButton.type = "button";
          themeButton.onclick = () => {
            panelTheme = darkTheme() ? "light" : "dark";
            try { localStorage.setItem("sis-theme", panelTheme); } catch {}
            installThemeButton();
            draw();
          };
        }
        if (themeButton.nextElementSibling !== close) close.before(themeButton);
        const dark = darkTheme();
        themePanel.dataset.sisTheme = dark ? "dark" : "light";
        const label = dark ? "切换到浅色" : "切换到深色";
        themeButton.title = `${label}主题`;
        themeButton.setAttribute("aria-label", themeButton.title);
        themeButton.innerHTML = dark
              ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>'
              : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/></svg>';
        themeButton.append(document.createTextNode(label));
      }

      ctx.effect(() => {
        const launch = node("button", null, "sis-launch");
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
        let placement;
        const schedule = () => {
          if (!frame) frame = requestAnimationFrame(place);
        };
        function place() {
          frame = 0;
          if (panelTheme === "system" && container?.isConnected && themePanel &&
              themePanel.dataset.sisTheme !== (darkTheme() ? "dark" : "light")) {
            installThemeButton();
            draw();
          }
          const menu = document.querySelector('[role="menubar"]');
          const bar = menu?.parentElement;
          const token = document.getElementById("codex-daily-token-usage");
          // A late-loading usage button gets one initial placement. Popovers never move it.
          if (placement) {
            if (innerWidth < placement.minWidth) host.remove();
            else if (!host.isConnected) document.body.append(host);
            if (placement.withToken || !token) return;
          }
          const bounds = bar?.getBoundingClientRect();
          const usage = token?.getBoundingClientRect();
          const hasBar = bounds && bounds.top <= 4 && bounds.height >= size && bounds.height <= 64;
          const hasToken = Boolean(usage?.width && usage.height && usage.top >= 0 && usage.top < 10 &&
            getComputedStyle(token).visibility !== "hidden");
          if (placement && !hasToken) return;
          if (!hasBar && !hasToken) return host.remove();
          const row = hasBar ? bounds : usage;
          const top = Math.max(0, Math.round(row.top + (row.height - size) / 2));
          const min = (hasBar ? menu.getBoundingClientRect().right : 0) + gap;
          const reserved = hasBar ? parseFloat(getComputedStyle(bar).paddingRight) : 0;
          const right = innerWidth - Math.max(132, reserved);
          let left = Math.floor(Math.min(right, hasToken ? usage.left - gap : right) - size);
          // Ignore controls inside floating panels even if the panel was open at startup.
          while (left >= min) {
            let next = left;
            for (const y of [top + 2, top + size / 2, top + size - 2]) {
              for (let x = left - 4; x <= left + size + 4; x += 3) {
                for (const el of document.elementsFromPoint(x, y)) {
                  if (el === bar || el.contains(bar) || host.contains(el)) continue;
                  if (el.closest('#codex-daily-token-usage-panel, [role="dialog"], [role="menu"], [popover], dialog')) continue;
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
          if (left < min) {
            placement = undefined;
            return host.remove();
          }
          const inset = innerWidth - left - size;
          placement = { withToken: hasToken, minWidth: min + inset + size };
          host.style.right = `${inset}px`;
          host.style.top = `${top}px`;
          if (!host.isConnected) document.body.append(host);
        }
        ctx.onScan(schedule);
        ctx.listen(window, "resize", schedule);
        schedule();
        return () => {
          cancelAnimationFrame(frame);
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
