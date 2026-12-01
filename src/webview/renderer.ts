/**
 * 渲染模块：把高亮后的代码画到 canvas，或导出为 SVG。
 *
 * 针对「概率卡死」的防御都在这里：
 * - 所有坐标先按 CSS 像素算，再用 computeScalePlan 决定缩放，绝不把超限尺寸交给 canvas；
 * - 只用异步的 canvas.toBlob 生成 PNG，不用同步的 toDataURL（几百万像素时同步编码会冻结 UI）；
 * - 不依赖任何 DOM 布局/截图库（html2canvas 之类），避免 await 永远等不到回调。
 */
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import type { BackgroundPreset, HighlightStyle, ScreenshotConfig } from "../protocol";
import {
  computeMetrics,
  computeScalePlan,
  expandLine,
  type HighlightedLine,
  type Metrics,
  type ScalePlan,
} from "./layout";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("lua", lua);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("php", php);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

export type AppearancePreference = "auto" | "dark" | "light";

/** 渲染失败时抛出的错误，message 是可直接展示的中文提示。 */
export class RenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderError";
  }
}

const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  python3: "python",
  sh: "shell",
  zsh: "shell",
  shellscript: "shell",
  console: "shell",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  golang: "go",
  rs: "rust",
  md: "markdown",
  mdx: "markdown",
  yml: "yaml",
  html: "xml",
  xhtml: "xml",
  vue: "xml",
  svg: "xml",
  jsonc: "json",
  json5: "json",
  ps1: "powershell",
  pwsh: "powershell",
  kt: "kotlin",
  kts: "kotlin",
  rb: "ruby",
  docker: "dockerfile",
  text: "plaintext",
  txt: "plaintext",
  properties: "ini",
  toml: "ini",
};

function resolveLanguage(languageId: string): string | undefined {
  const id = String(languageId ?? "").toLowerCase();
  const mapped = LANGUAGE_ALIASES[id] ?? id;
  return hljs.getLanguage(mapped) ? mapped : undefined;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, entity: string) => {
    try {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        return String.fromCodePoint(parseInt(entity.slice(2), 16));
      }
      if (entity.startsWith("#")) {
        return String.fromCodePoint(parseInt(entity.slice(1), 10));
      }
      return ENTITY_MAP[entity] ?? whole;
    } catch {
      return whole;
    }
  });
}

/**
 * 把 highlight.js 产出的 HTML 拆成「行 → token」结构。
 * 纯字符串解析（不用 DOM）：更快，也能在 Node 单测里直接跑。
 */
export function parseHighlightedHtml(html: string): HighlightedLine[] {
  const lines: HighlightedLine[] = [[]];
  const classStack: string[] = [];

  const pushText = (text: string, cls: string): void => {
    if (!text) return;
    const parts = text.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      const part = parts[i];
      if (part.length > 0) lines[lines.length - 1].push({ text: part, cls });
    }
  };

  let index = 0;
  while (index < html.length) {
    const char = html[index];
    if (char === "<") {
      const tagEnd = html.indexOf(">", index);
      if (tagEnd === -1) {
        pushText(decodeEntities(html.slice(index)), classStack.join(" "));
        break;
      }
      const tag = html.slice(index + 1, tagEnd);
      if (tag.startsWith("/")) {
        classStack.pop();
      } else {
        const classMatch = /class="([^"]*)"/.exec(tag);
        classStack.push(classMatch ? classMatch[1] : "");
      }
      index = tagEnd + 1;
      continue;
    }
    const nextTag = html.indexOf("<", index);
    const raw = html.slice(index, nextTag === -1 ? html.length : nextTag);
    pushText(decodeEntities(raw), classStack.join(" "));
    index = nextTag === -1 ? html.length : nextTag;
  }

  // 代码以换行结尾时会多出一个空行，去掉以免图底部大段空白。
  if (lines.length > 1) {
    const last = lines[lines.length - 1];
    if (last.length === 0) lines.pop();
  }
  return lines;
}

