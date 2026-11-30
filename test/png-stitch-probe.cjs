#!/usr/bin/env node
"use strict";
/**
 * 可行性验证：绕开 canvas 的 16384 边长限制，把多段画布拼接成一张超长 PNG。
 *
 * 原理：
 *   1. 分段绘制到多张小画布（每段高度 < 16384）；
 *   2. 逐行取像素（每 64 行取一块，控制内存），喂给 CompressionStream('deflate')；
 *   3. 按 PNG 规范手工组装 IHDR / IDAT / IEND（zlib 流由 CompressionStream 提供）；
 *   4. 得到一张任意长度的 PNG，Blob 可直接复制或保存。
 *
 * 这里用模拟代码画 705 行、2 倍像素（行高 44px），验证尺寸/内存/耗时。
 */

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PORT = 8760;
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const OUT = path.resolve(__dirname, "..", "media", "stitch-probe.png");

const PAGE = `<!DOCTYPE html>
<html><body>
<script>
const W = 1700;          // 2 倍像素下的宽度（CSS 850）
const LINE_H = 44;       // 2 倍像素下每行 44px（CSS 22）
const TOTAL_LINES = 705;
const SEGMENT_MAX_H = 15000; // 单段画布高度上限（低于 16384）

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function concat(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

function drawSegment(startLine, count) {
  const height = count * LINE_H;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#252526";
  ctx.fillRect(0, 0, W, height);
  ctx.font = "28px Consolas, monospace";
  ctx.textBaseline = "middle";
  for (let i = 0; i < count; i++) {
    const y = i * LINE_H + LINE_H / 2;
    ctx.fillStyle = "#6a6a6a";
    ctx.textAlign = "right";
    ctx.fillText(String(startLine + i), 70, y);
    ctx.textAlign = "left";
    ctx.fillStyle = "#d4d4d4";
    ctx.fillText("  for (int i = 0; i < n; ++i) { sum += value[" + (startLine + i) + "]; }", 96, y);
  }
  return canvas;
}

async function encode() {
  const t0 = performance.now();
  const segments = [];
  let line = 1;
  while (line <= TOTAL_LINES) {
    const count = Math.min(Math.floor(SEGMENT_MAX_H / LINE_H), TOTAL_LINES - line + 1);
    segments.push({ canvas: drawSegment(line, count), count });
    line += count;
  }
  const drawMs = performance.now() - t0;
  const totalHeight = segments.reduce((sum, s) => sum + s.count * LINE_H, 0);

  // 流式压缩：zlib 格式（PNG 的 IDAT 要求），CompressionStream('deflate') 输出带 zlib 头。
  const t1 = performance.now();
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const compressedParts = [];
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      compressedParts.push(value);
    }
  })();

  const BLOCK = 64;
  let segIndex = 0;
  let segRow = 0;
  while (segIndex < segments.length) {
    const segment = segments[segIndex];
    const ctx = segment.canvas.getContext("2d");
    const rows = Math.min(BLOCK, segment.canvas.height - segRow);
    const data = ctx.getImageData(0, segRow, W, rows).data;
    const buf = new Uint8Array(rows * (1 + W * 4));
    for (let r = 0; r < rows; r++) {
      const base = r * (1 + W * 4);
      buf[base] = 0; // PNG filter: None
      buf.set(data.subarray(r * W * 4, (r + 1) * W * 4), base + 1);
    }
    await writer.write(buf);
    segRow += rows;
    if (segRow >= segment.canvas.height) {
      segment.canvas.width = 0;
      segment.canvas.height = 0;
      segIndex++;
      segRow = 0;
    }
  }
  await writer.close();
  await pump;
  const compressMs = performance.now() - t1;

  const t2 = performance.now();
  const compressed = concat(compressedParts);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, totalHeight);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const png = concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", new Uint8Array(0)),
  ]);
  const assembleMs = performance.now() - t2;
  const blob = new Blob([png], { type: "image/png" });
  const response = await fetch("/upload", { method: "POST", body: blob });
  return {
    width: W,
    height: totalHeight,
    segments: segments.length,
    pngBytes: png.length,
    compressedBytes: compressed.length,
    drawMs: Math.round(drawMs),
    compressMs: Math.round(compressMs),
    assembleMs: Math.round(assembleMs),
    uploadOk: response.ok,
  };
}
window.__probe = encode;
</script>
</body></html>`;

async function main() {
  const server = http.createServer((request, response) => {
    if (request.method === "POST" && request.url === "/upload") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks);
        fs.writeFileSync(OUT, body);
        response.writeHead(200);
        response.end("ok");
      });
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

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
  }

  const pageInfo = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = new Cdp(pageInfo.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  const loaded = cdp.waitEvent("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await loaded;

  const result = await cdp.send("Runtime.evaluate", {
    expression: "(async () => { window.__result = await window.__probe(); return window.__result; })()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    console.error("页面异常：", result.exceptionDetails.text, result.exceptionDetails.exception?.description ?? "");
    process.exit(1);
  }
  console.log("拼接结果：", JSON.stringify(result.result.value, null, 1));
  const stat = fs.statSync(OUT);
  console.log(`已写出：${OUT}（${(stat.size / 1024 / 1024).toFixed(2)} MB）`);

  server.close();
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pageInfo.id}`).catch(() => undefined);
}

main().catch((error) => {
  console.error("验证失败：", error);
  process.exit(1);
});
