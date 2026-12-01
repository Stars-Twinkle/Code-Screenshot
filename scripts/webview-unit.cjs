#!/usr/bin/env node
"use strict";
/**
 * webview 纯逻辑测试（不需要浏览器）：
 *  - layout：尺寸计算、画布像素上限守卫、分块；
 *  - clipboard：复制图片的优先级与回退路径。
 *
 * 重点断言「复制出来只会是图片，绝不会是源代码」，以及「任何一条路径都有超时、
 * 不会永久停在正在复制」。
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });

function bundle(entry, name) {
  const outfile = path.join(OUT_DIR, name);
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
}

const layout = bundle("src/webview/layout.ts", "layout.test.cjs");
const clipboard = bundle("src/webview/clipboard.ts", "clipboard.test.cjs");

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

/* ------------------------------ DOM / 剪贴板 mock ------------------------------ */

function createElementMock(tagName, state) {
  const node = {
    tagName: tagName.toUpperCase(),
    style: {},
    children: [],
    attributes: {},
    contentEditable: "false",
    parentNode: null,
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((item) => item !== this);
      this.parentNode = null;
    },
    focus() {
      state.document.activeElement = this;
    },
    // 隔离 DOM 里故意没有任何文本节点：元素 textContent 恒为空。
    get textContent() {
      return "";
    },
  };
  if (node.tagName === "IMG") {
    node.decode = async () => undefined;
  }
  return node;
}

function createClipboardEnv(options = {}) {
  const state = {
    clipboardWrites: [],
    writeTextCalls: 0,
    execCommandCalls: 0,
    execResult: options.execResult ?? true,
    removedRanges: 0,
    execSelectedTag: null,
    execHostTexts: [],
    document: null,
  };

  const selection = {
    ranges: [],
    removeAllRanges() {
      state.removedRanges += 1;
      this.ranges = [];
    },
    addRange(range) {
      this.ranges.push(range);
    },
  };

  const documentMock = {
    body: {
      children: [],
      appendChild(node) {
        node.parentNode = this;
        this.children.push(node);
        return node;
      },
    },
    activeElement: null,
    createElement(tagName) {
      return createElementMock(tagName, state);
    },
    createRange() {
      return {
        node: null,
        selectNode(node) {
          this.node = node;
        },
      };
    },
    execCommand(command) {
      state.execCommandCalls += 1;
      assert.equal(command, "copy");
      state.execSelectedTag = selection.ranges[0]?.node?.tagName ?? null;
      state.execHostTexts = documentMock.body.children.map((child) => child.textContent ?? "");
      return state.execResult;
    },
  };
  state.document = documentMock;

  const clipboardApi =
    options.noClipboardApi === true
      ? undefined
      : {
          write: async (items) => {
            if (options.writeBehavior === "hang") {
              await new Promise(() => {
                /* 永不 resolve，模拟宿主剪贴板挂起 */
              });
            }
            if (options.writeBehavior === "throw") {
              const error = new Error("denied");
              error.name = "NotAllowedError";
              throw error;
            }
            // 真实 ClipboardItem 的 write 会等待其中的 Promise<Blob>，这里同样模拟，
            // 否则「Promise 数据源」用例会误判为写入方没有等待编码完成。
            for (const item of items) {
              if (!item || !item.items) continue;
              for (const value of Object.values(item.items)) {
                await Promise.resolve(value);
              }
            }
            state.clipboardWrites.push(items);
          },
          writeText: async () => {
            state.writeTextCalls += 1;
          },
        };

  const ClipboardItemCtor =
    options.noClipboardItem === true
      ? undefined
      : class ClipboardItemMock {
          constructor(items) {
            this.items = items;
          }
        };

  const env = {
    clipboard: clipboardApi,
    ClipboardItemCtor,
    document: documentMock,
    window: { getSelection: () => selection },
    timeoutMs: options.timeoutMs ?? 200,
    blobToDataUrl: async () => "data:image/png;base64,AAAA",
  };

  return { env, state, selection, documentMock };
}

function pngBlob(bytes = 32) {
  return new Blob([new Uint8Array(bytes).fill(7)], { type: "image/png" });
}

/* ---------------------------------- 用例 ---------------------------------- */

