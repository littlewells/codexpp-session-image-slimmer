const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const modules = path.join(os.homedir(), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "node", "node_modules");
const { chromium } = require(path.join(modules, "playwright"));

test("placement avoids existing toolbar controls and accepts a late usage button just once", async t => {
  const browser = await chromium.launch({
    executablePath: process.env.SIS_TEST_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe",
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 970, height: 510 } });
  await page.setContent(`<header style="position:fixed;inset:0 0 auto;height:36px">
    <div role="menubar" style="width:300px">菜单</div>
    <button style="position:absolute;top:2px;left:800px;width:38px;height:30px">其他</button>
  </header>`);
  await page.evaluate(() => {
    window.codexPlus = { extension: ({apply}) => apply({
      effect: fn => fn(), backend: {on() {}}, registerSidePanel() {}, registerRowAction() {},
      onScan: fn => { window.scanUI = fn; }, listen() {},
    }) };
  });
  await page.addScriptTag({ path: path.join(__dirname, "renderer.js") });
  const right = () => page.locator(".sis-launch").evaluate(el => el.getBoundingClientRect().right, null, {timeout:2000});
  assert.equal(await right(), 792);
  await page.evaluate(async () => {
    document.body.insertAdjacentHTML("beforeend", `<div id="codex-daily-token-usage" style="position:fixed;right:132px;top:2px;width:108px;height:31px"></div>
      <section id="codex-daily-token-usage-panel" style="position:fixed;top:10px;left:510px;width:320px;height:460px;z-index:99"><div style="height:36px">明细</div></section>`);
    window.scanUI();
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  assert.equal(await right(), 722);
  await page.evaluate(async () => {
    document.getElementById("codex-daily-token-usage-panel").remove();
    document.getElementById("codex-daily-token-usage").style.width = "98px";
    window.scanUI();
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  assert.equal(await right(), 722);
});

test("bounded side panel shows confirmation, progress, result and reopened history", async () => {
  const browser = await chromium.launch({
    executablePath: process.env.SIS_TEST_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe",
  });
  try {
    const page = await browser.newPage({ viewport: { width: 970, height: 510 } });
    page.setDefaultTimeout(4000);
    await page.setContent(`<style>
      .codex-plus-side-panel-header{display:flex;align-items:center;height:40px;padding:0 8px 0 14px;gap:8px;border-bottom:1px solid #ddd}
      .codex-plus-side-panel-title{flex:1;min-width:0;font-size:13px;font-weight:600;white-space:nowrap}
      .codex-plus-side-panel-close{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:#191a1d}
    </style><main style="display:flex;padding-top:36px"><div id="thread" style="flex:1"></div>
      <aside class="codex-plus-side-panel" hidden style="width:390px;height:450px;border-left:1px solid">
        <div class="codex-plus-side-panel-header"><span class="codex-plus-side-panel-title">图片瘦身</span>
          <button class="codex-plus-side-panel-close" aria-label="关闭"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6"/></svg></button>
        </div><div id="panel-content" class="codex-plus-side-panel-body" style="height:calc(100% - 41px)"></div>
      </aside></main>`);
    await page.evaluate(() => {
      const id = "01a207e7-3810-7942-989b-479a8b36ba93";
      const thread = document.querySelector("#thread");
      thread.innerHTML = `<div data-codex-plus-side-panel-toggles><button data-codex-plus-ext="user:session-image-slimmer">图片瘦身</button><button>其他</button></div>
        <header style="position:fixed;inset:0 0 auto;height:36px"><div role="menubar" style="width:300px">文件 编辑</div></header>
        <div id="codex-daily-token-usage" style="position:fixed;right:132px;top:2px;width:108px;height:31px">今日</div>`;
      for (const [key, value] of Object.entries({
        "data-app-action-sidebar-thread-active": "true",
        "data-app-action-sidebar-thread-host-id": "local",
        "data-app-action-sidebar-thread-id": `local:${id}`,
        "data-app-action-sidebar-thread-title": `Test chat\n${"hidden text ".repeat(500)}`,
        "aria-current": "page",
      })) thread.setAttribute(key, value);
      const panel = document.querySelector("aside");
      const content = document.querySelector("#panel-content");
      const history = [];
      const events = {};
      window.toasts = [];
      window.jobs = [];
      window.codexPlus = {
        extension({ apply }) {
          apply({
            effect: (effect) => effect(),
            config: {},
            setTimeout(fn, timeout) {
              const handle = setTimeout(fn, timeout);
              return () => clearTimeout(handle);
            },
            toast: (message) => window.toasts.push(message),
            fail: (error) => { throw error; },
            backend: {
              on(name, callback) { events[name] = callback; },
              async call(method, input) {
                if (method === "listJobs") return { active: null, history: [...history] };
                if (method === "getJob") return window.jobs.findLast(({ id }) => id === input.id);
                if (method === "cancelDeferred") {
                  const index = history.findIndex(job => job.id === input.id && job.status === "waiting");
                  if (index < 0) throw new Error("unexpected cancellation");
                  const cancelled = {...history[index], status:"cancelled", result:undefined};
                  history[index] = cancelled;
                  events.jobChanged(cancelled);
                  return cancelled;
                }
                if (method === "deleteHistory") {
                  const removed = history.filter((job) => input.id === undefined || job.id === input.id);
                  const ids = removed.map((job) => job.id);
                  history.splice(0, history.length, ...history.filter((job) => !ids.includes(job.id)));
                  return { deletedIds: ids, history: [...history] };
                }
                const job = { ...input, id: `job-${window.jobs.length}`, status: "running", phase: input.mode === "scan" ? "scanning" : "writing" };
                window.jobs.push(job);
                return job;
              },
            },
            registerSidePanel({ render }) {
              const close = () => { panel.hidden = true; content.replaceChildren(); };
              const open = () => { panel.hidden = false; render({ container: content, close }); };
              window.openPanel = open;
              window.closePanel = close;
              panel.querySelector(".codex-plus-side-panel-close").onclick = close;
              return { open, close };
            },
            onScan(callback) { window.scanUI = callback; },
            listen: (target, type, fn) => target.addEventListener(type, fn),
            registerRowAction(action) { window.rowAction = action.onActivate; },
          });
        },
      };
      window.finishJob = (result, status, message) => {
        const job = { ...window.jobs.at(-1), result, status, message };
        if (status !== "preview") history.unshift(job);
        events.jobChanged(job);
      };
    });
    await page.addScriptTag({ path: path.join(__dirname, "renderer.js") });
    assert.equal(await page.locator("[data-codex-plus-side-panel-toggles] button").filter({hasText:"其他"}).innerText(), "其他");
    const launch = page.getByRole("button", { name: "图片瘦身" });
    const checkPosition = async (right) => {
      await page.waitForFunction((x) => document.querySelector(".sis-launch")?.getBoundingClientRect().right === x, right, {timeout:2000});
      assert.equal(await launch.count(), 1);
      assert.equal((await launch.boundingBox()).y, 3);
    };
    await checkPosition(722);
    const scan = () => page.evaluate(async () => {
      window.scanUI();
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    const initial = await launch.boundingBox();
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", `<section id="codex-daily-token-usage-panel" style="position:fixed;right:132px;top:10px;width:350px;height:450px;z-index:200;background:white">
        <div style="height:40px">今日 Token 用量</div></section>`);
    });
    await scan();
    assert.deepEqual(await launch.boundingBox(), initial);
    assert.equal(await page.evaluate(() => document.elementFromPoint(700, 20).textContent), "今日 Token 用量");
    await page.locator("#codex-daily-token-usage-panel").evaluate(el => el.remove());
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<div id="overlay" style="position:fixed;top:0;left:570px;width:180px;height:36px;z-index:100">临时浮层</div>'));
    await scan();
    assert.deepEqual(await launch.boundingBox(), initial);
    await page.locator("#overlay").evaluate(el => el.remove());
    await scan();
    assert.deepEqual(await launch.boundingBox(), initial);
    await page.setViewportSize({ width: 550, height: 510 });
    await launch.waitFor({state:"detached", timeout:2000});
    await page.setViewportSize({ width: 860, height: 510 });
    await checkPosition(612);
    await page.setViewportSize({ width: 970, height: 510 });
    await checkPosition(722);
    await launch.click();
    const theme = page.getByRole("button", { name: /切换到深色主题|切换到浅色主题/ });
    await theme.waitFor();
    const close = page.getByRole("button", {name:"关闭", exact:true});
    assert.equal(await theme.innerText(), "切换到深色");
    assert.equal((await theme.boundingBox()).y, (await close.boundingBox()).y);
    assert.equal(await page.locator(".codex-plus-side-panel-title + .sis-theme-toggle + .codex-plus-side-panel-close").count(), 1);
    await theme.click();
    assert.equal(await page.locator(".sis-panel").getAttribute("data-theme"), "dark");
    assert.equal(await theme.innerText(), "切换到浅色");
    assert.equal(await close.locator("path").evaluate(el => getComputedStyle(el).stroke), "rgb(237, 239, 243)");
    assert.equal(await page.locator(".sis-theme-toggle").evaluate(el => getComputedStyle(el.parentElement).backgroundColor), "rgb(25, 26, 29)");
    await close.click();
    assert.equal(await page.locator("aside").isVisible(), false);
    await page.evaluate(() => window.openPanel());
    assert.equal(await theme.count(), 1);
    assert.equal(await theme.innerText(), "切换到浅色");
    await theme.click();
    assert.equal(await page.locator(".sis-panel").getAttribute("data-theme"), "light");
    assert.equal(await close.locator("path").evaluate(el => getComputedStyle(el).stroke), "rgb(32, 33, 36)");
    assert.equal(await page.locator(".sis-theme-toggle").evaluate(el => getComputedStyle(el.parentElement).backgroundColor), "rgb(255, 255, 255)");
    await page.getByText("正在扫描图片并计算可节省的空间…").waitFor();
    const image = { line: 42, index: 1, ordinal: 30, category: "tool", action: "compress", beforeBytes: 60000, beforeMime: "image/png", afterBytes: 20000, afterDimensions: { width: 640, height: 480 } };
    await page.evaluate((images) => window.finishJob({ version: "v1", beforeBytes: 70000, imagesToCompress: 1, images }, "preview"), [image]);
    const confirm = page.getByRole("button", { name: "确认瘦身" });
    await confirm.waitFor();
    assert.ok((await confirm.boundingBox()).y < 510);
    assert.equal(await page.getByText(/hidden text/).count(), 0);
    await confirm.click();
    await page.getByText("正在写入临时文件…").waitFor();
    assert.equal(await page.locator(".sis-title").innerText(), "Test chat");
    assert.equal(await page.locator(".sis-session-label").innerText(), "会话名称：");
    await page.evaluate(() => window.closePanel());
    await page.evaluate((images) => window.finishJob({ beforeBytes: 70000, afterBytes: 30000, toolImagesCompressed: 1, images }, "done"), [image]);
    await page.evaluate(() => window.openPanel());
    await page.getByRole("button", { name: "任务历史", exact: true }).click();
    const completed = page.getByRole("button", { name: /瘦身完成/ });
    assert.equal(await page.locator(".sis-detail").count(), 0);
    await completed.click();
    await page.locator(".sis-detail").waitFor();
    await completed.click();
    assert.equal(await page.locator(".sis-detail").count(), 0);
    await completed.click();
    await page.getByText("记录 30 · 第 42 行 · 图 1").waitFor();
    await page.getByText(/JPEG · 640×480/).waitFor();
    assert.match((await page.evaluate(() => window.toasts)).at(-1), /图片瘦身完成/);
    await page.getByRole("button", { name: "当前任务" }).click();
    await page.getByRole("button", { name: "扫描当前会话" }).click();
    await page.getByText("正在扫描图片并计算可节省的空间…").waitFor();
    await page.evaluate(() => window.finishJob(null, "failed", "系统写入锁仍被持有"));
    await page.getByRole("alert").getByText("系统写入锁仍被持有").waitFor();
    await page.getByRole("button", { name: "任务历史", exact: true }).click();
    await page.getByRole("button", { name: /任务未完成/ }).waitFor();
    assert.match((await page.evaluate(() => window.toasts)).at(-1), /系统写入锁仍被持有/);
    await page.locator(".sis-item:has(.sis-state[data-status=failed]) .sis-delete").click();
    assert.equal(await page.getByRole("button", { name: /任务未完成/ }).count(), 0);
    await page.getByRole("button", { name: /瘦身完成/ }).waitFor();
    await page.getByRole("button", { name: "一键清空历史" }).click();
    await page.getByText("暂无任务记录").waitFor();

    await page.getByRole("button", { name: "当前任务" }).click();
    await page.getByRole("button", { name: "扫描当前会话" }).click();
    await page.getByText("正在扫描图片并计算可节省的空间…").waitFor();
    await page.evaluate(() => window.finishJob({
      deferred: true,
      canDefer: true,
      message: "当前会话仍由 Codex 加载",
    }, "preview"));
    await page.getByText("当前会话仍由 Codex 加载").waitFor();
    assert.equal(await page.getByText(/预计压缩 undefined/).count(), 0);
    const defer = page.getByRole("button", { name: "排队并在下次启动前执行" });
    await defer.waitFor();
    await page.getByRole("note").getByText(/写入锁/).waitFor();
    await page.getByRole("button", { name: "暂不排队" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "取消预览" }).count(), 0);
    await defer.click();
    assert.equal(await page.evaluate(() => window.jobs.at(-1).mode), "defer");
    await page.evaluate(() => window.finishJob({deferred:true}, "waiting"));
    await page.getByRole("button", {name:"取消排队"}).waitFor();
    const threadA = await page.evaluate(() => window.jobs.at(-1).threadId);
    await page.evaluate(() => window.rowAction({session_id:"00000000-0000-0000-0000-000000000002", title:"会话 B"}));
    assert.notEqual(await page.evaluate(() => window.jobs.at(-1).threadId), threadA);
    await page.evaluate(() => window.finishJob({canDefer:true}, "preview"));
    await page.getByRole("button", {name:"任务历史"}).click();
    await page.locator(".sis-entry").filter({hasText:"Test chat"}).getByRole("button", {name:"取消排队"}).click();
    await page.locator(".sis-state[data-status=cancelled]").waitFor();
    assert.equal(await page.locator(".sis-detail").count(), 0);
    await page.getByRole("button", {name:"当前任务"}).click();
    assert.equal(await page.locator(".sis-title").innerText(), "会话 B");
    await defer.click();
    assert.equal(await page.evaluate(() => window.jobs.at(-1).threadId), "00000000-0000-0000-0000-000000000002");
    const demoResult = { beforeBytes: 3145728, afterBytes: 1321206,
      toolImagesCompressed: 3, toolImagesOmitted: 7,
      images: Array.from({ length: 10 }, (_, i) => ({
        line: 170 + i, ordinal: 169 + i, index: 1, category: "tool", beforeMime: "image/png",
        beforeBytes: 164200 + i * 2851, beforeDimensions: {width: 1440, height: 900},
        action: i < 7 ? "omit" : "compress", afterBytes: 46700, afterDimensions: {width:1024,height:640},
      })) };
    await page.evaluate(result => window.finishJob(result, "done", "已排队；请完全退出 Codex"), demoResult);
    await page.evaluate(() => {
      Object.assign(window.jobs.at(-1), {id:"demo", title:"产品原型与界面截图整理", startedAt:"2026-12-07T12:52:57"});
      window.finishJob(null, "waiting");
      document.querySelector("aside").style.width = "280px";
    });
    await page.getByRole("button", {name:"任务历史"}).click();
    await page.locator(".sis-entry .sis-cancel").waitFor();
    await completed.click();
    assert.equal(await page.locator(".sis-detail").count(), 1);
    assert.equal(await page.getByText(/已排队；请完全退出/).count(), 0);
    assert.ok(await page.locator(".sis-body").evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.SIS_PREVIEWS) {
      await page.addStyleTag({content:".sis-titlebar{visibility:hidden}"});
      await page.setViewportSize({width:970,height:700});
      await page.addStyleTag({content:`aside{font-family:"Microsoft YaHei UI",sans-serif;background:#191a1d;color:#edeff3;color-scheme:dark;--codex-plus-border:#383b40;--codex-plus-bg-elevated:#252930;width:370px!important;height:442px!important} aside *::-webkit-scrollbar{width:4px} aside *::-webkit-scrollbar-thumb{background:#555}`});
      const fs = require("node:fs/promises");
      await fs.mkdir(path.join(__dirname, "assets"), {recursive:true});
      const shot = async name => {
        const source = path.join(__dirname, "docs/images", `${name}.png`);
        await page.locator("aside").screenshot({path:source});
        await fs.copyFile(source, path.join(__dirname, "assets", `${name}.png`));
      };
      await page.evaluate(result => {
        Object.assign(window.jobs.at(-1), {id:"demo2",title:"移动端布局与交互测试",startedAt:"2026-12-07T13:15:06"});
        window.finishJob(result,"done");
        document.querySelector("aside").style.setProperty("height","486px","important");
      }, demoResult);
      await page.locator(".sis-body").evaluate(el => el.scrollTop = 0);
      await shot("queued-tasks");
      await page.locator(".sis-job").first().click();
      await page.locator(".sis-body").evaluate(el => el.scrollTop = 0);
      await shot("slimming-result");
      await theme.click();
      await page.getByRole("button", { name:"当前任务" }).click();
      await page.evaluate(() => {
        Object.assign(window.jobs.at(-1), {id:"demo3",title:"产品原型与界面截图整理",startedAt:"2026-12-07T13:24:18"});
        window.finishJob({deferred:true,message:"当前无法安全预览。排队后，拓展会在下次启动前扫描并处理届时保存的会话。"},"preview");
        document.querySelector("aside").style.setProperty("height","486px","important");
      });
      await shot("deferred-confirmation");
      const cover = await browser.newPage({viewport:{width:1080,height:480}});
      await cover.setContent(`<!doctype html><meta charset="utf-8"><style>
        *{box-sizing:border-box}body{margin:0;font-family:"Microsoft YaHei UI",Arial,sans-serif;color:#f2f5f8;background:#111820}
        .cover{width:1080px;height:480px;display:grid;grid-template-columns:1fr 1fr;overflow:hidden;background:linear-gradient(112deg,#101820 0%,#16242d 57%,#1c292b 100%)}
        .copy{padding:55px 10px 45px 68px;display:flex;flex-direction:column;justify-content:center}
        .brand{display:flex;align-items:center;gap:14px;color:#ffd43b;font-size:14px;font-weight:700}
        .bolt{width:36px;height:42px;display:grid;place-items:center}
        h1{font-size:39px;line-height:1.18;margin:24px 0 16px;font-weight:750}
        p{font-size:19px;line-height:1.55;color:#b9c4ce;margin:0;max-width:440px}
        .stats{display:flex;gap:24px;margin-top:29px;font-size:14px;color:#91a0ac}
        .stats strong{display:block;color:#65dbb0;font-size:19px;margin-bottom:3px}
        .demo{padding:54px 48px 54px 15px;display:flex;align-items:center}
        .panel{width:100%;height:360px;border:1px solid #39444d;border-radius:10px;background:#191d21;box-shadow:0 18px 48px #080d13aa;overflow:hidden}
        .head{height:48px;padding:0 21px;display:flex;align-items:center;border-bottom:1px solid #353a3f;font-size:16px;font-weight:700}
        .tabs{display:flex;gap:22px;padding:14px 22px 0;border-bottom:1px solid #34383c;color:#9ba4ad;font-size:14px}
        .tabs b{color:#8dc1ff;border-bottom:2px solid #4388cb;padding-bottom:10px}
        .content{padding:18px 22px}
        .name{font-size:12px;color:#9da7b0}.title{font-size:18px;font-weight:700;margin:5px 0 14px}
        .state{color:#62d7aa;font-weight:700;font-size:13px}
        .metric{font-size:23px;font-weight:750;margin:17px 0 10px}
        .metric em{font-style:normal;color:#68deb2}
        .bar{height:6px;background:#34383c;border-radius:9px;margin-bottom:10px;overflow:hidden}.bar i{display:block;width:42%;height:100%;background:#65d9ad}
        .caption{color:#b2bbc3;font-size:13px}.images{margin-top:14px;border-top:1px solid #34383c;padding-top:10px;color:#c5ccd2;font-size:13px;line-height:1.9}
        .pill{color:#67dcb2;margin-right:6px}
      </style><main class="cover"><section class="copy"><div class="brand"><span class="bolt"><svg width="34" height="40" viewBox="0 0 24 24"><path d="M14.6 1.2 4.5 13.1h6.1l-1 9.7 9.9-13h-6.1l1.2-8.6Z" fill="#ffd43b" stroke="#d62828" stroke-width="1.25" stroke-linejoin="round"/></svg></span>CODEX++ 拓展</div><h1>会话图片<br>一键瘦身</h1><p>为 Codex 会话压缩或移除较早的历史图片，减少本地 rollout 文件体积与后续请求负担。</p><div class="stats"><div><strong>离线处理</strong>手动触发 · 无常驻代理</div><div><strong>逐图明细</strong>保留压缩结果与历史</div></div></section><section class="demo"><div class="panel"><div class="head">图片瘦身</div><div class="tabs"><b>当前任务</b><span>任务历史</span></div><div class="content"><div class="name">会话名称：</div><div class="title">产品原型与界面截图整理</div><div class="state">● 瘦身完成</div><div class="metric">节省 <em>1.74 MB</em></div><div class="bar"><i></i></div><div class="caption">3.00 MB → 1.26 MB · 减少 58%</div><div class="images"><span class="pill">✓</span>压缩 3 张 · 占位 7 张<br><span class="pill">✓</span>查看每张图片的处理明细</div></div></div></section></main>`);
      const coverPath = path.join(__dirname, "preview", "screenshots", "cover.png");
      await fs.mkdir(path.dirname(coverPath), {recursive:true});
      await cover.locator(".cover").screenshot({path:coverPath});
      await fs.copyFile(coverPath, path.join(__dirname, "assets", "preview.png"));
      await fs.copyFile(coverPath, path.join(__dirname, "docs/images/cover.png"));
      await cover.close();
    }
  } finally {
    await browser.close();
  }
});
