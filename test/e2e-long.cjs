#!/usr/bin/env node
"use strict";
/**
 * 长代码自适应拼接的端到端验证（真实 Chromium）：
 *  1. 载入插件真实 webview，发送 705 行 C++ 源码（模拟 2 倍屏）；
 *  2. 预期自动走「分段绘制 → 拼接成一张」路径，预览元素是 <img>；
 *  3. 点击「保存 PNG」，走真实保存协议，把收到的分块拼成 PNG 落盘；
 *  4. 校验 PNG 尺寸远超 canvas 的 16384 上限，证明真的拼接成了一张超长图。
 *
 * 前置：Edge 已用 --headless=new --remote-debugging-port=9333 启动。
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PORT = 8761;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const SOURCE = "S:/Windows/VsCode/P18118.cpp";
const OUT = path.join(ROOT, "media", "long-stitched.png");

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

const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });
const htmlBundlePath = path.join(OUT_DIR, "html.e2e-long.cjs");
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
  { cspSource: BASE, asWebviewUri: (uri) => `${BASE}/${String(uri.fsPath).split("/").pop()}` },
  { fsPath: "/ext" }
);
// 测试专用：真实 CSP 默认禁止一切网络请求，这里放开同源 connect 以便把生成的 PNG 传回 Node 校验。
const TEST_HTML = HTML.replace("default-src 'none'", `default-src 'none'; connect-src ${BASE}`);
const files = {
  "/webview.js": { type: "text/javascript; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.js")) },
  "/webview.css": { type: "text/css; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.css")) },
};

class Cdp {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("WebSocket 连接失败"));
    });
    this.ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      for (const handler of this.events.get(message.method) || []) handler(message.params);
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  waitEvent(method) {
    return new Promise((resolve) => {
      const list = this.events.get(method) || [];
      list.push(resolve);
      this.events.set(method, list);
    });
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(`页面异常：${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ""}`);
  }
  return result.result.value;
}

async function waitFor(fn, label, timeoutMs = 60000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待「${label}」超时`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

async function clickSelector(cdp, selector) {
  const rect = await evaluate(
    cdp,
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`
  );
  if (!rect) throw new Error(`找不到 ${selector}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
}

async function main() {
  const source = fs.readFileSync(SOURCE, "utf8").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const code = lines.join("\n");
  console.log(`源文件：${SOURCE}（${lines.length} 行）`);

  const server = http.createServer((request, response) => {
    const url = (request.url || "/").split("?")[0];
    if (request.method === "POST" && url === "/upload-long") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        fs.writeFileSync(OUT, Buffer.concat(chunks));
        response.writeHead(200);
        response.end("ok");
      });
      return;
    }
    if (url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(TEST_HTML);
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
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  const pageInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(pageInfo.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // 模拟 100% 缩放屏（dpr=1）：长图必须仍然输出 2 倍像素，否则放大就会虚
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__csPosted = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__csPosted.push(m) });",
  });
  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${BASE}/` });
  await loaded;

  await waitFor(async () => (await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'ready').length")) > 0, "握手");
  console.log("✓ 真实 webview 已握手（2 倍屏模拟）");

  const payload = {
    type: "init",
    payload: {
      code,
      languageId: "cpp",
      fileName: "P18118.cpp",
      relativePath: "P18118.cpp",
      tabSize: 4,
      highlightLineNumbers: [20, 21, 22, 23, 24],
      truncatedLines: 0,
      config: {
        fontFamily: "",
        fontSize: 14,
        lineHeight: 1.6,
        padding: 32,
        showLineNumbers: true,
        highlightLines: true,
        highlightStyle: "focus",
        showWindowTitle: true,
        watermark: "Code Screenshot",
        background: "auto",
        cornerRadius: 16,
        shadow: true,
        maxDimension: 12000,
        maxLines: 4000,
      },
    },
  };

  const startedAt = Date.now();
  await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payload)} }))`);
  const status = await waitFor(async () => {
    const text = await evaluate(cdp, 'document.getElementById("status").textContent');
    return text && text.includes("就绪") ? text : null;
  }, "自适应渲染完成", 120000);
  const renderMs = Date.now() - startedAt;
  console.log(`✓ 渲染完成（${renderMs} ms）：${status}`);

  const preview = await evaluate(
    cdp,
    `(() => { const el = document.querySelector("#canvas-wrap #shot");
      return el ? { tag: el.tagName, width: el.naturalWidth ?? el.width, height: el.naturalHeight ?? el.height } : null; })()`
  );
  assertPreview(preview, lines.length);
  console.log(`✓ 预览元素：<${preview.tag.toLowerCase()}>，${preview.width}×${preview.height} 像素`);

  // 布局检查：长图默认适应面板宽度，左侧不能有拖不到的溢出内容
  const layout = await evaluate(
    cdp,
    `(() => {
      const stage = document.getElementById("stage");
      const shot = document.querySelector("#shot");
      const rect = shot.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      return {
        stageClientWidth: stage.clientWidth,
        stageScrollWidth: stage.scrollWidth,
        shotWidth: Math.round(rect.width),
        shotLeft: Math.round(rect.left),
        stageLeft: Math.round(stageRect.left),
        zoomLabel: document.getElementById("lbl-zoom").textContent,
      };
    })()`
  );
  if (layout.shotLeft < layout.stageLeft - 1) {
    throw new Error(`图片左边缘跑到面板外了：shotLeft=${layout.shotLeft} stageLeft=${layout.stageLeft}`);
  }
  if (layout.stageScrollWidth > layout.stageClientWidth + 2) {
    throw new Error(`适应宽度后仍有横向滚动：scrollWidth=${layout.stageScrollWidth} clientWidth=${layout.stageClientWidth}`);
  }
  console.log(
    `✓ 预览布局：面板 ${layout.stageClientWidth}px，图片显示 ${layout.shotWidth}px，缩放 ${layout.zoomLabel}，无横向溢出`
  );

  // 长图（<img>）行号拖动：必须生效，且不能触发浏览器原生图片拖拽
  await evaluate(
    cdp,
    `(() => {
      window.__statusChanges = 0;
      window.__dragStarted = 0;
      const status = document.getElementById("status");
      new MutationObserver(() => { window.__statusChanges += 1; }).observe(status, { childList: true, characterData: true, subtree: true });
      document.addEventListener("dragstart", () => { window.__dragStarted += 1; }, true);
      return document.querySelector("#shot").draggable;
    })()`
  );
  const shotDraggable = await evaluate(cdp, 'document.querySelector("#shot").draggable');
  if (shotDraggable !== false) throw new Error("预览图片应禁用原生拖拽");
  const shotRect = await evaluate(
    cdp,
    `(() => { const r = document.querySelector("#shot").getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`
  );
  const gx = Math.round(shotRect.left + shotRect.width * 0.11);
  const lineY = (index) => Math.round(shotRect.top + shotRect.height * (0.00694 + index * 0.0014));
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: gx, y: lineY(0), button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: gx, y: lineY(3), button: "left", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: gx, y: lineY(3), button: "left", clickCount: 1 });
  await waitFor(async () => (await evaluate(cdp, "window.__statusChanges >= 2")), "拖动后重绘", 60000);
  const dragStarted = await evaluate(cdp, "window.__dragStarted");
  if (dragStarted > 0) throw new Error("拖动触发了浏览器原生图片拖拽（dragstart）");
  console.log("✓ 长图（img）行号拖动生效，未触发原生图片拖拽");

  // 保存 PNG：一次对话框 + 分块传输
  await clickSelector(cdp, "#btn-save");
  const request = await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'request-save-target')");
    return list.length ? list[0] : null;
  }, "request-save-target");
  console.log(`✓ 申请保存路径（${request.payload.kind}）`);

  await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({
    type: "save-target",
    payload: { requestId: request.payload.requestId, filePath: "D:/DSH-Workplace/.tmp/long.png" },
  })} }))`);

  const transferStart = Date.now();
  const complete = await waitFor(async () => {
    const list = await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'image-complete')");
    return list.length ? list[0] : null;
  }, "image-complete", 120000);
  const transferMs = Date.now() - transferStart;
  console.log(`✓ 分块传输完成（${transferMs} ms），声明 ${(complete.payload.byteLength / 1024 / 1024).toFixed(2)} MB`);

  const upload = await evaluate(
    cdp,
    `(async () => {
      const list = window.__csPosted.filter((m) => m.type === "image-chunk").sort((a, b) => a.payload.seq - b.payload.seq);
      const base64 = list.map((m) => m.payload.data).join("");
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const response = await fetch("/upload-long", { method: "POST", body: new Blob([bytes], { type: "image/png" }) });
      return { ok: response.ok, bytes: bytes.length, chunks: list.length };
    })()`
  );
  console.log(`✓ 分块拼装：${upload.chunks} 块，${(upload.bytes / 1024 / 1024).toFixed(2)} MB`);

  const png = fs.readFileSync(OUT);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const signatureOk = png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!signatureOk) throw new Error("保存的不是合法 PNG");
  if (height <= 16384) throw new Error(`高度 ${height} 未超过 canvas 上限，说明没有走拼接路径`);
  if (width < 1500 || height < 30000) throw new Error(`拼接图未达到 2 倍像素：${width}×${height}`);
  console.log(`✓ 保存结果：单张 PNG ${width}×${height}（${(png.length / 1024 / 1024).toFixed(2)} MB），高度超过 canvas 16384 上限`);
  console.log(`  文件：${OUT}`);

  // 模拟宿主回执保存成功，确认 webview 能正确恢复界面
  await evaluate(
    cdp,
    `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({
      type: "save-result",
      payload: { requestId: request.payload.requestId, ok: true, filePath: "D:/DSH-Workplace/.tmp/long.png" },
    })} }))`
  );
  await waitFor(async () => {
    const text = await evaluate(cdp, 'document.getElementById("status").textContent');
    return text && text.includes("已保存") ? text : null;
  }, "保存完成状态", 30000);
  console.log("✓ 宿主回执后界面显示已保存");

  const screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(ROOT, "media", "long-ui.png"), Buffer.from(screenshot.data, "base64"));
  console.log("✓ 界面截图：media/long-ui.png");

  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  server.close();
  console.log("\n长代码自适应拼接验证通过。");
}

function assertPreview(preview, lineCount) {
  if (!preview) throw new Error("没有找到预览元素");
  if (preview.tag !== "IMG") throw new Error(`长代码预览应为 <img>（拼接路径），实际 <${preview.tag}>`);
  if (preview.width < 1000) throw new Error(`预览宽度异常：${preview.width}`);
  if (preview.height < lineCount * 20) throw new Error(`预览高度异常：${preview.height}（${lineCount} 行）`);
}

main().catch((error) => {
  console.error("验证失败：", error);
  process.exit(1);
});