/** 高亮代码；语言不支持或高亮出错时退化为纯文本，绝不因此中断渲染。 */
export function highlightCode(code: string, languageId: string): HighlightedLine[] {
  const language = resolveLanguage(languageId);
  if (!language) return parseHighlightedHtml(escapeHtml(code));
  try {
    const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    return parseHighlightedHtml(html);
  } catch {
    return parseHighlightedHtml(escapeHtml(code));
  }
}

/* -------------------------------------------------------------------------- */
/* 颜色与主题                                                                  */
/* -------------------------------------------------------------------------- */

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string, fallback: string): Rgba {
  const input = (value || "").trim();
  const parsed = parseColorValue(input);
  if (parsed) return parsed;
  return parseColorValue(fallback) ?? { r: 30, g: 30, b: 30, a: 1 };
}

function parseColorValue(input: string): Rgba | undefined {
  if (!input) return undefined;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(input);
  if (hex) {
    const raw = hex[1];
    const expand = (s: string): number => parseInt(s.length === 1 ? s + s : s, 16);
    if (raw.length === 3 || raw.length === 4) {
      return {
        r: expand(raw[0]),
        g: expand(raw[1]),
        b: expand(raw[2]),
        a: raw.length === 4 ? expand(raw[3]) / 255 : 1,
      };
    }
    if (raw.length === 6 || raw.length === 8) {
      return {
        r: parseInt(raw.slice(0, 2), 16),
        g: parseInt(raw.slice(2, 4), 16),
        b: parseInt(raw.slice(4, 6), 16),
        a: raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1,
      };
    }
    return undefined;
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i.exec(
    input
  );
  if (rgb) {
    return {
      r: Math.round(Number(rgb[1])),
      g: Math.round(Number(rgb[2])),
      b: Math.round(Number(rgb[3])),
      a: rgb[4] === undefined ? 1 : Number(rgb[4]),
    };
  }
  return undefined;
}

function toCss(color: Rgba, alpha = color.a): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${a})`;
}

function luminance(color: Rgba): number {
  const channel = (value: number): number => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

function mix(a: Rgba, b: Rgba, t: number): Rgba {
  const k = Math.max(0, Math.min(1, t));
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
    a: a.a + (b.a - a.a) * k,
  };
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

const DARK_TOKENS: Record<string, string> = {
  "hljs-keyword": "#C586C0",
  "hljs-built_in": "#4EC9B0",
  "hljs-type": "#4EC9B0",
  "hljs-literal": "#569CD6",
  "hljs-number": "#B5CEA8",
  "hljs-string": "#CE9178",
  "hljs-comment": "#6A9955",
  "hljs-doctag": "#6A9955",
  "hljs-quote": "#6A9955",
  "hljs-meta": "#569CD6",
  "hljs-title": "#DCDCAA",
  "hljs-section": "#DCDCAA",
  "hljs-function": "#DCDCAA",
  "hljs-class": "#4EC9B0",
  "hljs-variable": "#9CDCFE",
  "hljs-template-variable": "#9CDCFE",
  "hljs-attr": "#9CDCFE",
  "hljs-attribute": "#9CDCFE",
  "hljs-property": "#9CDCFE",
  "hljs-params": "#9CDCFE",
  "hljs-tag": "#569CD6",
  "hljs-name": "#569CD6",
  "hljs-regexp": "#D16969",
  "hljs-symbol": "#D7BA7D",
  "hljs-bullet": "#D7BA7D",
  "hljs-link": "#4FC1FF",
  "hljs-selector-tag": "#D7BA7D",
  "hljs-selector-class": "#D7BA7D",
  "hljs-selector-id": "#D7BA7D",
  "hljs-selector-attr": "#D7BA7D",
  "hljs-selector-pseudo": "#D7BA7D",
  "hljs-deletion": "#CE9178",
  "hljs-addition": "#B5CEA8",
  "hljs-operator": "#D4D4D4",
  "hljs-punctuation": "#D4D4D4",
  "hljs-subst": "#D4D4D4",
  "hljs-emphasis": "#D4D4D4",
  "hljs-strong": "#D4D4D4",
};

const LIGHT_TOKENS: Record<string, string> = {
  "hljs-keyword": "#AF00DB",
  "hljs-built_in": "#267F99",
  "hljs-type": "#267F99",
  "hljs-literal": "#0000FF",
  "hljs-number": "#098658",
  "hljs-string": "#A31515",
  "hljs-comment": "#008000",
  "hljs-doctag": "#008000",
  "hljs-quote": "#008000",
  "hljs-meta": "#0000FF",
  "hljs-title": "#795E26",
  "hljs-section": "#795E26",
  "hljs-function": "#795E26",
  "hljs-class": "#267F99",
  "hljs-variable": "#001080",
  "hljs-template-variable": "#001080",
  "hljs-attr": "#001080",
  "hljs-attribute": "#001080",
  "hljs-property": "#001080",
  "hljs-params": "#001080",
  "hljs-tag": "#800000",
  "hljs-name": "#800000",
  "hljs-regexp": "#811F3F",
  "hljs-symbol": "#795E26",
  "hljs-bullet": "#795E26",
  "hljs-link": "#0070C1",
  "hljs-selector-tag": "#800000",
  "hljs-selector-class": "#267F99",
  "hljs-selector-id": "#267F99",
  "hljs-selector-attr": "#267F99",
  "hljs-selector-pseudo": "#267F99",
  "hljs-deletion": "#A31515",
  "hljs-addition": "#098658",
  "hljs-operator": "#1F1F1F",
  "hljs-punctuation": "#1F1F1F",
  "hljs-subst": "#1F1F1F",
  "hljs-emphasis": "#1F1F1F",
  "hljs-strong": "#1F1F1F",
};

export interface Theme {
  kind: "dark" | "light";
  background:
    | { type: "gradient"; from: string; to: string }
    | { type: "solid"; color: string }
    | { type: "none" };
  cardBg: string;
  cardBorder: string;
  fg: string;
  gutter: string;
  gutterActive: string;
  highlightBg: string;
  titleBg: string;
  titleFg: string;
  dotRed: string;
  dotYellow: string;
  dotGreen: string;
  footer: string;
  watermark: string;
  shadowColor: string;
  tokens: Record<string, string>;
}

function readCssVar(name: string): string {
  try {
    return getComputedStyle(document.body).getPropertyValue(name).trim();
  } catch {
    return "";
  }
}

const GRADIENTS: Record<string, { from: string; to: string }> = {
  "dark-gradient": { from: "#2b5876", to: "#4e4376" },
  "light-gradient": { from: "#e0eafc", to: "#cfdef3" },
  "blue-gradient": { from: "#1e3c72", to: "#2a5298" },
  "purple-gradient": { from: "#41295a", to: "#2f0743" },
};

export function buildTheme(preset: BackgroundPreset, appearance: AppearancePreference): Theme {
  const editorBgVar = readCssVar("--vscode-editor-background");
  const editorFgVar = readCssVar("--vscode-editor-foreground");
  const editorBg = parseColor(editorBgVar, "#1e1e1e");
  const editorFg = parseColor(editorFgVar, "#d4d4d4");
  const kind: "dark" | "light" =
    appearance === "dark" ? "dark" : appearance === "light" ? "light" : luminance(editorBg) < 0.45 ? "dark" : "light";
  const isDark = kind === "dark";
  const tokens = isDark ? DARK_TOKENS : LIGHT_TOKENS;
  const fg = editorFgVar ? toCss(editorFg) : isDark ? "#d4d4d4" : "#1f1f1f";

  const cardBg = isDark ? mix(editorBg, WHITE, 0.07) : mix(editorBg, WHITE, 0.6);
  const theme: Theme = {
    kind,
    background: { type: "none" },
    cardBg: toCss(cardBg, 1),
    cardBorder: isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.10)",
    fg,
    gutter: isDark ? "rgba(255, 255, 255, 0.32)" : "rgba(0, 0, 0, 0.32)",
    gutterActive: isDark ? "#4FC1FF" : "#007ACC",
    highlightBg: isDark ? "rgba(255, 255, 255, 0.07)" : "rgba(0, 0, 0, 0.055)",
    titleBg: isDark ? "rgba(255, 255, 255, 0.035)" : "rgba(0, 0, 0, 0.025)",
    titleFg: isDark ? "rgba(255, 255, 255, 0.62)" : "rgba(0, 0, 0, 0.62)",
    dotRed: "#ff5f56",
    dotYellow: "#ffbd2e",
    dotGreen: "#27c93f",
    footer: isDark ? "rgba(255, 255, 255, 0.42)" : "rgba(0, 0, 0, 0.42)",
    watermark: isDark ? "rgba(255, 255, 255, 0.30)" : "rgba(0, 0, 0, 0.28)",
    shadowColor: isDark ? "rgba(0, 0, 0, 0.45)" : "rgba(0, 0, 0, 0.22)",
    tokens,
  };

  switch (preset) {
    case "dark-gradient":
    case "light-gradient":
    case "blue-gradient":
    case "purple-gradient": {
      const gradient = GRADIENTS[preset];
      theme.background = { type: "gradient", from: gradient.from, to: gradient.to };
      break;
    }
    case "solid":
      theme.background = { type: "solid", color: toCss(editorBg, 1) };
      break;
    case "transparent":
      theme.background = { type: "none" };
      break;
    case "auto":
    default: {
      theme.background = {
        type: "gradient",
        from: toCss(isDark ? mix(editorBg, WHITE, 0.1) : mix(editorBg, WHITE, 0.4), 1),
        to: toCss(isDark ? mix(editorBg, BLACK, 0.45) : mix(editorBg, BLACK, 0.12), 1),
      };
      break;
    }
  }
  return theme;
}

function tokenColor(theme: Theme, cls: string): string {
  if (!cls) return theme.fg;
  for (const name of cls.split(/\s+/)) {
    const color = theme.tokens[name];
    if (color) return color;
  }
  return theme.fg;
}

export interface HighlightColors {
  background: string;
  gutter: string;
}

/** 高亮行配色，对应 CodeSnap-plus 的 focus / git-add / git-remove 三种样式。 */
export function highlightColorsOf(theme: Theme, style: HighlightStyle): HighlightColors {
  switch (style) {
    case "git-add":
      return {
        background: theme.kind === "dark" ? "rgba(63, 185, 80, 0.20)" : "rgba(26, 127, 55, 0.14)",
        gutter: theme.kind === "dark" ? "#3FB950" : "#1A7F37",
      };
    case "git-remove":
      return {
        background: theme.kind === "dark" ? "rgba(248, 81, 73, 0.18)" : "rgba(207, 34, 46, 0.12)",
        gutter: theme.kind === "dark" ? "#F85149" : "#CF222E",
      };
    case "focus":
    default:
      return { background: theme.highlightBg, gutter: theme.gutterActive };
  }
}

/* -------------------------------------------------------------------------- */
/* 测量与绘制                                                                  */
/* -------------------------------------------------------------------------- */

export interface Measurer {
  measure: (text: string) => number;
}

export function resolveFontFamily(configured: string): string {
  if (configured.trim()) return configured.trim();
  const fromTheme = readCssVar("--vscode-editor-font-family");
  if (fromTheme) return fromTheme;
  return 'Consolas, "Cascadia Code", "Fira Code", "JetBrains Mono", "Courier New", monospace';
}

function createMeasurer(fontFamily: string, fontSize: number): Measurer {
  const scratch = document.createElement("canvas");
  const ctx = scratch.getContext("2d");
  const fontSpec = `${fontSize}px ${fontFamily}`;
  if (ctx) ctx.font = fontSpec;
  const cache = new Map<string, number>();
  return {
    measure(text: string): number {
      if (!text) return 0;
      const cached = cache.get(text);
      if (cached !== undefined) return cached;
      let width: number;
      if (ctx) {
        width = ctx.measureText(text).width;
      } else {
        // 极端情况下没有 2D 上下文，用等宽估算，保证还能算出尺寸。
        width = [...text].length * fontSize * 0.6;
      }
      if (cache.size > 40_000) cache.clear();
      cache.set(text, width);
      return width;
    },
  };
}

export interface RenderOptions {
  lines: HighlightedLine[];
  relativePath: string;
  truncatedLines: number;
  config: ScreenshotConfig;
  appearance: AppearancePreference;
  background: BackgroundPreset;
  showLineNumbers: boolean;
  highlightLines: boolean;
  highlightStyle: HighlightStyle;
  highlightSet: ReadonlySet<number>;
  tabSize: number;
  /** 第一行的真实行号（默认 1）。 */
  startLineNumber?: number;
}

export interface Scene {
  lines: HighlightedLine[];
  metrics: Metrics;
  theme: Theme;
  fontFamily: string;
  fontSpec: string;
  measurer: Measurer;
  relativePath: string;
  truncatedLines: number;
  shadow: boolean;
  watermark: string;
  showLineNumbers: boolean;
  highlightLines: boolean;
  highlightStyle: HighlightStyle;
  highlightSet: ReadonlySet<number>;
  scale: number;
  startLineNumber: number;
}

export interface RenderResult {
  canvas: HTMLCanvasElement;
  scene: Scene;
  metrics: Metrics;
  plan: ScalePlan;
  theme: Theme;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
  ctx.beginPath();
  if (r === 0) {
    ctx.rect(x, y, width, height);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** 把文本裁到指定宽度，超出用省略号。 */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0 || !text) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low)}…`;
}

