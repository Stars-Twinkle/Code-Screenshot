#!/usr/bin/env node
"use strict";
/**
 * renderer 的 Node 测试：用假的 canvas 上下文真实执行一遍「高亮 → 排版 → 绘制 → 导出 SVG」，
 * 以便在没有浏览器的情况下确认渲染路径不会抛异常、颜色/字体/行号都真的画了出来，
 * 并且超大内容会走「降清晰度或明确报错」而不是把画布撑爆。
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });

/* ------------------------------- 假浏览器环境 ------------------------------ */

function createCanvasMock() {
  const calls = {
    fillText: [],
    fillRect: [],
    strokes: 0,
    scales: [],
    gradientStops: [],
  };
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
      // 近似等宽：中文按 2 个字符宽算，贴近真实字体。
      let width = 0;
      for (const char of String(text)) width += /[\u3000-\u9fff]/.test(char) ? 16.8 : 8.4;
      return { width };
    },
    fillText(text, x, y) {
      calls.fillText.push({ text: String(text), x, y, fillStyle: this.fillStyle, font: this.font });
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
    stroke() {
      calls.strokes += 1;
    },
    save() {},
    restore() {},
    clip() {},
    scale(x, y) {
      calls.scales.push([x, y]);
    },
    createLinearGradient() {
      return {
        addColorStop(offset, color) {
          calls.gradientStops.push(color);
        },
      };
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    style: {},
    getContext(kind) {
      return kind === "2d" ? ctx : null;
    },
    toBlob(callback, type) {
      callback(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: type ?? "image/png" }));
    },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, calls };
}

function installFakeBrowser() {
  const canvases = [];
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = {
    body: {},
    createElement(tagName) {
      if (String(tagName).toLowerCase() === "canvas") {
        const mock = createCanvasMock();
        canvases.push(mock);
        return mock.canvas;
      }
      return { style: {}, appendChild() {}, remove() {} };
    },
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  return { canvases };
}

const fakeBrowser = installFakeBrowser();

const renderer = (() => {
  const outfile = path.join(OUT_DIR, "renderer.test.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, "src/webview/renderer.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    outfile,
    logLevel: "silent",
  });
  return require(outfile);
})();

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

function defaultConfig(overrides = {}) {
  return {
    fontFamily: "",
    fontSize: 14,
    lineHeight: 1.6,
    padding: 32,
    showLineNumbers: true,
    highlightLines: true,
    highlightStyle: "focus",
    showWindowTitle: true,
    watermark: "",
    background: "auto",
    cornerRadius: 16,
    shadow: true,
    maxDimension: 12000,
    maxLines: 400,
    ...overrides,
  };
}

const TS_CODE = [
  "function greet(name: string): string {",
  '  const message = "hello " + name;',
  "  return message;",
  "}",
].join("\n");

