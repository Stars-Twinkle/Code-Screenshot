#!/usr/bin/env node
"use strict";
/**
 * webview 主逻辑（src/webview/main.ts）的集成测试。
 *
 * 用 jsdom 提供真实 DOM、用假 canvas 提供绘制结果，然后像真实面板一样
 * 通过 message 事件驱动它，验证：
 *  - 启动握手、init 后自动渲染；
 *  - 点击复制只写 image/png（文本槽位不含源码）；
 *  - 连点两次只写一次（忙锁）；
 *  - 复制失败有中文提示与 copy-done(false)；
 *  - 保存全流程（申请路径 → 分块 → 写盘结果）；
 *  - 保存进行中刷新内容会中止旧保存，界面不会卡在「处理中」。
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const zlib = require("node:zlib");
const esbuild = require("esbuild");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });

/* ------------------------------ 构建与 vscode mock ------------------------------ */

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
  if (request === "vscode") return "__vscode_html_mock__";
  return originalResolveFilename.call(this, request, parent, isMain, options);
};
const htmlMockModule = new Module("__vscode_html_mock__", null);
htmlMockModule.exports = {
  Uri: {
    joinPath: (base, ...parts) => ({ fsPath: [base && base.fsPath ? base.fsPath : String(base), ...parts].join("/") }),
  },
};
htmlMockModule.loaded = true;
require.cache["__vscode_html_mock__"] = htmlMockModule;

const htmlBundlePath = path.join(OUT_DIR, "html.test.cjs");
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

const MAIN_PATH = path.join(OUT_DIR, "main.test.cjs");
esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/webview/main.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  outfile: MAIN_PATH,
  logLevel: "silent",
  loader: { ".css": "empty" },
});

const HTML = getWebviewHtml(
  { cspSource: "vscode-resource:", asWebviewUri: (uri) => `vscode-resource:${uri.fsPath}` },
  { fsPath: "/ext" }
);

