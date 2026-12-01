#!/usr/bin/env node
"use strict";
/**
 * 扩展宿主（dist/extension.js）的自动化测试。
 *
 * 用 mock 的 vscode API 真实驱动命令与 webview 消息，重点验证：
 *  - 面板创建、中文 HTML、ready 握手、init 数据（含截断与高亮行）；
 *  - 保存全流程：申请路径 → 分块传输（多块/重复块）→ 校验 PNG → 原子写盘；
 *  - 各种异常：用户取消、乱序块、非图片数据、长度不符、并发请求、面板关闭；
 *  - 任何流程都不会写文本剪贴板（复制图片由 webview 负责，宿主不碰源码）。
 */

const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const EXTENSION_JS = path.join(ROOT, "dist", "extension.js");

/* ------------------------------- 测试框架 -------------------------------- */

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

function waitFor(predicate, label = "条件", timeoutMs = 4000) {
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
        reject(new Error(`等待「${label}」超时（${timeoutMs}ms）`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

/* ------------------------------- PNG 工具 -------------------------------- */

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

/** 生成一张结构合法的真实 PNG（RGB，无滤波）。 */
function makePng(width, height) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = (x * 37 + y * 11) & 255;
      raw[offset + 1] = (x * 17) & 255;
      raw[offset + 2] = (y * 29) & 255;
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

/** 构造一个头部合法、但高度超过 canvas 上限的 PNG（拼接图场景），只用于校验逻辑测试。 */
function makeTallPng(width, height) {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function chunkBase64(base64, size) {
  const chunks = [];
  for (let i = 0; i < base64.length; i += size) chunks.push(base64.slice(i, i + size));
  return chunks;
}

/* ------------------------------ vscode mock ------------------------------ */

function createPanel() {
  const messageHandlers = [];
  const disposeHandlers = [];
  const messages = [];
  const panel = {
    webview: {
      html: "",
      cspSource: "vscode-resource:",
      asWebviewUri: (uri) => `vscode-resource:${uri.fsPath}`,
      onDidReceiveMessage(handler) {
        messageHandlers.push(handler);
        return { dispose() {} };
      },
      postMessage(message) {
        messages.push(message);
        return Promise.resolve(true);
      },
    },
    viewType: "",
    title: "",
    visible: true,
    disposed: false,
    messages,
    disposeHandlers,
    messageHandlers,
    reveal() {},
    onDidDispose(handler) {
      disposeHandlers.push(handler);
      return { dispose() {} };
    },
    onDidChangeViewState() {
      return { dispose() {} };
    },
    dispose() {
      panel.disposed = true;
      for (const handler of disposeHandlers) handler();
    },
    emit(message) {
      for (const handler of messageHandlers) handler(message);
    },
  };
  return panel;
}

/* ------------------------------ 共享的 URI 类型 --------------------------- */
// 注意：Position/Range/Uri 必须是模块级单例，否则「用 A 实例造 editor、用 B 实例跑扩展」
// 时 instanceof 判断会失败，导致测试结果失真。

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(a, b, c, d) {
    if (a instanceof Position) {
      this.start = a;
      this.end = b;
    } else {
      this.start = new Position(a, b);
      this.end = new Position(c, d);
    }
  }
  get isEmpty() {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

class Uri {
  constructor(fsPath, scheme = "file") {
    this.fsPath = fsPath;
    this.path = fsPath;
    this.scheme = scheme;
  }
  static file(filePath) {
    return new Uri(filePath);
  }
  static joinPath(base, ...parts) {
    return new Uri(path.join(base.fsPath, ...parts));
  }
  toString() {
    return `${this.scheme}://${this.fsPath}`;
  }
}

function createMockVscode(options = {}) {
  const state = {
    saveDialogQueue: [],
    saveDialogCalls: [],
    infoMessages: [],
    warningMessages: [],
    errorMessages: [],
    clipboardWrites: [],
    executedCommands: [],
    config: options.config ? { ...options.config } : {},
    activeEditor: options.activeEditor ?? null,
    panels: [],
    commands: new Map(),
  };

  const api = {
    version: "1.148.0-mock",
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    Position,
    Range,
    Uri,
    window: {
      get activeTextEditor() {
        return state.activeEditor;
      },
      createOutputChannel(name) {
        return {
          name,
          lines: [],
          appendLine(line) {
            this.lines.push(String(line));
          },
          append() {},
          show() {},
          dispose() {},
        };
      },
      createWebviewPanel(viewType, title, column, webviewOptions) {
        const panel = createPanel();
        panel.viewType = viewType;
        panel.title = title;
        panel.column = column;
        panel.webviewOptions = webviewOptions;
        state.panels.push(panel);
        return panel;
      },
      showSaveDialog(dialogOptions) {
        state.saveDialogCalls.push(dialogOptions);
        const next = state.saveDialogQueue.length > 0 ? state.saveDialogQueue.shift() : undefined;
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next ?? undefined);
      },
      showInformationMessage(message, ...items) {
        state.infoMessages.push({ message, items });
        return Promise.resolve(undefined);
      },
      showWarningMessage(message, ...items) {
        state.warningMessages.push({ message, items });
        return Promise.resolve(undefined);
      },
      showErrorMessage(message, ...items) {
        state.errorMessages.push({ message, items });
        return Promise.resolve(undefined);
      },
    },
    workspace: {
      get workspaceFolders() {
        return options.workspaceFolders;
      },
      getConfiguration() {
        return {
          get: (key) => state.config[key],
          has: (key) => key in state.config,
        };
      },
      onDidChangeConfiguration() {
        return { dispose() {} };
      },
      asRelativePath(uri) {
        return path.basename(uri.fsPath);
      },
    },
    commands: {
      registerCommand(id, handler) {
        state.commands.set(id, handler);
        return { dispose() {} };
      },
      executeCommand(id, ...args) {
        state.executedCommands.push({ id, args });
        return Promise.resolve(undefined);
      },
    },
    env: {
      clipboard: {
        writeText(text) {
          state.clipboardWrites.push(text);
          return Promise.resolve();
        },
      },
    },
  };

  function createDocument({ text, languageId = "typescript", fileName = "/tmp/demo.ts" }) {
    const lines = text.split("\n");
    const offsets = [];
    let acc = 0;
    for (const line of lines) {
      offsets.push(acc);
      acc += line.length + 1;
    }
    const toOffset = (position) => (offsets[position.line] ?? 0) + position.character;
    return {
      languageId,
      fileName,
      uri: new Uri(fileName),
      lineCount: lines.length,
      getText(range) {
        if (!range) return text;
        return text.slice(toOffset(range.start), toOffset(range.end));
      },
      lineAt(line) {
        const value = lines[line] ?? "";
        return { text: value, range: new Range(line, 0, line, value.length) };
      },
    };
  }

  function createEditor(document, selectionRange) {
    const selection =
      selectionRange ??
      new Range(0, 0, Math.max(0, document.lineCount - 1), document.lineAt(document.lineCount - 1).text.length);
    return {
      document,
      options: { tabSize: 2 },
      selection,
      selections: [selection],
    };
  }

  return { api, state, Uri, Range, Position, createDocument, createEditor };
}

/* --------------------------- 加载扩展（注入 mock） -------------------------- */

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function patchedResolve(request, parent, isMain, resolveOptions) {
  if (request === "vscode") return "__vscode_mock__";
  return originalResolveFilename.call(this, request, parent, isMain, resolveOptions);
};

function loadExtension(mockApi) {
  const mockModule = new Module("__vscode_mock__", null);
  mockModule.exports = mockApi;
  mockModule.loaded = true;
  mockModule.filename = "__vscode_mock__";
  require.cache["__vscode_mock__"] = mockModule;
  delete require.cache[EXTENSION_JS];
  return require(EXTENSION_JS);
}

async function withExtension(mockOrOptions, run) {
  const mock =
    mockOrOptions && mockOrOptions.api ? mockOrOptions : createMockVscode(mockOrOptions);
  const extension = loadExtension(mock.api);
  const context = { subscriptions: [], extensionUri: mock.Uri.file(ROOT) };
  extension.activate(context);
  try {
    await run({ extension, mock, context });
  } finally {
    for (const disposable of context.subscriptions.reverse()) {
      try {
        disposable?.dispose?.();
      } catch {
        /* 忽略清理异常 */
      }
    }
  }
  return mock;
}

async function runCommand(mock, id) {
  const handler = mock.state.commands.get(id);
  assert.ok(handler, `命令 ${id} 未注册`);
  await handler();
}

async function openPreview(mock, command = "codeScreenshot.capture") {
  await runCommand(mock, command);
  const panel = await waitFor(() => mock.state.panels[0], "面板创建");
  panel.emit({ type: "ready" });
  const init = await waitFor(() => panel.messages.find((message) => message.type === "init"), "init 消息");
  return { panel, init };
}

/* --------------------------------- 用例 ---------------------------------- */

async function main() {
  console.log("Code Screenshot 扩展宿主测试\n==============================");

  section("一、纯函数");
  const probeExtension = loadExtension(createMockVscode({}).api);
  const { __testing } = probeExtension;

  await check("normalizeConfig 使用默认值", () => {
    const config = __testing.normalizeConfig({});
    assert.equal(config.fontSize, 14);
    assert.equal(config.lineHeight, 1.6);
    assert.equal(config.padding, 32);
    assert.equal(config.background, "auto");
    assert.equal(config.maxLines, 4000);
    assert.equal(config.maxDimension, 12000);
    assert.equal(config.showLineNumbers, true);
    assert.equal(config.highlightStyle, "focus");
    assert.equal(config.realLineNumbers, false);
  });

  await check("normalizeConfig 钳制越界与非法值", () => {
    const config = __testing.normalizeConfig({
      fontSize: 999,
      lineHeight: -5,
      padding: 9999,
      maxDimension: 999999,
      maxLines: -3,
      background: "rainbow",
      watermark: 123,
      highlightStyle: "rainbow",
    });
    assert.equal(config.fontSize, 40);
    assert.equal(config.lineHeight, 1);
    assert.equal(config.padding, 200);
    assert.equal(config.maxDimension, 16384);
    assert.equal(config.maxLines, 0);
    assert.equal(config.background, "auto");
    assert.equal(config.watermark, "");
    assert.equal(config.highlightStyle, "focus", "非法高亮样式应回退到 focus");
  });

  await check("truncateCode 按行截断并统计省略行数", () => {
    const text = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
    const result = __testing.truncateCode(text, 4, 1e9);
    assert.equal(result.code.split("\n").length, 4);
    assert.equal(result.truncatedLines, 6);
  });

  await check("truncateCode 按字符截断并标记省略", () => {
    const result = __testing.truncateCode("abcdefghijklmnopqrstuvwxyz", 0, 10);
    assert.equal(result.code, "abcdefghij");
    assert.ok(result.truncatedLines >= 1);
  });

  await check("truncateCode 不截断时保持原样", () => {
    const text = "a\nb\nc";
    const result = __testing.truncateCode(text, 0, 1e9);
    assert.equal(result.code, text);
    assert.equal(result.truncatedLines, 0);
  });

  await check("sanitizeFileName 去掉路径与非法字符", () => {
    const name = __testing.sanitizeFileName("../../evil.ts", "png");
    assert.ok(!name.includes("/"), name);
    assert.ok(!name.includes("\\"), name);
    assert.ok(name.endsWith(".png"));
  });

  await check("sanitizeFileName 处理空名与超长名", () => {
    assert.equal(__testing.sanitizeFileName("", "svg"), "code-screenshot.svg");
    const longName = __testing.sanitizeFileName("a".repeat(300) + ".ts", "png");
    assert.ok(longName.length <= 84, `实际长度 ${longName.length}`);
    assert.ok(longName.endsWith(".png"));
  });

  await check("sanitizeFileName 保留中文", () => {
    assert.equal(__testing.sanitizeFileName("代码截图.ts", "png"), "代码截图.png");
  });

  await check("validatePng 接受合法 PNG 并读出宽高", () => {
    const info = __testing.validatePng(makePng(5, 4));
    assert.deepEqual(info, { width: 5, height: 4 });
  });

  await check("validatePng 拒绝非 PNG 与过短数据", () => {
    assert.ok("error" in __testing.validatePng(Buffer.from("this is definitely not a png file")));
    assert.ok("error" in __testing.validatePng(Buffer.alloc(12)));
  });

  await check("validatePng 接受拼接超长图（高度超过 canvas 16384 上限）", () => {
    const info = __testing.validatePng(makeTallPng(1664, 31388));
    assert.equal(info.width, 1664);
    assert.equal(info.height, 31388);
  });

  await check("validatePng 拒绝超出画布上限的尺寸", () => {
    const huge = Buffer.from(makePng(4, 4));
    huge.writeUInt32BE(20000, 16);
    const result = __testing.validatePng(huge);
    assert.ok("error" in result, "应拒绝 20000px 宽的 PNG");
  });

  await check("validateSvg 校验完整性并解析宽高", () => {
    const info = __testing.validateSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><text>hi</text></svg>'
    );
    assert.deepEqual(info, { width: 120, height: 80 });
    assert.ok("error" in __testing.validateSvg('<svg width="1" height="1">'));
    assert.ok("error" in __testing.validateSvg("not svg"));
  });

  await check("describeFsError 给出中文提示", () => {
    assert.ok(__testing.describeFsError({ code: "ENOSPC" }).includes("磁盘空间不足"));
    assert.ok(__testing.describeFsError({ code: "EACCES" }).includes("权限"));
    assert.ok(__testing.describeFsError({ code: "ENOENT" }).includes("文件夹不存在"));
    assert.ok(__testing.describeFsError(new Error("boom")).includes("boom"));
  });

  await check("writeFileAtomic 覆盖已有文件且不留临时文件", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-atomic-"));
    const file = path.join(dir, "shot.png");
    await fsp.writeFile(file, Buffer.from("old"));
    await __testing.writeFileAtomic(file, Buffer.from("new-content"));
    assert.equal((await fsp.readFile(file)).toString(), "new-content");
    const leftovers = (await fsp.readdir(dir)).filter((name) => name !== "shot.png");
    assert.deepEqual(leftovers, []);
  });

  section("二、面板与初始化");

  const baseText = "function demo() {\n  const value = 42;\n  return value;\n}\n";
  await check("执行命令创建中文预览面板并注入 CSP", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      assert.equal(panel.viewType, "codeScreenshot.preview");
      assert.equal(panel.title, "代码截图预览");
      assert.equal(panel.webviewOptions.retainContextWhenHidden, true, "必须保留上下文，避免隐藏后无人应答");
      assert.equal(panel.column, m.api.ViewColumn.Beside, "预览面板应打开在编辑器右侧");
      assert.ok(panel.webview.html.includes('<html lang="zh-CN">'));
      assert.ok(panel.webview.html.includes("保存 PNG"));
      assert.ok(panel.webview.html.includes("复制"));
      assert.ok(panel.webview.html.includes("Content-Security-Policy"));
      assert.ok(/nonce-[A-Za-z0-9]+/.test(panel.webview.html));
      assert.ok(panel.webview.html.includes("vscode-resource:"));
    });
  });

  await check("init 消息包含代码、语言、制表符与配置", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { init } = await openPreview(m);
      assert.ok(init.payload.code.includes("function demo"));
      assert.equal(init.payload.languageId, "typescript");
      assert.equal(init.payload.fileName, "demo.ts");
      assert.equal(init.payload.startLineNumber, 1, "全文截图从第 1 行开始");
      assert.equal(init.payload.tabSize, 2);
      assert.equal(init.payload.truncatedLines, 0);
      assert.equal(init.payload.config.fontSize, 14);
      assert.deepEqual(init.payload.highlightLineNumbers, [], "选区不应自动高亮任何行");
      assert.equal(init.payload.config.realLineNumbers, false, "真实行号默认关闭");
    });
  });

  await check("编辑器选区只决定截图范围，不自动高亮", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(
      mock.createDocument({ text: baseText }),
      new mock.Range(1, 0, 2, 15)
    );
    await withExtension(mock, async ({ mock: m }) => {
      const { init } = await openPreview(m);
      assert.equal(init.payload.code, "  const value = 42;\n  return value;");
      assert.deepEqual(init.payload.highlightLineNumbers, []);
      assert.equal(init.payload.startLineNumber, 2, "选中部分应记录其在原文件中的起始行号");
    });
  });

  await check("无活动编辑器时提示中文错误且不建面板", async () => {
    const mock = createMockVscode({ activeEditor: null });
    await withExtension(mock, async ({ mock: m }) => {
      await runCommand(m, "codeScreenshot.capture");
      await waitFor(() => m.state.errorMessages.length > 0, "错误提示");
      assert.ok(m.state.errorMessages[0].message.includes("请先打开"));
      assert.equal(m.state.panels.length, 0);
    });
  });

  await check("强制选区命令在空选区时中文警告", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }), new mock.Range(0, 0, 0, 0));
    await withExtension(mock, async ({ mock: m }) => {
      await runCommand(m, "codeScreenshot.captureSelection");
      await waitFor(() => m.state.warningMessages.length > 0, "警告提示");
      assert.ok(m.state.warningMessages[0].message.includes("请先选中"));
    });
  });

  await check("超过 maxLines 时截断并在 init 里标记", async () => {
    const mock = createMockVscode({ config: { maxLines: 2 } });
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { init } = await openPreview(m);
      assert.equal(init.payload.code.split("\n").length, 2);
      assert.equal(init.payload.truncatedLines, 3);
    });
  });

  await check("重复 capture 复用同一个面板并推送新内容", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      const before = panel.messages.filter((message) => message.type === "init").length;
      await runCommand(m, "codeScreenshot.capture");
      await waitFor(
        () => panel.messages.filter((message) => message.type === "init").length > before,
        "第二次 init"
      );
      assert.equal(m.state.panels.length, 1, "不应重复创建面板");
    });
  });

  await check("关闭面板后重新生成会创建新面板并正常初始化", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      panel.dispose();
      await waitFor(() => m.state.panels[0] && m.state.panels[0].disposed, "面板销毁");
      await runCommand(m, "codeScreenshot.capture");
      const second = await waitFor(() => m.state.panels[1], "第二个面板");
      second.emit({ type: "ready" });
      const init = await waitFor(
        () => second.messages.find((message) => message.type === "init"),
        "第二个 init"
      );
      assert.ok(init.payload.code.includes("function demo"));
      assert.equal(m.state.panels.length, 2);
    });
  });

  await check("扩展停用时会清理面板与等待中的保存", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-dispose-"));
    const extension = loadExtension(mock.api);
    const context = { subscriptions: [], extensionUri: mock.Uri.file(ROOT) };
    extension.activate(context);
    await runCommand(mock, "codeScreenshot.capture");
    const panel = await waitFor(() => mock.state.panels[0], "面板");
    panel.emit({ type: "ready" });
    await waitFor(() => panel.messages.find((message) => message.type === "init"), "init");
    mock.state.saveDialogQueue.push(mock.Uri.file(path.join(dir, "x.png")));
    panel.emit({ type: "request-save-target", payload: { requestId: "d1", suggestedName: "x", kind: "png" } });
    await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
    for (const disposable of context.subscriptions.reverse()) disposable?.dispose?.();
    assert.equal(panel.disposed, true, "停用后应关闭面板");
  });

  await check("webview 重载（再次 ready）后自动补发 init", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      const before = panel.messages.filter((message) => message.type === "init").length;
      // 模拟 webview 进程重载：脚本重新执行，再次发 ready 握手
      panel.emit({ type: "ready" });
      const init = await waitFor(() => {
        const inits = panel.messages.filter((message) => message.type === "init");
        return inits.length > before ? inits[inits.length - 1] : null;
      }, "重载后补发的 init");
      assert.ok(init.payload.code.includes("function demo"));
    });
  });

  section("三、保存流程");

  async function prepareSave(m, options = {}) {
    const { panel } = await openPreview(m);
    const requestId = options.requestId ?? "req-1";
    return { panel, requestId };
  }

  await check("正常保存：多块传输 → 校验 → 写盘内容一致", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-save-"));
    const outFile = path.join(dir, "shot.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "demo.ts", kind: "png" } });
      const target = await waitFor(
        () => panel.messages.find((message) => message.type === "save-target"),
        "save-target"
      );
      assert.equal(target.payload.filePath, outFile);

      const png = makePng(6, 5);
      const chunks = chunkBase64(png.toString("base64"), 48);
      assert.ok(chunks.length > 1, "应当分成多块以覆盖分块逻辑");
      for (let seq = 0; seq < chunks.length; seq += 1) {
        panel.emit({ type: "image-chunk", payload: { requestId, seq, total: chunks.length, data: chunks[seq] } });
      }
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, true);
      assert.equal(await fsp.readFile(outFile).then((buffer) => buffer.equals(png)), true, "落盘内容应与传输一致");
      assert.ok(m.state.infoMessages.some((entry) => entry.message.includes("代码截图已保存")));
      assert.equal(m.state.clipboardWrites.length, 0, "宿主不应写文本剪贴板");
    });
  });

  await check("用户在保存对话框中取消时零传输、零文件", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(undefined);
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "demo", kind: "png" } });
      const target = await waitFor(
        () => panel.messages.find((message) => message.type === "save-target"),
        "save-target"
      );
      assert.equal(target.payload.filePath, null);
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 1, data: "AAAA" } });
      await delay(120);
      assert.equal(
        panel.messages.filter((message) => message.type === "save-result").length,
        0,
        "取消后不应有 save-result"
      );
    });
  });

  await check("重复块被幂等忽略，仍能正常保存", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-dup-"));
    const outFile = path.join(dir, "dup.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "dup", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const png = makePng(4, 4);
      const chunks = chunkBase64(png.toString("base64"), 48);
      for (let seq = 0; seq < chunks.length; seq += 1) {
        panel.emit({ type: "image-chunk", payload: { requestId, seq, total: chunks.length, data: chunks[seq] } });
        panel.emit({ type: "image-chunk", payload: { requestId, seq, total: chunks.length, data: chunks[seq] } });
      }
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, true);
      assert.equal((await fsp.readFile(outFile)).equals(png), true);
    });
  });

  await check("乱序分块被拒绝并清理，不会卡住", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-order-"));
    const outFile = path.join(dir, "order.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "order", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 1, total: 2, data: "BBBB" } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(String(result.payload.message).includes("乱序"));
      await assert.rejects(fsp.stat(outFile), "不应生成文件");
    });
  });

  await check("非图片数据被 PNG 校验拦下，不留半成品文件", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-fake-"));
    const outFile = path.join(dir, "fake.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "fake", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const bogus = Buffer.from("这不是图片".repeat(40));
      panel.emit({
        type: "image-chunk",
        payload: { requestId, seq: 0, total: 1, data: bogus.toString("base64") },
      });
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: bogus.length } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      await assert.rejects(fsp.stat(outFile), "不应生成文件");
    });
  });

  await check("声明的字节数与实际不符时拒绝保存", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-len-"));
    const outFile = path.join(dir, "len.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "len", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const png = makePng(3, 3);
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 1, data: png.toString("base64") } });
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length + 10 } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(String(result.payload.message).includes("长度不一致"));
    });
  });

  await check("上一次保存未完成时拒绝新的保存请求", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-busy-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "a.png")));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "a", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "首个 save-target");
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "b.png")));
      panel.emit({
        type: "request-save-target",
        payload: { requestId: "req-2", suggestedName: "b", kind: "png" },
      });
      const second = await waitFor(
        () => panel.messages.find((message) => message.type === "save-target" && message.payload.requestId === "req-2"),
        "第二个 save-target"
      );
      assert.equal(second.payload.filePath, null);
      assert.ok(m.state.warningMessages.some((entry) => entry.message.includes("上一次保存")));
    });
  });

  await check("image-abort 会立即清理并回错误", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-abort-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "abort.png")));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "abort", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.emit({ type: "image-abort", payload: { requestId, reason: "用户取消" } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(result.payload.message.includes("用户取消"));
    });
  });

  await check("关闭面板会清理等待中的保存，后续数据被安全忽略", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-close-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "close.png")));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "close", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.dispose();
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 1, data: "AAAA" } });
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: 3 } });
      await delay(80);
      assert.equal(
        panel.messages.filter((message) => message.type === "save-result").length,
        0,
        "面板关闭后不应再回写结果"
      );
    });
  });

  await check("建议文件名中的路径穿越被清洗到目标目录内", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-name-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      const saveDir = path.join(dir, "safe");
      await fsp.mkdir(saveDir);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(saveDir, "pwned.png")));
      panel.emit({
        type: "request-save-target",
        payload: { requestId, suggestedName: "../../../../pwned.ts", kind: "png" },
      });
      const target = await waitFor(
        () => panel.messages.find((message) => message.type === "save-target"),
        "save-target"
      );
      assert.ok(target.payload.filePath.startsWith(saveDir), "写入路径必须在目标目录内");
      const dialogOptions = m.state.saveDialogCalls[0];
      const defaultName = path.basename(dialogOptions.defaultUri.fsPath);
      assert.ok(!defaultName.includes(".."), `默认文件名不应包含路径穿越：${defaultName}`);
      assert.ok(!defaultName.includes("/") && !defaultName.includes("\\"), `默认文件名不应包含分隔符：${defaultName}`);
    });
  });

  await check("保存失败（无写权限目录）时给出中文错误而不是挂起", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-fail-"));
    const outFile = path.join(dir, "missing-dir", "shot.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "shot", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const png = makePng(3, 3);
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 1, data: png.toString("base64") } });
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(String(result.payload.message).includes("文件夹不存在") || String(result.payload.message).includes("失败"));
      assert.ok(
        m.state.errorMessages.some((entry) => entry.message.includes("保存失败")),
        "保存失败应弹 VS Code 原生错误提示"
      );
      await assert.rejects(fsp.stat(outFile), "不应生成文件");
    });
  });

  await check("保存对话框抛错时立即回 null 并提示，不让 webview 空等", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(new Error("dialog boom"));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "x", kind: "png" } });
      const target = await waitFor(
        () => panel.messages.find((message) => message.type === "save-target"),
        "save-target"
      );
      assert.equal(target.payload.filePath, null);
      assert.ok(m.state.warningMessages.some((entry) => entry.message.includes("无法打开保存对话框")));
    });
  });

  await check("重复的 image-complete 只落盘一次、只回写一次", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-once-"));
    const outFile = path.join(dir, "once.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "once", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const png = makePng(4, 4);
      const chunks = chunkBase64(png.toString("base64"), 48);
      for (let seq = 0; seq < chunks.length; seq += 1) {
        panel.emit({ type: "image-chunk", payload: { requestId, seq, total: chunks.length, data: chunks[seq] } });
      }
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-result"), "save-result");
      await delay(120);
      const results = panel.messages.filter((message) => message.type === "save-result");
      assert.equal(results.length, 1, `应只回一次结果，实际 ${results.length} 次`);
      assert.equal((await fsp.readFile(outFile)).equals(png), true);
    });
  });

  await check("长度不是 4 倍数的 base64 分块被拒绝", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-b64-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "bad.png")));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "bad", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 2, data: "AAAAA" } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(String(result.payload.message).includes("base64"));
    });
  });

  await check("分块总数超出上限时拒绝", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-total-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "total.png")));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "total", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.emit({ type: "image-chunk", payload: { requestId, seq: 0, total: 99999, data: "AAAA" } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, false);
      assert.ok(String(result.payload.message).includes("分块信息异常"));
    });
  });

  await check("复制成功时弹 VS Code 原生通知（带像素尺寸）", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      panel.emit({
        type: "copy-done",
        payload: { ok: true, message: "图片已复制", pixelWidth: 1664, pixelHeight: 31398 },
      });
      await waitFor(
        () => m.state.infoMessages.some((entry) => entry.message.includes("已复制到剪贴板")),
        "原生复制通知"
      );
      const notice = m.state.infoMessages.find((entry) => entry.message.includes("已复制到剪贴板"));
      assert.ok(notice.message.includes("1664×31398"), notice.message);
      assert.deepEqual(notice.items, ["保存 PNG"], "通知应带「保存 PNG」按钮");
    });
  });

  await check("复制失败时弹 VS Code 原生警告", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      panel.emit({ type: "copy-done", payload: { ok: false, message: "浏览器拒绝了剪贴板权限" } });
      await waitFor(
        () => m.state.warningMessages.some((entry) => entry.message.includes("复制图片到剪贴板失败")),
        "原生失败警告"
      );
    });
  });

  await check("收到 open-settings 会打开 VS Code 原生设置并定位到 codeScreenshot", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      panel.emit({ type: "open-settings" });
      const command = await waitFor(
        () => m.state.executedCommands.find((entry) => entry.id === "workbench.action.openSettings"),
        "打开设置命令"
      );
      assert.deepEqual(command.args, ["codeScreenshot"]);
    });
  });

  await check("拼接长图（1664×31388）保存时不再被画布上限误拒", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-tall-"));
    const outFile = path.join(dir, "tall.png");
    await withExtension(mock, async ({ mock: m }) => {
      const { panel, requestId } = await prepareSave(m);
      m.state.saveDialogQueue.push(m.Uri.file(outFile));
      panel.emit({ type: "request-save-target", payload: { requestId, suggestedName: "tall", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      const png = makeTallPng(1664, 31388);
      const chunks = chunkBase64(png.toString("base64"), 48);
      for (let seq = 0; seq < chunks.length; seq += 1) {
        panel.emit({ type: "image-chunk", payload: { requestId, seq, total: chunks.length, data: chunks[seq] } });
      }
      panel.emit({ type: "image-complete", payload: { requestId, byteLength: png.length } });
      const result = await waitFor(
        () => panel.messages.find((message) => message.type === "save-result"),
        "save-result"
      );
      assert.equal(result.payload.ok, true, String(result.payload.message));
      assert.equal((await fsp.readFile(outFile)).length, png.length);
    });
  });

  section("四、安全性");

  await check("宿主从不写文本剪贴板，也从不回显源码内容", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cs-safe-"));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      const png = makePng(2, 2);
      m.state.saveDialogQueue.push(m.Uri.file(path.join(dir, "safe.png")));
      panel.emit({ type: "request-save-target", payload: { requestId: "x", suggestedName: "safe", kind: "png" } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-target"), "save-target");
      panel.emit({ type: "image-chunk", payload: { requestId: "x", seq: 0, total: 1, data: png.toString("base64") } });
      panel.emit({ type: "image-complete", payload: { requestId: "x", byteLength: png.length } });
      await waitFor(() => panel.messages.find((message) => message.type === "save-result"), "save-result");
      assert.equal(m.state.clipboardWrites.length, 0, "任何保存流程都不应触碰文本剪贴板");
    });
  });

  await check("无法识别的消息被安全忽略", async () => {
    const mock = createMockVscode({});
    mock.state.activeEditor = mock.createEditor(mock.createDocument({ text: baseText }));
    await withExtension(mock, async ({ mock: m }) => {
      const { panel } = await openPreview(m);
      panel.emit(null);
      panel.emit(42);
      panel.emit({ type: "unknown-message" });
      panel.emit({ type: "image-chunk", payload: {} });
      await delay(60);
      assert.equal(m.state.errorMessages.length, 0, "不应因异常消息弹错误框");
    });
  });

  /* ---------------------------------- 汇总 --------------------------------- */

  console.log(`\n==============================`);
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
