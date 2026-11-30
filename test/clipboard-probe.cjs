#!/usr/bin/env node
"use strict";
/**
 * 系统剪贴板探针：分步验证无头 Chromium 到底能不能把内容写进 Windows 剪贴板。
 *  1) writeText 哨兵 → 读系统剪贴板文本
 *  2) 只写 image/png → 读系统剪贴板图片
 *  3) 图片 + 固定文本（与插件真实调用一致）→ 同时读图片与文本
 *
 * 这样能区分「无头模式的剪贴板隔离」与「插件写入真的有问题」。
 */

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");

const PORT = 8757;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = path.join(__dirname, "..", ".tmp");
fs.mkdirSync(TMP, { recursive: true });

const PS1 = path.join(TMP, "read-clipboard.ps1");
if (!fs.existsSync(PS1)) {
  fs.writeFileSync(
    PS1,
    [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$img = [System.Windows.Forms.Clipboard]::GetImage()",
      "if ($img) { Write-Output ('IMAGE ' + $img.Width + 'x' + $img.Height) } else { Write-Output 'NO IMAGE' }",
      "$data = [System.Windows.Forms.Clipboard]::GetDataObject()",
      "Write-Output ('FORMATS ' + ($data.GetFormats() -join ','))",
      "$text = [System.Windows.Forms.Clipboard]::GetText()",
      "Write-Output ('TEXT ' + $text)",
    ].join("\r\n"),
    "utf8"
  );
}

function readClipboard() {
  try {
    return execFileSync(
      "powershell.exe",
      ["-STA", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS1],
      { encoding: "utf8", timeout: 30000 }
    ).trim();
  } catch (error) {
    return `读取剪贴板失败：${error.message}`;
  }
}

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
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

async function cdpJson(pathname, method = "GET") {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}${pathname}`, { method });
  return response.json();
}

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!DOCTYPE html><html><body><p>probe</p></body></html>");
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

  const pageInfo = await cdpJson("/json/new?about:blank", "PUT");
  const cdp = new Cdp(pageInfo.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `${BASE}/` });
  await loaded;
  await new Promise((resolve) => setTimeout(resolve, 300));

  const grant = await cdpJson("/json/version");
  const browser = new Cdp(grant.webSocketDebuggerUrl);
  await browser.open();
  await browser.send("Browser.grantPermissions", {
    origin: BASE,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  browser.close();

  console.log("=== 1) writeText 哨兵 ===");
  const writeTextResult = await evaluate(
    cdp,
    `(async () => { await navigator.clipboard.writeText("SENTINEL-文字-12345"); return "ok"; })().catch(e => "error: " + e.name + " " + e.message)`
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(`页面 writeText 结果：${writeTextResult}`);
  console.log(`系统剪贴板：\n${readClipboard()}`);

  console.log("\n=== 2) 只写 image/png ===");
  const imageOnlyResult = await evaluate(
    cdp,
    `(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 24; canvas.height = 24;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ff0000"; ctx.fillRect(0, 0, 24, 24);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return "ok bytes=" + blob.size;
    })().catch(e => "error: " + e.name + " " + e.message)`
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(`页面写入图片结果：${imageOnlyResult}`);
  console.log(`系统剪贴板：\n${readClipboard()}`);

  console.log("\n=== 3) image/png + text/plain（插件真实调用）===");
  const bothResult = await evaluate(
    cdp,
    `(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 24; canvas.height = 24;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#00ff00"; ctx.fillRect(0, 0, 24, 24);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      await navigator.clipboard.write([new ClipboardItem({
        "image/png": blob,
        "text/plain": new Blob(["Code Screenshot 图片"], { type: "text/plain" })
      })]);
      return "ok";
    })().catch(e => "error: " + e.name + " " + e.message)`
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(`页面写入结果：${bothResult}`);
  console.log(`系统剪贴板：\n${readClipboard()}`);

  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
  cdp.close();
  server.close();
}

main().catch((error) => {
  console.error("探针失败：", error);
  process.exit(1);
});