/* --------------------------------- PNG 工具 --------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buffer) {
  let c = -1;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}
function makePng(width, height) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = (x * 31 + y * 7) & 255;
      raw[offset + 1] = (x * 13) & 255;
      raw[offset + 2] = (y * 23) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/* -------------------------------- 测试框架 -------------------------------- */

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  \u2717 ${name}`);
    console.log(`      ${String(error && error.message ? error.message : error).split("\n").join("\n      ")}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(predicate, label, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        let extra = "";
        try {
          const status = globalThis.document && globalThis.document.getElementById("status");
          const toast = globalThis.document && globalThis.document.getElementById("toast");
          extra = ` | status=${status ? status.textContent : "?"} | toast=${toast ? toast.textContent : "?"}`;
        } catch { /* 忽略 */ }
        reject(new Error(`等待「${label}」超时（${timeoutMs}ms）${extra}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

/* -------------------------------- 假 canvas -------------------------------- */

function createFakeContext(calls) {
  const ctx = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
    shadowColor: "",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    measureText(text) {
      let width = 0;
      for (const char of String(text)) width += /[\u3000-\u9fff]/.test(char) ? 16.8 : 8.4;
      return { width };
    },
    fillText(text, x, y) {
      calls.fillText.push({ text: String(text), x, y, fillStyle: this.fillStyle });
    },
    fillRect(x, y, width, height) {
      calls.fillRect.push({ x, y, width, height, fillStyle: this.fillStyle });
    },
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    rect() {},
    arc() {},
    fill() {},
    stroke() {},
    save() {},
    restore() {},
    clip() {},
    scale() {},
    createLinearGradient() {
      return { addColorStop() {} };
    },
  };
  return ctx;
}

/* --------------------------------- 测试环境 -------------------------------- */

const DEFAULT_CONFIG = {
  fontFamily: "",
  fontSize: 14,
  lineHeight: 1.6,
  padding: 20,
  showLineNumbers: true,
  highlightLines: true,
  highlightStyle: "focus",
  realLineNumbers: false,
  enableHighlight: true,
  appearance: "auto",
  showWindowTitle: true,
  watermark: "",
  background: "auto",
  cornerRadius: 12,
  shadow: true,
  maxDimension: 12000,
  maxLines: 400,
};

const INIT_PAYLOAD = {
  code: "function demo() {\n  const secret = 42;\n  return secret;\n}",
  languageId: "typescript",
  fileName: "demo.ts",
  relativePath: "src/demo.ts",
  tabSize: 2,
  startLineNumber: 1,
  highlightLineNumbers: [1],
  truncatedLines: 0,
  config: DEFAULT_CONFIG,
};

function createHarness(options = {}) {
  const posted = [];
  const clipboardWrites = [];
  const pngBytes = options.pngBytes ?? makePng(6, 5);
  const state = { writeDelayMs: options.writeDelayMs ?? 0, writeError: options.writeError ?? null };

  const dom = new JSDOM(HTML, { url: "http://127.0.0.1/", pretendToBeVisual: true, runScripts: "outside-only" });
  const { window } = dom;
  const drawCalls = { fillText: [], fillRect: [] };
  window.devicePixelRatio = 1;
  window.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== "2d") return null;
    return createFakeContext(drawCalls);
  };
  window.HTMLCanvasElement.prototype.toBlob = function toBlob(callback, type) {
    callback(new Blob([pngBytes], { type: type ?? "image/png" }));
  };
  window.ClipboardItem = class ClipboardItemMock {
    constructor(items) {
      this.items = items;
    }
  };
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (items) => {
        if (state.writeDelayMs > 0) await delay(state.writeDelayMs);
        if (state.writeError) throw state.writeError;
        for (const item of items) {
          for (const value of Object.values((item && item.items) || {})) await Promise.resolve(value);
        }
        clipboardWrites.push(items);
      },
    },
  });

  globalThis.window = window;
  globalThis.document = window.document;
  try {
    Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  } catch {
    /* Node 的 navigator 可能是只读的，忽略 */
  }
  globalThis.ClipboardItem = window.ClipboardItem;
  globalThis.getComputedStyle = window.getComputedStyle.bind(window);
  globalThis.acquireVsCodeApi = () => ({ postMessage: (message) => posted.push(message) });

  delete require.cache[MAIN_PATH];
  require(MAIN_PATH);

  const sendHostMessage = (data) => {
    window.dispatchEvent(new window.MessageEvent("message", { data }));
  };
  const click = (id) => {
    const element = window.document.getElementById(id);
    assert.ok(element, `缺少元素 #${id}`);
    element.click();
  };
  const statusText = () => window.document.getElementById("status").textContent || "";
  const toastText = () => {
    const el = window.document.getElementById("toast");
    return el ? el.textContent || "" : "";
  };
  const busyVisible = () => window.document.getElementById("busy").hidden === false;
  const sendInit = () => sendHostMessage({ type: "init", payload: INIT_PAYLOAD });

  return {
    dom,
    window,
    posted,
    clipboardWrites,
    pngBytes,
    state,
    drawCalls,
    sendHostMessage,
    click,
    statusText,
    toastText,
    busyVisible,
    sendInit,
  };
}

function postedOf(harness, type) {
  return harness.posted.filter((message) => message && message.type === type);
}

/* ---------------------------------- 用例 ---------------------------------- */

async function main() {
  console.log("Code Screenshot webview 集成测试\n================================");

  section("一、启动与渲染");

  await check("启动后立即发送 ready 握手", async () => {
    const harness = createHarness();
    assert.deepEqual(postedOf(harness, "ready"), [{ type: "ready" }]);
  });

  await check("收到 init 后渲染出预览并显示就绪状态", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪状态");
    const canvas = harness.window.document.querySelector("#canvas-wrap canvas");
    assert.ok(canvas, "应生成预览画布");
    assert.ok(canvas.width > 0 && canvas.height > 0, `画布尺寸 ${canvas.width}x${canvas.height}`);
    assert.ok(harness.statusText().includes("像素"), harness.statusText());
  });

  await check("空配置/未初始化时点击复制只提示，不产生剪贴板写入", async () => {
    const harness = createHarness();
    harness.click("btn-copy");
    await waitFor(() => harness.statusText().includes("还没有可复制"), "状态栏提示");
    assert.equal(harness.clipboardWrites.length, 0);
  });

  await check("点击「设置」按钮会请求打开原生设置", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const button = harness.window.document.getElementById("btn-settings");
    assert.ok(button, "工具栏应有「设置」按钮");
    button.click();
    await waitFor(() => postedOf(harness, "open-settings").length === 1, "open-settings 消息");
  });

  section("二、复制");

  await check("复制只写 image/png，文本槽位是固定说明而非源码", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪状态");
    harness.click("btn-copy");
    await waitFor(() => harness.clipboardWrites.length === 1, "剪贴板写入");
    const item = harness.clipboardWrites[0][0];
    assert.ok(item.items["image/png"], "必须包含 image/png");
    const text = await item.items["text/plain"].text();
    assert.equal(text, "Code Screenshot 图片");
    assert.ok(!text.includes("secret"), "文本槽位不能包含源码");
    assert.ok(!text.includes("function demo"), "文本槽位不能包含源码");
    await waitFor(() => postedOf(harness, "copy-done").length === 1, "copy-done");
    const copyDone = postedOf(harness, "copy-done")[0];
    assert.equal(copyDone.payload.ok, true);
    assert.ok(copyDone.payload.pixelWidth > 0, "copy-done 应带图片宽度");
    assert.ok(copyDone.payload.pixelHeight > 0, "copy-done 应带图片高度");
  });

  await check("连点两次复制只写一次剪贴板（忙锁）", async () => {
    const harness = createHarness({ writeDelayMs: 120 });
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪状态");
    harness.click("btn-copy");
    harness.click("btn-copy");
    await waitFor(() => harness.clipboardWrites.length === 1, "首次剪贴板写入");
    await delay(200);
    assert.equal(harness.clipboardWrites.length, 1, "第二次点击应被忙锁拒绝");
  });

  await check("剪贴板被拒绝时给出中文提示并回报失败", async () => {
    const error = new Error("denied");
    error.name = "NotAllowedError";
    const harness = createHarness({ writeError: error });
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪状态");
    harness.click("btn-copy");
    const done = await waitFor(() => postedOf(harness, "copy-done")[0], "copy-done");
    assert.equal(done.payload.ok, false);
    assert.ok(done.payload.message.length > 0, "失败消息应回传给宿主弹原生警告");
    await waitFor(() => harness.statusText().includes("复制失败"), "状态栏显示复制失败");
    assert.equal(harness.window.document.getElementById("busy").hidden, true, "失败后必须解除忙碌状态");
  });

  await check("关闭高亮功能后隐藏高亮控件，且不绘制任何高亮", async () => {
    const harness = createHarness();
    harness.sendHostMessage({
      type: "init",
      payload: { ...INIT_PAYLOAD, config: { ...INIT_PAYLOAD.config, enableHighlight: false } },
    });
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const controls = harness.window.document.getElementById("highlight-controls");
    assert.equal(controls.style.display, "none", "高亮功能关闭时应隐藏高亮控件");
    const highlightRects = harness.drawCalls.fillRect.filter((entry) => entry.height === 22);
    assert.equal(highlightRects.length, 0, "关闭高亮后不应绘制高亮背景");
  });

  await check("真实行号可在预览里实时切换", async () => {
    const harness = createHarness();
    harness.sendHostMessage({
      type: "init",
      payload: {
        ...INIT_PAYLOAD,
        startLineNumber: 50,
        config: { ...INIT_PAYLOAD.config, realLineNumbers: false },
      },
    });
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const before = harness.drawCalls.fillText.map((entry) => entry.text);
    assert.ok(before.includes("1"), "默认应从第 1 行开始");
    assert.ok(!before.includes("50"));
    const checkbox = harness.window.document.getElementById("chk-real-line");
    checkbox.checked = true;
    checkbox.dispatchEvent(new harness.window.Event("change"));
    await waitFor(() => {
      const texts = harness.drawCalls.fillText.map((entry) => entry.text);
      return texts.includes("50") ? true : null;
    }, "真实行号生效");
  });

  await check("开启真实行号后，预览行号从原文件行号开始", async () => {
    const harness = createHarness();
    harness.sendHostMessage({
      type: "init",
      payload: {
        ...INIT_PAYLOAD,
        startLineNumber: 50,
        config: { ...INIT_PAYLOAD.config, realLineNumbers: true },
      },
    });
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const texts = harness.drawCalls.fillText.map((entry) => entry.text);
    assert.ok(texts.includes("50"), `应显示真实行号 50，实际 ${texts.slice(0, 10).join(",")}`);
    assert.ok(!texts.includes("1"), "不应从 1 开始编号");
  });

  section("三、保存");

  await check("保存流程：申请路径 → 分块传输 → 收到写盘结果", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪状态");
    const delays = [];
    const schedule = harness.window.setTimeout.bind(harness.window);
    harness.window.setTimeout = (callback, ms, ...args) => {
      delays.push(ms);
      return schedule(callback, ms, ...args);
    };
    harness.click("btn-save");
    const request = await waitFor(() => postedOf(harness, "request-save-target")[0], "保存路径请求");
    assert.equal(request.payload.kind, "png");
    assert.ok(delays.includes(120_000));
    assert.ok(!delays.includes(70_000), "选路径时不能消耗写盘时限");

    harness.sendHostMessage({
      type: "save-target",
      payload: { requestId: request.payload.requestId, filePath: "/tmp/out.png" },
    });
    const complete = await waitFor(() => postedOf(harness, "image-complete")[0], "image-complete");
    assert.ok(delays.includes(70_000), "选好路径后启动写盘超时");
    assert.equal(complete.payload.byteLength, harness.pngBytes.length);

    const chunks = postedOf(harness, "image-chunk").sort((a, b) => a.payload.seq - b.payload.seq);
    assert.ok(chunks.length >= 1);
    assert.equal(chunks[0].payload.total, chunks.length);
    const joined = Buffer.from(chunks.map((chunk) => chunk.payload.data).join(""), "base64");
    assert.equal(joined.equals(harness.pngBytes), true, "拼装后的数据必须与原图一致");

    harness.sendHostMessage({
      type: "save-result",
      payload: { requestId: complete.payload.requestId, ok: true, filePath: "/tmp/out.png" },
    });
    await waitFor(() => harness.statusText().includes("已保存"), "保存完成状态");
    assert.equal(harness.window.document.getElementById("busy").hidden, true, "保存完成后解除忙碌");
  });

  await check("保存进行中刷新内容会中止旧保存，界面恢复可用", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "首次就绪");
    harness.click("btn-save");
    const request = await waitFor(() => postedOf(harness, "request-save-target")[0], "保存路径请求");
    harness.sendHostMessage({
      type: "save-target",
      payload: { requestId: request.payload.requestId, filePath: "/tmp/x.png" },
    });
    await waitFor(() => postedOf(harness, "image-complete")[0], "image-complete");

    // 用户此时又执行了一次「生成代码截图」
    harness.sendInit();
    await waitFor(() => postedOf(harness, "image-abort").length >= 1, "image-abort");
    assert.equal(postedOf(harness, "image-abort")[0].payload.requestId, request.payload.requestId);
    await waitFor(() => harness.statusText().includes("就绪"), "重新就绪");
    await delay(50);
    assert.equal(harness.window.document.getElementById("busy").hidden, true, "界面必须恢复可用");
    assert.equal(harness.window.document.getElementById("btn-copy").disabled, false);
  });

  await check("写盘失败时给出中文提示并解除忙碌状态", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    harness.click("btn-save");
    const request = await waitFor(() => postedOf(harness, "request-save-target")[0], "保存路径请求");
    harness.sendHostMessage({
      type: "save-target",
      payload: { requestId: request.payload.requestId, filePath: "/tmp/y.png" },
    });
    const complete = await waitFor(() => postedOf(harness, "image-complete")[0], "image-complete");
    harness.sendHostMessage({
      type: "save-result",
      payload: { requestId: complete.payload.requestId, ok: false, message: "磁盘已满" },
    });
    await waitFor(() => harness.statusText().includes("保存失败"), "状态栏显示保存失败");
    await delay(50);
    assert.equal(harness.window.document.getElementById("busy").hidden, true, "失败后解除忙碌");
    assert.equal(harness.window.document.getElementById("btn-save").disabled, false);
  });

  await check("三种高亮样式可切换且颜色不同（对齐 CodeSnap-plus 的 3 styles）", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const select = harness.window.document.getElementById("sel-highlight-style");
    assert.ok(select, "工具栏应有「高亮样式」下拉");
    assert.equal(select.value, "focus");
    select.value = "git-add";
    select.dispatchEvent(new harness.window.Event("change"));
    await waitFor(
      () => harness.drawCalls.fillRect.some((rect) => String(rect.fillStyle).includes("63, 185, 80")),
      "切到 git-add 后重绘为绿色高亮"
    );
    select.value = "git-remove";
    select.dispatchEvent(new harness.window.Event("change"));
    await waitFor(
      () => harness.drawCalls.fillRect.some((rect) => String(rect.fillStyle).includes("248, 81, 73")),
      "切到 git-remove 后重绘为红色高亮"
    );
  });

  section("四、回归：不会复制出源码");

  await check("预览 DOM 里没有任何可选中的代码文本节点", async () => {
    const harness = createHarness();
    harness.sendInit();
    await waitFor(() => harness.statusText().includes("就绪"), "就绪");
    const bodyText = harness.window.document.body.textContent || "";
    assert.ok(!bodyText.includes("function demo"), "界面里不应出现源码文本");
    assert.ok(!bodyText.includes("const secret"), "界面里不应出现源码文本");
    const selection = harness.window.getSelection();
    assert.ok(selection, "应存在选区对象");
    assert.equal(selection.rangeCount, 0, "渲染后不应有残留选区");
  });

  console.log(`\n================================`);
  if (failures.length === 0) {
    console.log(`全部通过：${passed} 项`);
    process.exit(0);
  }
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项：`);
  for (const failure of failures) {
    console.log(`\n- ${failure.name}`);
    console.log(String(failure.error && failure.error.stack ? failure.error.stack : failure.error));
  }
  process.exit(1);
}

main().catch((error) => {
  console.error("测试脚本自身异常：", error);
  process.exit(2);
});