function codeTopOf(metrics: Metrics): number {
  return metrics.margin + metrics.titleHeight + metrics.padding;
}

export interface SceneBundle {
  scene: Scene;
  metrics: Metrics;
  plan: ScalePlan;
}

/**
 * 只做测量与场景构建，不创建画布。
 * 单图渲染和「分段拼接超长图」共用它，保证两条路径样式完全一致。
 */
export function createScene(options: RenderOptions): SceneBundle {
  const fontFamily = resolveFontFamily(options.config.fontFamily);
  const fontSize = Math.round(options.config.fontSize);
  const measurer = createMeasurer(fontFamily, fontSize);
  const lines = options.lines.map((line) => expandLine(line, options.tabSize));
  if (lines.length === 0) lines.push([]);

  const metrics = computeMetrics({
    lines,
    measure: measurer.measure,
    fontSize,
    lineHeightRatio: options.config.lineHeight,
    padding: options.config.padding,
    showLineNumbers: options.showLineNumbers,
    showWindowTitle: options.config.showWindowTitle,
    shadow: options.config.shadow,
    cornerRadius: options.config.cornerRadius,
    truncatedLines: options.truncatedLines,
    watermark: options.config.watermark,
    startLineNumber: options.startLineNumber ?? 1,
  });

  const plan = computeScalePlan({
    cssWidth: metrics.canvasWidth,
    cssHeight: metrics.canvasHeight,
    devicePixelRatio: window.devicePixelRatio,
    maxDimension: options.config.maxDimension,
  });
  if ("error" in plan) throw new RenderError(plan.error);

  const theme = buildTheme(options.background, options.appearance);
  const scene: Scene = {
    lines,
    metrics,
    theme,
    fontFamily,
    fontSpec: `${fontSize}px ${fontFamily}`,
    measurer,
    relativePath: options.relativePath,
    truncatedLines: options.truncatedLines,
    shadow: options.config.shadow,
    watermark: options.config.watermark.trim(),
    showLineNumbers: options.showLineNumbers,
    highlightLines: options.highlightLines,
    highlightStyle: options.highlightStyle,
    highlightSet: options.highlightSet,
    scale: plan.scale,
    startLineNumber: options.startLineNumber ?? 1,
  };
  return { scene, metrics, plan };
}