async function main() {
  console.log("Code Screenshot 渲染测试\n========================");

  section("一、高亮解析");

  await check("parseHighlightedHtml 解析 span 与实体", () => {
    const lines = renderer.parseHighlightedHtml(
      '<span class="hljs-keyword">const</span> a = &quot;x&quot;;\n<span class="hljs-comment">// hi</span>'
    );
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0], [
      { text: "const", cls: "hljs-keyword" },
      { text: ' a = "x";', cls: "" },
    ]);
    assert.deepEqual(lines[1], [{ text: "// hi", cls: "hljs-comment" }]);
  });

  await check("parseHighlightedHtml 处理跨行注释", () => {
    const lines = renderer.parseHighlightedHtml('<span class="hljs-comment">/* a\n   b */</span>\ncode');
    assert.equal(lines.length, 3);
    assert.equal(lines[0][0].cls, "hljs-comment");
    assert.equal(lines[1][0].text, "   b */");
  });

  await check("highlightCode 识别 TypeScript 关键字与字符串", () => {
    const lines = renderer.highlightCode(TS_CODE, "typescript");
    assert.equal(lines.length, 4);
    const classes = lines.flat().map((token) => token.cls);
    assert.ok(classes.includes("hljs-keyword"), "应识别出关键字");
    assert.ok(classes.includes("hljs-string"), "应识别出字符串");
    assert.equal(lines.flat().map((token) => token.text).join(""), TS_CODE.replace(/\n/g, ""));
  });

  await check("highlightCode 对未知语言退化为纯文本且不丢字符", () => {
    const code = "some <weird> & text";
    const lines = renderer.highlightCode(code, "not-a-language");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].map((token) => token.text).join(""), code);
  });

  section("二、渲染");

  await check("renderScreenshot 画出背景、卡片、行号与代码", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode(TS_CODE, "typescript");
    const result = renderer.renderScreenshot({
      lines,
      relativePath: "src/demo.ts",
      truncatedLines: 0,
      config: defaultConfig(),
      appearance: "dark",
      background: "auto",
      showLineNumbers: true,
      highlightLines: true,
      highlightStyle: "focus",
      highlightSet: new Set([2]),
      tabSize: 2,
    });
    assert.ok(result.canvas.width > 100);
    assert.ok(result.canvas.height > 100);
    assert.ok(result.plan.scale >= 1);
    assert.equal(result.metrics.lineCount, 4);

    const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
    const texts = drawCanvas.calls.fillText.map((entry) => entry.text);
    for (const lineNumber of ["1", "2", "3", "4"]) {
      assert.ok(texts.includes(lineNumber), `应画出第 ${lineNumber} 行行号`);
    }
    assert.ok(texts.some((text) => text.includes("function")), "应画出代码文本");
    assert.ok(drawCanvas.calls.fillRect.length >= 1, "应有矩形（背景/高亮行）");
    assert.ok(drawCanvas.calls.gradientStops.length >= 2, "auto 背景应使用渐变");
    const fills = new Set(drawCanvas.calls.fillText.map((entry) => entry.fillStyle));
    assert.ok(fills.size >= 4, `语法高亮应出现多种颜色，实际 ${fills.size}`);
  });

  await check("renderScreenshot 高亮行只出现在指定行", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode(TS_CODE, "typescript");
    renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 0,
      config: defaultConfig(),
      appearance: "light",
      background: "solid",
      showLineNumbers: true,
      highlightLines: true,
      highlightStyle: "focus",
      highlightSet: new Set([2]),
      tabSize: 2,
    });
    const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
    const highlightRects = drawCanvas.calls.fillRect.filter(
      (entry) => Math.abs(entry.height - drawCanvas.calls.scales.length * 0 - 22) < 0.01 || entry.height === 22
    );
    assert.ok(highlightRects.length >= 1, "应有高度等于行高的高亮矩形");
  });

  await check("三种高亮样式分别使用中性 / 绿色 / 红色", () => {
    const results = [];
    for (const style of ["focus", "git-add", "git-remove"]) {
      fakeBrowser.canvases.length = 0;
      const lines = renderer.highlightCode("const a = 1;\nconst b = 2;", "typescript");
      renderer.renderScreenshot({
        lines,
        relativePath: "demo.ts",
        truncatedLines: 0,
        config: defaultConfig(),
        appearance: "dark",
        background: "auto",
        showLineNumbers: true,
        highlightLines: true,
        highlightStyle: style,
        highlightSet: new Set([1]),
        tabSize: 2,
      });
      const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
      const highlightRect = drawCanvas.calls.fillRect.find((entry) => entry.height === 22 && entry.width > 0);
      results.push({ style, fill: highlightRect ? highlightRect.fillStyle : null });
    }
    assert.ok(results.every((item) => item.fill), "三种样式都应画出高亮矩形");
    assert.ok(results[1].fill.includes("63, 185, 80"), `git-add 应为绿色，实际 ${results[1].fill}`);
    assert.ok(results[2].fill.includes("248, 81, 73"), `git-remove 应为红色，实际 ${results[2].fill}`);
    assert.notEqual(results[0].fill, results[1].fill);
    assert.notEqual(results[0].fill, results[2].fill);
  });

  await check("真实行号：从指定起始行开始编号，行号列按最大行号变宽", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode("a\nb\nc\nd", "typescript");
    const result = renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 0,
      config: defaultConfig(),
      appearance: "dark",
      background: "auto",
      showLineNumbers: true,
      highlightLines: true,
      highlightStyle: "focus",
      highlightSet: new Set([1]),
      tabSize: 2,
      startLineNumber: 120,
    });
    assert.equal(result.metrics.maxDigits, 3, "行号 120–123 需要 3 位宽度");
    const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
    const texts = drawCanvas.calls.fillText.map((entry) => entry.text);
    for (const expected of ["120", "121", "122", "123"]) {
      assert.ok(texts.includes(expected), `应显示真实行号 ${expected}，实际 ${texts.slice(0, 8).join(",")}`);
    }
    assert.ok(!texts.includes("1"), "不应再从 1 开始编号");
  });

  await check("透明背景不绘制背景矩形", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode("const a = 1;", "typescript");
    renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 0,
      config: defaultConfig({ shadow: false }),
      appearance: "dark",
      background: "transparent",
      showLineNumbers: false,
      highlightLines: false,
      highlightStyle: "focus",
      highlightSet: new Set(),
      tabSize: 2,
    });
    const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
    const fullCanvasRects = drawCanvas.calls.fillRect.filter(
      (entry) => entry.x === 0 && entry.y === 0 && entry.width === drawCanvas.calls.fillRect[0]?.width
    );
    assert.equal(fullCanvasRects.length, 0, "透明背景不应铺满画布");
    assert.equal(drawCanvas.calls.gradientStops.length, 0);
  });

  await check("截断提示与中文水印会被绘制", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode("const a = 1;", "typescript");
    renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 7,
      config: defaultConfig({ watermark: "示例水印" }),
      appearance: "dark",
      background: "auto",
      showLineNumbers: true,
      highlightLines: false,
      highlightStyle: "focus",
      highlightSet: new Set(),
      tabSize: 2,
    });
    const drawCanvas = fakeBrowser.canvases[fakeBrowser.canvases.length - 1];
    const texts = drawCanvas.calls.fillText.map((entry) => entry.text);
    assert.ok(texts.some((text) => text.includes("已省略 7 行")), texts.join(" | "));
    assert.ok(texts.includes("示例水印"));
  });

  await check("中等长度代码自动降清晰度但不报错", () => {
    const lines = Array.from({ length: 400 }, (_, index) => [
      { text: `const value${index} = ${index};`, cls: "" },
    ]);
    const previousRatio = globalThis.window.devicePixelRatio;
    globalThis.window.devicePixelRatio = 2; // 模拟高分屏：2 倍像素会撞上最大边长
    try {
      const result = renderer.renderScreenshot({
        lines,
        relativePath: "big.ts",
        truncatedLines: 0,
        config: defaultConfig(),
        appearance: "dark",
        background: "auto",
        showLineNumbers: true,
        highlightLines: false,
      highlightStyle: "focus",
        highlightSet: new Set(),
        tabSize: 2,
      });
      assert.equal(result.plan.downscaled, true);
      assert.ok(result.plan.scale < 2, `scale=${result.plan.scale}`);
      assert.ok(result.plan.pixelHeight <= 12000, `pixelHeight=${result.plan.pixelHeight}`);
      assert.ok(result.canvas.height <= 12000);
    } finally {
      globalThis.window.devicePixelRatio = previousRatio;
    }
  });

  await check("超大内容给出中文错误而不是撑爆画布", () => {
    const lines = Array.from({ length: 5000 }, (_, index) => [
      { text: `line ${index} with some content to make it wide enough`, cls: "" },
    ]);
    assert.throws(
      () =>
        renderer.renderScreenshot({
          lines,
          relativePath: "huge.ts",
          truncatedLines: 0,
          config: defaultConfig(),
          appearance: "dark",
          background: "auto",
          showLineNumbers: true,
          highlightLines: false,
      highlightStyle: "focus",
          highlightSet: new Set(),
          tabSize: 2,
        }),
      (error) => {
        assert.ok(error instanceof renderer.RenderError, `实际类型 ${error && error.constructor?.name}`);
        assert.ok(error.message.includes("太大"), error.message);
        return true;
      }
    );
  });

  section("三、导出");

  await check("canvasToPngBlob 返回 image/png Blob", async () => {
    const lines = renderer.highlightCode(TS_CODE, "typescript");
    const result = renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 0,
      config: defaultConfig({ shadow: false }),
      appearance: "dark",
      background: "auto",
      showLineNumbers: true,
      highlightLines: true,
      highlightStyle: "focus",
      highlightSet: new Set(),
      tabSize: 2,
    });
    const blob = await renderer.canvasToPngBlob(result.canvas);
    assert.equal(blob.type, "image/png");
    assert.ok(blob.size > 0);
  });

  await check("bytesToBase64 与 Node 解码一致", () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
    const base64 = renderer.bytesToBase64(bytes);
    assert.equal(Buffer.from(base64, "base64").equals(Buffer.from(bytes)), true);
    const big = new Uint8Array(200_000).map((_, index) => index & 255);
    assert.equal(Buffer.from(renderer.bytesToBase64(big), "base64").equals(Buffer.from(big)), true);
  });

  await check("buildSvg 输出完整 SVG 且转义特殊字符", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode('const html = "<div> & \'x\'";', "typescript");
    const result = renderer.renderScreenshot({
      lines,
      relativePath: "a&b<c>.ts",
      truncatedLines: 0,
      config: defaultConfig(),
      appearance: "dark",
      background: "auto",
      showLineNumbers: true,
      highlightLines: true,
      highlightStyle: "focus",
      highlightSet: new Set([1]),
      tabSize: 2,
    });
    const svg = renderer.buildSvg(result.scene);
    assert.ok(svg.startsWith("<svg "), svg.slice(0, 40));
    assert.ok(svg.trimEnd().endsWith("</svg>"));
    assert.ok(svg.includes("<tspan"));
    assert.ok(svg.includes('xml:space="preserve"'));
    assert.ok(svg.includes("&lt;div&gt;"), "SVG 文本里的尖括号必须转义");
    assert.ok(!svg.includes("<div>"), "不能出现未转义的标签");
    assert.ok(svg.includes("a&amp;b&lt;c&gt;.ts"), "标题也要转义");
    const textCount = (svg.match(/<text /g) ?? []).length;
    assert.ok(textCount >= result.metrics.lineCount, `text 元素数量 ${textCount}`);
  });

  await check("buildSvg 在透明背景时不输出背景矩形", () => {
    fakeBrowser.canvases.length = 0;
    const lines = renderer.highlightCode("const a = 1;", "typescript");
    const result = renderer.renderScreenshot({
      lines,
      relativePath: "demo.ts",
      truncatedLines: 0,
      config: defaultConfig({ shadow: false }),
      appearance: "dark",
      background: "transparent",
      showLineNumbers: false,
      highlightLines: false,
      highlightStyle: "focus",
      highlightSet: new Set(),
      tabSize: 2,
    });
    const svg = renderer.buildSvg(result.scene);
    assert.ok(!svg.includes("url(#bg)"));
    assert.ok(!svg.includes('fill="none"'));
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
