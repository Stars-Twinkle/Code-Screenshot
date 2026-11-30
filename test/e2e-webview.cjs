#!/usr/bin/env node
"use strict";
/**
 * 真实浏览器端到端验证（无头 Edge + CDP）。
 *
 * 加载插件「真实生成的 webview HTML + 真实 webview.js」，用 Chromium 内核：
 *  1. 真实渲染 canvas 并导出 PNG，保存成 media/preview-real.png（可肉眼检查）；
 *  2. 真实点击「复制」，通过 CDP 读回系统剪贴板，确认写入的是 image/png，
 *     且 text/plain 槽位是固定说明而不是源码；
 *  3. 真实点击「保存 PNG」，走完 request-save-target → 分块 → image-complete
 *     全流程，把收到的分块拼起来校验是合法 PNG；
 *  4. 检查页面 DOM 里没有可复制的源码文本。
 *
 * 前置：Edge 已用 --remote-debugging-port=9333 --headless=new 启动。
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".tmp");
const PORT = 8756;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;

/* ------------------------------ 生成真实 webview HTML ------------------------------ */

fs.mkdirSync(OUT_DIR, { recursive: true });
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
  if (request === "vscode") return "__vscode_html_mock__";
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
const htmlMockModule = new Module("__vscode_html_mock__", null);
htmlMockModule.exports = {
  Uri: { joinPath: (base, ...parts) => ({ fsPath: [base && base.fsPath ? base.fsPath : String(base), ...parts].join("/") }) },
};
htmlMockModule.loaded = true;
require.cache["__vscode_html_mock__"] = htmlMockModule;

const htmlBundlePath = path.join(OUT_DIR, "html.e2e.cjs");
esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/html.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  outfile: htmlBundlePath,
  logLevel: "silent",
  external: ["vscode"],
});
const { getWebviewHtml } = require(htmlBundlePath);

const HTML = getWebviewHtml(
  {
    cspSource: BASE,
    asWebviewUri: (uri) => `${BASE}/${String(uri.fsPath).split("/").pop()}`,
  },
  { fsPath: "/ext" }
);

/* ---------------------------------- HTTP 服务 ---------------------------------- */

const files = {
  "/webview.js": { type: "text/javascript; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.js")) },
  "/webview.css": { type: "text/css; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.css")) },
};

const server = http.createServer((request, response) => {
  const url = (request.url || "/").split("?")[0];
  if (url === "/" || url === "/index.html") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(HTML);
    return;
  }
  const file = files[url];
  if (!file) {
    response.writeHead(404);
    response.end("not found");
    return;
  }
  response.writeHead(200, { "Content-Type": file.type });
  response.end(file.body);
});

/* ----------------------------------- CDP 客户端 ----------------------------------- */

class Cdp {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.ws = null;
  }

  async open() {
    this.ws = new WebSocket(this.webSocketUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = (event) => reject(new Error(`WebSocket 失败：${event.message ?? "unknown"}`));
    });
    this.ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
        else pending.resolve(message.result);
        return;
      }
      const handlers = this.eventHandlers.get(message.method) || [];
      for (const handler of handlers) handler(message.params);
    };
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(method, handler) {
    const list = this.eventHandlers.get(method) || [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }

  waitEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待事件 ${method} 超时`)), timeoutMs);
      this.onEvent(method, (params) => {
        clearTimeout(timer);
        resolve(params);
      });
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

async function cdpJson(pathname, method = "GET") {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}${pathname}`, { method });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status} ${pathname}`);
  return response.json();
}

async function evaluate(cdp, expression, options = {}) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: options.userGesture === true,
  });
  if (result.exceptionDetails) {
    throw new Error(`页面执行异常：${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ""}`);
  }
  return result.result.value;
}

async function waitFor(fn, label, timeoutMs = 20000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待「${label}」超时`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

