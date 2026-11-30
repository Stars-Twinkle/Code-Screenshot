#!/usr/bin/env node
"use strict";
/**
 * 用真实 Chromium 渲染三种高亮样式的成品图，便于肉眼对比：
 *   media/sample-focus.png / sample-git-add.png / sample-git-remove.png
 *
 * 前置：Edge 已用 --headless=new --remote-debugging-port=9333 启动。
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PORT = 8758;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;

const OUT_DIR = path.join(ROOT, ".tmp");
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

const htmlBundlePath = path.join(OUT_DIR, "html.samples.cjs");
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
      this.ws.onerror = () => reject(new Error("ws error"));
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

async function waitFor(fn, label, timeoutMs = 20000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待「${label}」超时`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

const CODE = [
  "// 三种高亮样式对比：聚焦 / Git 新增 / Git 删除",
  "function sum(values: number[]): number {",
  "  let total = 0;",
  "  for (const value of values) {",
  "    total += value;",
  "  }",
  "  return total;",
  "}",
  "",
  "// 中文注释、字符串、数字都会正确着色",
  "const label = \"结果：\" + sum([1, 2, 3]);",
].join("\n");

function payloadFor(style) {
  return {
    type: "init",
    payload: {
      code: CODE,
      languageId: "typescript",
      fileName: "demo.ts",
      relativePath: "src/demo.ts",
      tabSize: 2,
      highlightLineNumbers: style === "focus" ? [3] : style === "git-add" ? [3, 4] : [2, 7],
      truncatedLines: 0,
      config: {
        fontFamily: "",
        fontSize: 15,
        lineHeight: 1.6,
        padding: 26,
        showLineNumbers: true,
        highlightLines: true,
        highlightStyle: style,
        showWindowTitle: true,
        watermark: "Code Screenshot",
        background: "auto",
        cornerRadius: 16,
        shadow: true,
        maxDimension: 12000,
        maxLines: 400,
      },
    },
  };
}

async function main() {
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
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__csPosted = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__csPosted.push(m) });",
  });
  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${BASE}/` });
  await loaded;
  await waitFor(async () => (await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'ready').length")) > 0, "握手");

  for (const style of ["focus", "git-add", "git-remove"]) {
    await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payloadFor(style))} }))`);
    await waitFor(async () => {
      const text = await evaluate(cdp, 'document.getElementById("status").textContent');
      return text && text.includes("就绪") ? text : null;
    }, `${style} 渲染完成`);
    const dataUrl = await evaluate(cdp, 'document.querySelector("#canvas-wrap canvas").toDataURL("image/png")');
    const bytes = Buffer.from(String(dataUrl).split(",")[1], "base64");
    const out = path.join(ROOT, "media", `sample-${style}.png`);
    fs.writeFileSync(out, bytes);
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    console.log(`✓ ${style}: ${width}×${height}，${bytes.length} 字节 → ${out}`);
  }

  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  cdp.close();
  server.close();
  console.log("三张样式样例已生成。");
}

main().catch((error) => {
  console.error("生成样例失败：", error);
  process.exit(1);
});
