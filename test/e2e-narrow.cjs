#!/usr/bin/env node
"use strict";
/**
 * 窄面板布局验证：模拟 420px / 620px 宽的预览面板，确认工具栏所有控件都完整可见、不被截断。
 * （真实 VS Code 里 webview 面板可以被拖得很窄，之前的整组布局会把「缩进」等控件挤没。）
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const PORT = 8762;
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

const htmlBundlePath = path.join(OUT_DIR, "html.e2e-narrow.cjs");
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
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (result.exceptionDetails) throw new Error(`页面异常：${result.exceptionDetails.text}`);
  return result.result.value;
}

async function waitFor(fn, label, timeoutMs = 30000) {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待「${label}」超时`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const CONTROLS = [
  "#btn-copy",
  "#btn-save",
  "#btn-save-svg",
  "#sel-background",
  "#sel-theme",
  "#chk-lines",
  "#chk-highlight",
  "#sel-highlight-style",
  "#sel-font-size",
  "#rng-zoom",
  "#btn-settings",
];

const INIT_PAYLOAD = {
  code: "function demo() {\n  const value = 42;\n  return value;\n}",
  languageId: "typescript",
  fileName: "demo.ts",
  relativePath: "src/demo.ts",
  tabSize: 2,
  highlightLineNumbers: [2],
  truncatedLines: 0,
  config: {
    fontFamily: "",
    fontSize: 14,
    lineHeight: 1.6,
    padding: 24,
    showLineNumbers: true,
    highlightLines: true,
    highlightStyle: "focus",
    showWindowTitle: true,
    watermark: "",
    background: "auto",
    cornerRadius: 12,
    shadow: true,
    maxDimension: 12000,
    maxLines: 4000,
  },
};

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
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__csPosted = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__csPosted.push(m) });",
  });

  let failed = false;
  for (const width of [420, 620]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    const loaded = cdp.waitEvent("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: `${BASE}/` });
    await loaded;
    await waitFor(async () => (await evaluate(cdp, "window.__csPosted.filter(m => m.type === 'ready').length")) > 0, "握手");
    await evaluate(cdp, `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify({ type: "init", payload: INIT_PAYLOAD })} }))`);
    await waitFor(async () => {
      const text = await evaluate(cdp, 'document.getElementById("status").textContent');
      return text && text.includes("就绪") ? text : null;
    }, "渲染完成");

    const layout = await evaluate(
      cdp,
      `(() => {
        const viewport = { w: window.innerWidth, h: window.innerHeight };
        const toolbar = document.querySelector(".toolbar").getBoundingClientRect();
        const items = ${JSON.stringify(CONTROLS)}.map((selector) => {
          const el = document.querySelector(selector);
          if (!el) return { selector, missing: true };
          const r = el.getBoundingClientRect();
          return {
            selector,
            x: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        });
        return { viewport, toolbarHeight: Math.round(toolbar.height), items };
      })()`
    );

    console.log(`\n视口 ${width}px（工具栏高 ${layout.toolbarHeight}px）`);
    for (const item of layout.items) {
      const visible =
        !item.missing &&
        item.width > 0 &&
        item.height > 0 &&
        item.right <= width + 1 &&
        item.x >= -1 &&
        item.top + item.height <= 900 + 1;
      console.log(
        `  ${visible ? "✓" : "✗"} ${item.selector.padEnd(22)} x=${String(item.x).padStart(4)} right=${String(item.right).padStart(4)} w=${String(item.width).padStart(3)}`
      );
      if (!visible) failed = true;
    }

    const screenshot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const out = path.join(ROOT, "media", `narrow-${width}.png`);
    fs.writeFileSync(out, Buffer.from(screenshot.data, "base64"));
    console.log(`  截图：${out}`);
  }

  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  server.close();
  if (failed) {
    console.error("\n窄面板布局检查失败：存在被截断的控件");
    process.exit(1);
  }
  console.log("\n窄面板布局检查通过：所有控件完整可见。");
}

main().catch((error) => {
  console.error("验证失败：", error);
  process.exit(1);
});