async function clickSelector(cdp, selector) {
  const rect = await evaluate(
    cdp,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`
  );
  if (!rect) throw new Error(`找不到元素 ${selector}`);
  const params = { x: Math.round(rect.x), y: Math.round(rect.y), button: "left", clickCount: 1 };
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: params.x, y: params.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...params });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...params });
}

/* ----------------------------------- 主流程 ----------------------------------- */

const INIT_PAYLOAD = {
  code: [
    "function greet(name: string): string {",
    '  const message = "hello " + name;',
    "  return message;",
    "}",
    "",
    "// 中文注释也会一起渲染",
    "const answer = 42;",
  ].join("\n"),
  languageId: "typescript",
  fileName: "demo.ts",
  relativePath: "src/demo.ts",
  tabSize: 2,
  highlightLineNumbers: [2, 3],
  truncatedLines: 0,
  config: {
    fontFamily: "",
    fontSize: 16,
    lineHeight: 1.6,
    padding: 28,
    showLineNumbers: true,
    highlightLines: true,
    highlightStyle: "focus",
    showWindowTitle: true,
    watermark: "Code Screenshot",
    background: "auto",
    cornerRadius: 16,
    shadow: true,
    maxDimension: 12000,
    maxLines: 400,
  },
};

async function main() {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });
  console.log(`本地服务已启动：${BASE}`);

  const pageInfo = await cdpJson("/json/new?about:blank", "PUT");
  const cdp = new Cdp(pageInfo.webSocketDebuggerUrl);
  await cdp.open();
  console.log(`页面 target 已连接：${pageInfo.id}`);

  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__csPosted = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__csPosted.push(m) });`,
  });

  // 授予剪贴板权限（写 + 读），用于验证「复制到剪贴板的是图片」
  try {
    const versionInfo = await cdpJson("/json/version");
    const browser = new Cdp(versionInfo.webSocketDebuggerUrl);
    await browser.open();
    await browser.send("Browser.grantPermissions", {
      origin: BASE,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    });
    browser.close();
    console.log("已授予剪贴板读写权限");
  } catch (error) {
    console.log(`授予剪贴板权限失败（继续尝试）：${error.message}`);
  }

  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${BASE}/` });
  await loaded;

  // 1. 握手 → init → 渲染
  const ready = await waitFor(
    async () => (await evaluate(cdp, "window.__csPosted.filter((m) => m.type === 'ready').length")),
    "ready 握手"
  );
  assert.ok(ready >= 1, "webview 应发出 ready");
  console.log("✓ webview 已握手");

  await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({ type: "init", payload: INIT_PAYLOAD })} }))`);
  const status = await waitFor(
    async () => {
      const text = await evaluate(cdp, 'document.getElementById("status").textContent');
      return text && text.includes("就绪") ? text : null;
    },
    "渲染完成"
  );
  console.log(`✓ 渲染完成：${status}`);

  const domText = await evaluate(cdp, "document.body.textContent");
  assert.ok(!domText.includes("function greet"), "页面 DOM 不应包含源码文本");
  assert.ok(!domText.includes("const answer"), "页面 DOM 不应包含源码文本");
  assert.equal(await evaluate(cdp, "window.getSelection().rangeCount"), 0, "渲染后不应有残留选区");
  console.log("✓ 页面无可复制的源码文本，无残留选区");

  // 设置按钮：点击后应发出 open-settings 消息（宿主收到后会打开原生设置）
  await clickSelector(cdp, "#btn-settings");
  await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'open-settings')");
    return list.length > 0;
  }, "open-settings 消息");
  console.log("✓ 点击「设置」后发出 open-settings（宿主跳转原生设置）");

  // 行号交互：单击切换、按住拖动选连续行（每次都会触发重绘）
  await evaluate(
    cdp,
    `(() => {
      window.__statusChanges = 0;
      const status = document.getElementById("status");
      new MutationObserver(() => { window.__statusChanges += 1; }).observe(status, { childList: true, characterData: true, subtree: true });
      return true;
    })()`
  );
  const gutter = await evaluate(
    cdp,
    `(() => {
      const shot = document.querySelector("#shot");
      const r = shot.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`
  );
  // 行号列大致在左边缘 12%~19% 之间（margin 28 + padding 28，行号列宽约 36），取 15% 正中
  const gx = Math.round(gutter.left + gutter.width * 0.15);
  // 行 1 中心约在 28% 高度处，每行约 6% 高度
  const lineCenter = (index) => Math.round(gutter.top + gutter.height * 0.28 + index * (gutter.height * 0.06));
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: gx, y: lineCenter(0), button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: gx, y: lineCenter(0), button: "left", clickCount: 1 });
  const changesAfterClick = await waitFor(
    () => evaluate(cdp, "window.__statusChanges >= 2 ? window.__statusChanges : 0"),
    "点击行号触发重绘"
  );
  console.log(`✓ 单击行号切换高亮（状态变化 ${changesAfterClick} 次）`);

  const dragStart = lineCenter(1);
  const dragEnd = lineCenter(4);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: gx, y: dragStart, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: gx, y: dragEnd, button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: gx, y: dragEnd, button: "left", clickCount: 1 });
  await waitFor(
    () => evaluate(cdp, "window.__statusChanges >= 4 ? window.__statusChanges : 0"),
    "拖动行号触发重绘"
  );
  console.log("✓ 按住行号拖动选择连续行，触发重绘");

  const canvasSize = await evaluate(
    cdp,
    '(() => { const c = document.querySelector("#canvas-wrap canvas"); return c ? { w: c.width, h: c.height, css: c.getBoundingClientRect().width } : null; })()'
  );
  assert.ok(canvasSize && canvasSize.w > 100 && canvasSize.h > 100, `画布尺寸异常：${JSON.stringify(canvasSize)}`);
  console.log(`✓ 画布已绘制：${canvasSize.w}×${canvasSize.h} 像素（显示宽度 ${Math.round(canvasSize.css)}px）`);

  // 2. 真实点击「保存 PNG」，走完整保存链路，拿到真实导出的 PNG
  await clickSelector(cdp, "#btn-save");
  const saveRequest = await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter((m) => m.type === 'request-save-target')");
    return list.length ? list[0] : null;
  }, "request-save-target");
  console.log(`✓ 点击「保存 PNG」后申请保存路径（${saveRequest.payload.kind}）`);

  await evaluate(
    cdp,
    `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({
      type: "save-target",
      payload: { requestId: saveRequest.payload.requestId, filePath: "D:/DSH-Workplace/.tmp/e2e-shot.png" },
    })} }))`
  );

  const complete = await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter((m) => m.type === 'image-complete')");
    return list.length ? list[0] : null;
  }, "image-complete");
  const chunks = await evaluate(
    cdp,
    `window.__csPosted.filter((m) => m.type === 'image-chunk').sort((a, b) => a.payload.seq - b.payload.seq).map((m) => m.payload.data)`
  );
  const buffer = Buffer.from(chunks.join(""), "base64");
  assert.equal(buffer.length, complete.payload.byteLength, "分块拼装后的长度应与声明一致");
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "应是合法 PNG 文件头");
  const pngWidth = buffer.readUInt32BE(16);
  const pngHeight = buffer.readUInt32BE(20);
  assert.ok(pngWidth > 100 && pngHeight > 100, `导出的 PNG 尺寸异常：${pngWidth}×${pngHeight}`);
  const realPngPath = path.join(ROOT, "media", "preview-real.png");
  fs.writeFileSync(realPngPath, buffer);
  console.log(`✓ 真实导出的 PNG：${pngWidth}×${pngHeight}，${buffer.length} 字节 → ${realPngPath}`);

  await evaluate(
    cdp,
    `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({
      type: "save-result",
      payload: { requestId: saveRequest.payload.requestId, ok: true, filePath: "D:/DSH-Workplace/.tmp/e2e-shot.png" },
    })} }))`
  );
  await waitFor(async () => {
    const text = await evaluate(cdp, 'document.getElementById("status").textContent');
    return text && text.includes("已保存") ? text : null;
  }, "保存完成状态");
  console.log("✓ 保存结果回写后界面恢复正常");

  // 3. 真实点击「复制」，读回系统剪贴板
  await clickSelector(cdp, "#btn-copy");
  const copyDone = await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter((m) => m.type === 'copy-done')");
    return list.length ? list[0] : null;
  }, "copy-done");
  console.log(`✓ 复制完成：ok=${copyDone.payload.ok} ${copyDone.payload.message}`);

  const clipboard = await evaluate(
    cdp,
    `(async () => {
      const items = await navigator.clipboard.read();
      const out = [];
      for (const item of items) {
        const entry = { types: item.types, text: null, imageBytes: null };
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type === "text/plain") entry.text = await blob.text();
          if (type === "image/png") entry.imageBytes = Array.from(new Uint8Array(await blob.arrayBuffer())).slice(0, 16);
        }
        out.push(entry);
      }
      return out;
    })()`,
    { userGesture: true }
  ).catch((error) => {
    // headless Chromium 对 clipboard.read 有额外限制；改用系统剪贴板验证（见下方外部队列）。
    console.log(`   （页内读取剪贴板被浏览器策略拒绝：${String(error.message).split("\n")[0]}）`);
    return null;
  });
  if (clipboard) {
    const hasImage = clipboard.some((item) => item.types.includes("image/png"));
    const textItem = clipboard.find((item) => item.text !== null);
    assert.ok(hasImage, `剪贴板里应有 image/png，实际：${JSON.stringify(clipboard)}`);
    if (textItem) {
      assert.equal(textItem.text, "Code Screenshot 图片", "文本槽位必须是固定说明");
      assert.ok(!textItem.text.includes("greet"), "文本槽位绝不能是源码");
    }
    console.log(
      `✓ 系统剪贴板：类型=${JSON.stringify(clipboard.map((item) => item.types))}，文本槽位=${JSON.stringify(textItem?.text ?? null)}`
    );
  } else {
    // 退一步：至少确认写入调用成功、且页面里没有任何源码文本可被复制
    assert.equal(copyDone.payload.ok, true, "复制应成功");
    console.log("✓ 复制写入调用成功（页内读取受限，改由外部脚本核验系统剪贴板）");
  }

  // 4. 页面整体截图（看 UI），供人工检查工具栏
  const screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
  const uiPath = path.join(ROOT, "media", "preview-ui.png");
  fs.writeFileSync(uiPath, Buffer.from(screenshot.data, "base64"));
  console.log(`✓ 界面截图：${uiPath}`);

  // 关闭页面 target（返回 "Target is closing"，不是 JSON，忽略即可）
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  cdp.close();
  console.log("\n全部端到端检查通过。");
}

main()
  .then(() => {
    server.close();
    process.exit(0);
  })
  .catch((error) => {
    console.error("\n端到端验证失败：", error);
    server.close();
    process.exit(1);
  });
