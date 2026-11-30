#!/usr/bin/env node
"use strict";
/**
 * 用插件真实的 webview 渲染任意本地代码文件，导出 PNG，用于肉眼检查效果。
 *
 * 用法：node test/render-file.cjs <源文件> <输出.png> [语言] [高亮行,逗号分隔] [字号]
 * 例：node test/render-file.cjs D:\src\demo.cpp media\cpp-demo.png cpp 14,15 14
 *
 * 前置：Edge 已用 --headless=new --remote-debugging-port=9333 启动。
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PORT = 8759;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });

const sourcePath = process.argv[2];
const outputPath = process.argv[3];
const languageId = process.argv[4] || "cpp";
const highlightLines = (process.argv[5] || "")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
const fontSize = Number(process.argv[6]) || 14;
const maxDimension = Number(process.argv[7]) || 12000;
const deviceScaleFactor = Number(process.argv[8]) || 1;

if (!sourcePath || !outputPath) {
  console.error("用法：node test/render-file.cjs <源文件> <输出.png> [语言] [高亮行] [字号]");
  process.exit(2);
}

/* ------------------------------ 真实 webview HTML ------------------------------ */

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

const htmlBundlePath = path.join(OUT_DIR, "html.render-file.cjs");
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

const files = {
  "/webview.js": { type: "text/javascript; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.js")) },
  "/webview.css": { type: "text/css; charset=utf-8", body: fs.readFileSync(path.join(ROOT, "dist/webview.css")) },
};

/* --------------------------------- CDP 客户端 --------------------------------- */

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
  close() {
    try {
      this.ws?.close();
    } catch {
      /* 忽略 */
    }
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (result.exceptionDetails) throw new Error(`页面异常：${result.exceptionDetails.text}`);
  return result.result.value;
}

async function waitFor(fn, label, timeoutMs = 25000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待「${label}」超时`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

/* ----------------------------------- 主流程 ----------------------------------- */

async function main() {
  const source = fs.readFileSync(sourcePath, "utf8").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const code = lines.join("\n");

  // 文件里若有 Tab 缩进，按 4 空格展开；纯空格缩进时此值不影响结果。
  const tabLines = lines.filter((line) => line.startsWith("\t")).length;
  const tabSize = tabLines > 0 ? 4 : 0;

  const defaultHighlight = highlightLines.length > 0 ? highlightLines : [1, 2, 3, 4, 5, 6];
  const payload = {
    type: "init",
    payload: {
      code,
      languageId,
      fileName: path.basename(sourcePath),
      relativePath: path.basename(sourcePath),
      tabSize: tabSize || 4,
      highlightLineNumbers: defaultHighlight.filter((line) => line <= lines.length),
      truncatedLines: 0,
      config: {
        fontFamily: "",
        fontSize,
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
        maxDimension,
        maxLines: 400,
      },
    },
  };

  const server = http.createServer((request, response) => {
    const url = (request.url || "/").split("?")[0];
    if (url === "/") {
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
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  const pageInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(pageInfo.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor, mobile: false });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__csPosted = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__csPosted.push(m) });",
  });
  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${BASE}/` });
  await loaded;
  await waitFor(async () => (await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'ready').length")) > 0, "webview 握手");

  const t0 = Date.now();
  await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payload)} }))`);
  const status = await waitFor(async () => {
    const text = await evaluate(cdp, 'document.getElementById("status").textContent');
    return text && text.includes("就绪") ? text : null;
  }, "渲染完成");

  const renderMs = Date.now() - t0;
  const t1 = Date.now();
  const canvasPx = await evaluate(cdp, '(() => { const c = document.querySelector("#canvas-wrap canvas"); return { w: c.width, h: c.height }; })()');
  const dataUrl = await evaluate(cdp, 'document.querySelector("#canvas-wrap canvas").toDataURL("image/png")');
  const encodeMs = Date.now() - t1;
  const bytes = Buffer.from(String(dataUrl).split(",")[1], "base64");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, bytes);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  console.log(`源文件：${sourcePath}（${lines.length} 行，${languageId}）`);
  console.log(`渲染结果：${status}`);
  console.log(`画布：${canvasPx.w}×${canvasPx.h} 像素`);
  console.log(`耗时：渲染 ${renderMs} ms，编码 PNG ${encodeMs} ms`);
  console.log(`导出：${outputPath}（${width}×${height}，${bytes.length} 字节）`);

  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  cdp.close();
  server.close();
}

main().catch((error) => {
  console.error("渲染失败：", error);
  process.exit(1);
});