/** 单图渲染：计算场景 → 创建画布 → 绘制。失败抛 RenderError。 */
export function renderScreenshot(options: RenderOptions): RenderResult {
  const { scene, metrics, plan } = createScene(options);
  const canvas = document.createElement("canvas");
  canvas.width = plan.pixelWidth;
  canvas.height = plan.pixelHeight;
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) {
    throw new RenderError("浏览器没有提供画布上下文，请缩小图片尺寸后重试。");
  }
  ctx.scale(plan.scale, plan.scale);
  drawScene(ctx, scene);
  return { canvas, scene, metrics, plan, theme: scene.theme };
}

/**
 * 把整个场景画到给定上下文上（坐标是整图 CSS 坐标）。
 * 超长图切片时会给上下文加 translate(0, -sliceTop)，再调用同一个函数，
 * 超出切片的部分被 canvas 自动裁掉，因此切片之间完全没有接缝。
 */
export function drawScene(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { metrics: m, theme, lines, fontSpec, measurer } = scene;
  const cardX = m.margin;
  const cardY = m.margin;

  // 1. 背景
  if (theme.background.type === "gradient") {
    const gradient = ctx.createLinearGradient(0, 0, m.canvasWidth, m.canvasHeight);
    gradient.addColorStop(0, theme.background.from);
    gradient.addColorStop(1, theme.background.to);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, m.canvasWidth, m.canvasHeight);
  } else if (theme.background.type === "solid") {
    ctx.fillStyle = theme.background.color;
    ctx.fillRect(0, 0, m.canvasWidth, m.canvasHeight);
  }

  // 2. 卡片（阴影与本体分开画，阴影不会被本体盖掉）
  if (scene.shadow) {
    ctx.save();
    ctx.shadowColor = theme.shadowColor;
    ctx.shadowBlur = 26;
    ctx.shadowOffsetY = 10;
    roundRectPath(ctx, cardX, cardY, m.cardWidth, m.cardHeight, m.radius);
    ctx.fillStyle = theme.cardBg;
    ctx.fill();
    ctx.restore();
  }
  roundRectPath(ctx, cardX, cardY, m.cardWidth, m.cardHeight, m.radius);
  ctx.fillStyle = theme.cardBg;
  ctx.fill();
  ctx.strokeStyle = theme.cardBorder;
  ctx.lineWidth = 1;
  ctx.stroke();

  // 3. 标题栏（裁剪在卡片圆角内）
  if (m.titleHeight > 0) {
    ctx.save();
    roundRectPath(ctx, cardX, cardY, m.cardWidth, m.cardHeight, m.radius);
    ctx.clip();
    ctx.fillStyle = theme.titleBg;
    ctx.fillRect(cardX, cardY, m.cardWidth, m.titleHeight);
    ctx.fillStyle = theme.cardBorder;
    ctx.fillRect(cardX, cardY + m.titleHeight - 1, m.cardWidth, 1);
    ctx.restore();

    const dotRadius = Math.max(3, Math.round(m.fontSize * 0.27));
    const dotY = cardY + m.titleHeight / 2;
    const dotStart = cardX + m.padding * 0.75;
    const dotGap = dotRadius * 3.6;
    [theme.dotRed, theme.dotYellow, theme.dotGreen].forEach((color, index) => {
      ctx.beginPath();
      ctx.arc(dotStart + index * dotGap, dotY, dotRadius, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    });

    ctx.font = `${Math.round(m.fontSize * 0.92)}px ${scene.fontFamily}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = theme.titleFg;
    const titleMaxWidth = m.cardWidth - m.padding * 2 - dotGap * 4;
    ctx.fillText(fitText(ctx, scene.relativePath, titleMaxWidth), cardX + m.cardWidth / 2, dotY + 1);
    ctx.textAlign = "left";
  }

  // 4. 代码区
  const codeTop = codeTopOf(m);
  const gutterLeft = cardX + m.padding;
  const gutterRight = gutterLeft + m.gutterWidth;
  const contentLeft = gutterRight;
  const rowWidth = m.cardWidth - m.padding * 2;
  const highlightColors = highlightColorsOf(theme, scene.highlightStyle);
  ctx.font = fontSpec;
  ctx.textBaseline = "middle";

  for (let index = 0; index < lines.length; index += 1) {
    const lineTop = codeTop + index * m.lineHeight;
    const middleY = lineTop + m.lineHeight / 2;
    // 显示行号可用真实行号；高亮集合仍以内容内的相对行号（1 起始）为准。
    const lineNumber = scene.startLineNumber + index;
    const highlighted = scene.highlightLines && scene.highlightSet.has(index + 1);
    if (highlighted) {
      ctx.fillStyle = highlightColors.background;
      ctx.fillRect(gutterLeft, lineTop, rowWidth, m.lineHeight);
    }
    if (scene.showLineNumbers) {
      ctx.textAlign = "right";
      ctx.fillStyle = highlighted ? highlightColors.gutter : theme.gutter;
      ctx.fillText(String(lineNumber), gutterRight - Math.round(m.fontSize * 0.55), middleY);
      ctx.textAlign = "left";
    }
    let x = contentLeft;
    for (const token of lines[index]) {
      if (!token.text) continue;
      ctx.fillStyle = tokenColor(theme, token.cls);
      ctx.fillText(token.text, x, middleY);
      x += measurer.measure(token.text);
    }
  }

  // 5. 底部提示与水印
  if (m.footerHeight > 0) {
    const footerY = cardY + m.cardHeight - m.padding * 0.45 - m.footerHeight * 0.35;
    ctx.font = `${Math.round(m.fontSize * 0.78)}px ${scene.fontFamily}`;
    ctx.textBaseline = "middle";
    if (scene.truncatedLines > 0) {
      ctx.textAlign = "left";
      ctx.fillStyle = theme.footer;
      ctx.fillText(`已省略 ${scene.truncatedLines} 行（可调整 codeScreenshot.maxLines）`, gutterLeft, footerY);
    }
    if (scene.watermark) {
      ctx.textAlign = "right";
      ctx.fillStyle = theme.watermark;
      ctx.fillText(scene.watermark, cardX + m.cardWidth - m.padding, footerY);
      ctx.textAlign = "left";
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 输出                                                                        */
/* -------------------------------------------------------------------------- */

/** 异步生成 PNG Blob。绝不用同步的 toDataURL，避免大图时冻结界面。 */
export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new RenderError("浏览器没有返回图片数据（画布可能超出上限），请减少行数后重试。"));
      }, "image/png");
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 生成矢量 SVG（文字仍可选、可放大）。 */
export function buildSvg(scene: Scene): string {
  const { metrics: m, theme } = scene;
  const width = Math.max(1, Math.round(m.canvasWidth * scene.scale));
  const height = Math.max(1, Math.round(m.canvasHeight * scene.scale));
  const cardX = m.margin;
  const cardY = m.margin;
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${m.canvasWidth} ${m.canvasHeight}">`
  );
  parts.push("<defs>");
  if (theme.background.type === "gradient") {
    parts.push(
      `<linearGradient id="bg" x1="0" y1="0" x2="${m.canvasWidth}" y2="${m.canvasHeight}" gradientUnits="userSpaceOnUse">` +
        `<stop offset="0" stop-color="${theme.background.from}"/>` +
        `<stop offset="1" stop-color="${theme.background.to}"/>` +
        `</linearGradient>`
    );
  }
  parts.push(
    `<clipPath id="cardClip"><rect x="${cardX}" y="${cardY}" width="${m.cardWidth}" height="${m.cardHeight}" rx="${m.radius}"/></clipPath>`
  );
  if (scene.shadow) {
    parts.push(
      `<filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">` +
        `<feDropShadow dx="0" dy="10" stdDeviation="13" flood-color="${theme.shadowColor}"/>` +
        `</filter>`
    );
  }
  parts.push("</defs>");

  if (theme.background.type === "gradient") {
    parts.push(`<rect width="${m.canvasWidth}" height="${m.canvasHeight}" fill="url(#bg)"/>`);
  } else if (theme.background.type === "solid") {
    parts.push(`<rect width="${m.canvasWidth}" height="${m.canvasHeight}" fill="${theme.background.color}"/>`);
  }

  parts.push(
    `<rect x="${cardX}" y="${cardY}" width="${m.cardWidth}" height="${m.cardHeight}" rx="${m.radius}" fill="${theme.cardBg}" stroke="${theme.cardBorder}"${
      scene.shadow ? ' filter="url(#shadow)"' : ""
    }/>`
  );

  const fontAttr = `font-family="${escapeXml(scene.fontFamily)}"`;
  if (m.titleHeight > 0) {
    parts.push(`<g clip-path="url(#cardClip)">`);
    parts.push(`<rect x="${cardX}" y="${cardY}" width="${m.cardWidth}" height="${m.titleHeight}" fill="${theme.titleBg}"/>`);
    parts.push(
      `<rect x="${cardX}" y="${cardY + m.titleHeight - 1}" width="${m.cardWidth}" height="1" fill="${theme.cardBorder}"/>`
    );
    parts.push("</g>");
    const dotRadius = Math.max(3, Math.round(m.fontSize * 0.27));
    const dotY = cardY + m.titleHeight / 2;
    const dotStart = cardX + m.padding * 0.75;
    const dotGap = dotRadius * 3.6;
    [theme.dotRed, theme.dotYellow, theme.dotGreen].forEach((color, index) => {
      parts.push(`<circle cx="${dotStart + index * dotGap}" cy="${dotY}" r="${dotRadius}" fill="${color}"/>`);
    });
    parts.push(
      `<text x="${cardX + m.cardWidth / 2}" y="${dotY + 1}" text-anchor="middle" dominant-baseline="middle" font-size="${Math.round(
        m.fontSize * 0.92
      )}" ${fontAttr} fill="${theme.titleFg}">${escapeXml(scene.relativePath)}</text>`
    );
  }

  const codeTop = codeTopOf(m);
  const gutterLeft = cardX + m.padding;
  const gutterRight = gutterLeft + m.gutterWidth;
  const contentLeft = gutterRight;
  const rowWidth = m.cardWidth - m.padding * 2;
  const highlightColors = highlightColorsOf(theme, scene.highlightStyle);
  for (let index = 0; index < scene.lines.length; index += 1) {
    const lineTop = codeTop + index * m.lineHeight;
    const middleY = lineTop + m.lineHeight / 2;
    const lineNumber = scene.startLineNumber + index;
    const highlighted = scene.highlightLines && scene.highlightSet.has(index + 1);
    if (highlighted) {
      parts.push(
        `<rect x="${gutterLeft}" y="${lineTop}" width="${rowWidth}" height="${m.lineHeight}" fill="${highlightColors.background}"/>`
      );
    }
    if (scene.showLineNumbers) {
      parts.push(
        `<text x="${gutterRight - Math.round(m.fontSize * 0.55)}" y="${middleY}" text-anchor="end" dominant-baseline="middle" font-size="${m.fontSize}" ${fontAttr} fill="${
          highlighted ? highlightColors.gutter : theme.gutter
        }">${lineNumber}</text>`
      );
    }
    const spans = scene.lines[index]
      .filter((token) => token.text.length > 0)
      .map((token) => {
        const color = tokenColor(theme, token.cls);
        return `<tspan fill="${color}">${escapeXml(token.text)}</tspan>`;
      })
      .join("");
    if (spans) {
      parts.push(
        `<text x="${contentLeft}" y="${middleY}" dominant-baseline="middle" font-size="${m.fontSize}" ${fontAttr} xml:space="preserve">${spans}</text>`
      );
    }
  }

  if (m.footerHeight > 0) {
    const footerY = cardY + m.cardHeight - m.padding * 0.45 - m.footerHeight * 0.35;
    const footerSize = Math.round(m.fontSize * 0.78);
    if (scene.truncatedLines > 0) {
      parts.push(
        `<text x="${gutterLeft}" y="${footerY}" dominant-baseline="middle" font-size="${footerSize}" ${fontAttr} fill="${theme.footer}">${escapeXml(
          `已省略 ${scene.truncatedLines} 行`
        )}</text>`
      );
    }
    if (scene.watermark) {
      parts.push(
        `<text x="${cardX + m.cardWidth - m.padding}" y="${footerY}" text-anchor="end" dominant-baseline="middle" font-size="${footerSize}" ${fontAttr} fill="${
          theme.watermark
        }">${escapeXml(scene.watermark)}</text>`
      );
    }
  }

  parts.push("</svg>");
  return parts.join("");
}