async function main() {
  console.log("Code Screenshot webview 逻辑测试\n================================");

  section("一、布局与画布上限");

  const measure = (text) => [...text].length * 8;

  await check("computeMetrics 计算卡片与画布尺寸", () => {
    const lines = [[{ text: "abc", cls: "" }], [{ text: "def", cls: "" }], [{ text: "ghi", cls: "" }]];
    const metrics = layout.computeMetrics({
      lines,
      measure,
      fontSize: 14,
      lineHeightRatio: 1.6,
      padding: 32,
      showLineNumbers: true,
      showWindowTitle: true,
      shadow: true,
      cornerRadius: 16,
      truncatedLines: 0,
      watermark: "",
    });
    assert.equal(metrics.lineHeight, 22);
    assert.equal(metrics.maxDigits, 1);
    assert.equal(metrics.gutterWidth, 34);
    assert.equal(metrics.contentWidth, 56);
    assert.equal(metrics.cardWidth, 64 + 34 + 56);
    assert.equal(metrics.titleHeight, 34);
    assert.equal(metrics.footerHeight, 0);
    assert.equal(metrics.cardHeight, 64 + 34 + 66);
    assert.equal(metrics.margin, 32);
    assert.equal(metrics.canvasWidth, metrics.cardWidth + 64);
    assert.equal(metrics.canvasHeight, metrics.cardHeight + 64);
  });

  await check("computeMetrics 关闭行号/标题后不收行号列与标题栏", () => {
    const metrics = layout.computeMetrics({
      lines: [[{ text: "x", cls: "" }]],
      measure,
      fontSize: 14,
      lineHeightRatio: 1.5,
      padding: 20,
      showLineNumbers: false,
      showWindowTitle: false,
      shadow: false,
      cornerRadius: 0,
      truncatedLines: 0,
      watermark: "",
    });
    assert.equal(metrics.gutterWidth, 0);
    assert.equal(metrics.titleHeight, 0);
    assert.equal(metrics.margin, 8);
  });

  await check("computeMetrics 为截断提示与水印预留底部空间", () => {
    const metrics = layout.computeMetrics({
      lines: [[{ text: "x", cls: "" }]],
      measure,
      fontSize: 14,
      lineHeightRatio: 1.5,
      padding: 20,
      showLineNumbers: true,
      showWindowTitle: true,
      shadow: true,
      cornerRadius: 12,
      truncatedLines: 3,
      watermark: "@demo",
    });
    assert.ok(metrics.footerHeight > 0);
  });

  await check("expandLine 按列宽展开制表符", () => {
    assert.deepEqual(layout.expandLine([{ text: "\tif", cls: "" }], 4), [{ text: "    if", cls: "" }]);
    assert.deepEqual(layout.expandLine([{ text: "a\tb", cls: "" }], 4), [{ text: "a   b", cls: "" }]);
    const multi = layout.expandLine([{ text: "a", cls: "" }, { text: "\tb", cls: "" }], 4);
    assert.equal(multi.map((token) => token.text).join(""), "a   b");
  });

  await check("planSegments 固定 2 倍清晰度（与屏幕缩放无关）", () => {
    const plan = layout.planSegments({
      lineCount: 705,
      canvasWidth: 832,
      lineHeight: 22,
      padding: 28,
      titleHeight: 34,
      footerHeight: 0,
      margin: 28,
      maxDimension: 12000,
    });
    assert.ok(!("error" in plan), JSON.stringify(plan));
    assert.equal(plan.scale, 2, "长图应固定 2 倍像素");
    assert.ok(plan.linesPerSegment > 0 && plan.linesPerSegment < 500);
    assert.ok(plan.segments.length >= 2);
    assert.equal(plan.segments[plan.segments.length - 1].endLine, 705);
  });

  await check("applyDragHighlight：从未高亮行拖动会添加范围", () => {
    const result = layout.applyDragHighlight(new Set([9]), 2, 4, false);
    assert.deepEqual([...result].sort((a, b) => a - b), [2, 3, 4, 9]);
  });

  await check("applyDragHighlight：从已高亮行拖动会擦除范围", () => {
    const result = layout.applyDragHighlight(new Set([1, 2, 3, 4, 5]), 2, 4, true);
    assert.deepEqual([...result].sort((a, b) => a - b), [1, 5]);
  });

  await check("applyDragHighlight：反向拖动同样生效", () => {
    const result = layout.applyDragHighlight(new Set([3, 4, 5]), 5, 2, true);
    assert.deepEqual([...result], []);
  });

  await check("computeScalePlan 正常尺寸按设备像素比输出", () => {
    const plan = layout.computeScalePlan({
      cssWidth: 1200,
      cssHeight: 800,
      devicePixelRatio: 2,
      maxDimension: 12000,
    });
    assert.ok(!("error" in plan));
    assert.equal(plan.scale, 2);
    assert.equal(plan.pixelWidth, 2400);
    assert.equal(plan.pixelHeight, 1600);
    assert.equal(plan.downscaled, false);
    assert.equal(plan.cappedBy, "none");
  });

  await check("computeScalePlan 超长图自动降清晰度并落在上限内", () => {
    const plan = layout.computeScalePlan({
      cssWidth: 1200,
      cssHeight: 20000,
      devicePixelRatio: 2,
      maxDimension: 12000,
    });
    assert.ok(!("error" in plan));
    assert.ok(plan.scale < 1, `scale=${plan.scale}`);
    assert.ok(plan.pixelHeight <= 12000 + 1, `pixelHeight=${plan.pixelHeight}`);
    assert.equal(plan.downscaled, true);
    assert.equal(plan.cappedBy, "dimension");
  });

  await check("computeScalePlan 遵守硬上限 16384，绝不越界", () => {
    const plan = layout.computeScalePlan({
      cssWidth: 3000,
      cssHeight: 30000,
      devicePixelRatio: 1,
      maxDimension: 16384,
    });
    assert.ok(!("error" in plan));
    assert.ok(plan.pixelHeight <= 16384, `pixelHeight=${plan.pixelHeight}`);
    assert.ok(plan.pixelWidth <= 16384);
  });

  await check("computeScalePlan 触发面积上限时标记 cappedBy=area", () => {
    const plan = layout.computeScalePlan({
      cssWidth: 6000,
      cssHeight: 6000,
      devicePixelRatio: 1,
      maxDimension: 16384,
      maxArea: 10_000_000,
    });
    assert.ok(!("error" in plan));
    assert.equal(plan.cappedBy, "area");
    assert.ok(plan.pixelWidth * plan.pixelHeight <= 10_000_000 + 1);
  });

  await check("computeScalePlan 内容实在太大时返回中文错误而不是硬画", () => {
    const plan = layout.computeScalePlan({
      cssWidth: 100000,
      cssHeight: 100000,
      devicePixelRatio: 2,
      maxDimension: 16384,
    });
    assert.ok("error" in plan);
    assert.ok(plan.error.includes("太大"), plan.error);
  });

  await check("computeScalePlan 拒绝非法尺寸", () => {
    assert.ok("error" in layout.computeScalePlan({ cssWidth: 0, cssHeight: 10, devicePixelRatio: 1, maxDimension: 8000 }));
    assert.ok("error" in layout.computeScalePlan({ cssWidth: NaN, cssHeight: 10, devicePixelRatio: 1, maxDimension: 8000 }));
  });

  await check("chunkString 分块后可无损还原", () => {
    const value = "abcdefghij";
    const chunks = layout.chunkString(value, 3);
    assert.deepEqual(chunks, ["abc", "def", "ghi", "j"]);
    assert.equal(chunks.join(""), value);
  });

  await check("chunkString 拒绝非法块大小", () => {
    assert.throws(() => layout.chunkString("abc", 0));
    assert.throws(() => layout.chunkString("abc", Number.NaN));
  });

  section("二、复制图片（核心回归）");

  await check("首选路径只写图片 + 固定说明，绝不写源码", async () => {
    const { env, state } = createClipboardEnv();
    const result = await clipboard.copyImageToClipboard(pngBlob(), env);
    assert.equal(result.ok, true);
    assert.equal(result.method, "clipboard-image");
    assert.equal(state.clipboardWrites.length, 1);
    const item = state.clipboardWrites[0][0];
    assert.ok(item.items["image/png"], "必须包含 image/png");
    const text = await item.items["text/plain"].text();
    assert.equal(text, "Code Screenshot 图片");
    assert.ok(!text.includes("function"), "文本槽位不能混入源码");
    assert.equal(state.writeTextCalls, 0, "不能调用 clipboard.writeText");
    assert.equal(state.execCommandCalls, 0, "首选成功时不应走 execCommand");
    assert.ok(state.removedRanges >= 1, "复制前必须先清选区");
  });

  await check("支持 Promise<Blob> 数据源（用户手势内先构造 ClipboardItem）", async () => {
    const { env, state } = createClipboardEnv();
    let resolved = false;
    const pending = new Promise((resolve) => {
      setTimeout(() => {
        resolved = true;
        resolve(pngBlob());
      }, 20);
    });
    const result = await clipboard.copyImageToClipboard(pending, env);
    assert.equal(result.ok, true);
    assert.equal(resolved, true, "写入前应等待图片编码完成");
    assert.equal(state.clipboardWrites.length, 1);
    assert.equal(state.writeTextCalls, 0);
  });

  await check("图片数据 Promise 失败时返回错误而不是挂起", async () => {
    const { env } = createClipboardEnv({ noClipboardApi: true, timeoutMs: 100 });
    const failed = Promise.reject(new Error("编码失败"));
    const result = await clipboard.copyImageToClipboard(failed, env);
    assert.equal(result.ok, false);
    assert.ok(result.message.length > 0);
  });

  await check("图片数据 Promise 永不 resolve 时按超时返回", async () => {
    const { env } = createClipboardEnv({ noClipboardApi: true, timeoutMs: 60 });
    const hanging = new Promise(() => {
      /* 永不 resolve */
    });
    const startedAt = Date.now();
    const result = await clipboard.copyImageToClipboard(hanging, env);
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false);
    assert.ok(elapsed < 2000, `耗时 ${elapsed}ms，说明超时生效`);
  });

  await check("多类型写入失败时回退为只写图片", async () => {
    const { env, state } = createClipboardEnv();
    const originalWrite = env.clipboard.write;
    let attempt = 0;
    env.clipboard.write = async (items) => {
      attempt += 1;
      if (attempt === 1) {
        const error = new Error("multi type not supported");
        error.name = "NotAllowedError";
        throw error;
      }
      return originalWrite(items);
    };
    const result = await clipboard.copyImageToClipboard(pngBlob(), env);
    assert.equal(result.ok, true);
    assert.equal(result.method, "clipboard-image-only");
    assert.equal(state.writeTextCalls, 0);
  });

  await check("剪贴板 API 挂起时按超时回退，不会永久卡住", async () => {
    const startedAt = Date.now();
    const { env, state } = createClipboardEnv({ writeBehavior: "hang", timeoutMs: 60 });
    const result = await clipboard.copyImageToClipboard(pngBlob(), env);
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.method, "legacy-image");
    assert.ok(elapsed < 2000, `耗时 ${elapsed}ms，说明超时生效`);
    assert.equal(state.execCommandCalls, 1);
  });

  await check("旧版回退只选中一张图片，且隔离 DOM 中没有文本节点", async () => {
    const { env, state } = createClipboardEnv({ noClipboardApi: true });
    const result = await clipboard.copyImageToClipboard(pngBlob(), env);
    assert.equal(result.ok, true);
    assert.equal(result.method, "legacy-image");
    assert.equal(state.execSelectedTag, "IMG", "execCommand 选中的必须是图片而不是文本");
    assert.equal(state.execHostTexts[0], "", "隔离 DOM 中不能有任何可复制的文本");
    assert.equal(env.document.body.children.length, 0, "复制后必须移除隔离节点");
    assert.equal(state.writeTextCalls, 0);
  });

  await check("所有方式都失败时返回明确中文错误", async () => {
    const { env } = createClipboardEnv({ writeBehavior: "throw", noClipboardApi: false, execResult: false });
    const result = await clipboard.copyImageToClipboard(pngBlob(), env);
    assert.equal(result.ok, false);
    assert.ok(result.message.length > 0);
    assert.ok(!/^Error$/.test(result.message), "错误信息要可读");
  });

  await check("超过 8MB 的图片跳过旧版回退（避免主线程卡死）", async () => {
    const { env } = createClipboardEnv({ noClipboardApi: true });
    const hugeBlob = { size: 9 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0) };
    const result = await clipboard.copyImageToClipboard(hugeBlob, env);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes("8 MB") || result.message.includes("过大"), result.message);
  });

  await check("任何路径都不会调用 clipboard.writeText", async () => {
    const scenarios = [
      createClipboardEnv(),
      createClipboardEnv({ noClipboardApi: true }),
      createClipboardEnv({ writeBehavior: "throw" }),
      createClipboardEnv({ writeBehavior: "hang", timeoutMs: 30 }),
    ];
    for (const { env, state } of scenarios) {
      await clipboard.copyImageToClipboard(pngBlob(), env);
      assert.equal(state.writeTextCalls, 0);
    }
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
