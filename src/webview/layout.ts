/**
 * 纯计算模块：不碰 DOM、不碰 canvas，方便在 Node 里直接单测。
 * 这里集中了「尺寸计算」与「像素上限守卫」，是修复「保存/复制时卡死」的核心之一。
 */

export interface Token {
  text: string;
  /** highlight.js 的 class，例如 "hljs-keyword"；空串表示普通文本。 */
  cls: string;
}

export type HighlightedLine = Token[];

/** 浏览器画布硬上限（边长）。Chrome/Edge 超过这个值会直接失败或挂起。 */
export const MAX_CANVAS_DIMENSION = 16384;
/**
 * 保守的画布面积上限。Chrome 的理论上限约 2.68 亿像素，但那时一张图要 1GB 内存，
 * 低配机器会直接卡死；30M 像素（约 120MB）仍偏高，这里压到 1600 万像素（约 64MB），
 * 足够 12000px 以内的常规长图，同时避开上游那种「大图把 webview 进程撑崩」的场景。
 */
export const MAX_CANVAS_AREA = 16_000_000;
/** 允许的最低缩放，低于此值说明内容实在太大，宁可报错也不让浏览器去硬渲染。 */
export const MIN_SCALE = 0.3;

/** 把一行里的制表符按列宽展开成空格，保证等宽渲染时列对齐。 */
export function expandLine(line: HighlightedLine, tabSize: number): HighlightedLine {
  const size = Math.max(1, Math.min(16, Math.floor(tabSize) || 4));
  let column = 0;
  const out: HighlightedLine = [];
  let changed = false;
  for (const token of line) {
    if (!token.text.includes("\t")) {
      out.push(token);
      column += [...token.text].length;
      continue;
    }
    changed = true;
    let text = "";
    for (const ch of token.text) {
      if (ch === "\t") {
        const spaces = size - (column % size);
        text += " ".repeat(spaces);
        column += spaces;
      } else {
        text += ch;
        column += 1;
      }
    }
    out.push({ text, cls: token.cls });
  }
  return changed ? out : line;
}

export interface MetricsInput {
  lines: HighlightedLine[];
  /** 测量一段文本的像素宽度（由 canvas 提供）。 */
  measure: (text: string) => number;
  fontSize: number;
  lineHeightRatio: number;
  padding: number;
  showLineNumbers: boolean;
  showWindowTitle: boolean;
  shadow: boolean;
  cornerRadius: number;
  truncatedLines: number;
  watermark: string;
  /** 第一行的真实行号（默认 1），用于计算行号列宽。 */
  startLineNumber?: number;
}

export interface Metrics {
  fontSize: number;
  lineHeight: number;
  padding: number;
  lineCount: number;
  titleHeight: number;
  footerHeight: number;
  /** 行号列宽（含左右留白），不显示行号时为 0。 */
  gutterWidth: number;
  /** 最宽一行的像素宽度。 */
  contentWidth: number;
  cardWidth: number;
  cardHeight: number;
  margin: number;
  canvasWidth: number;
  canvasHeight: number;
  radius: number;
  maxDigits: number;
}

/** 计算整张图的 CSS 尺寸。只做纯数学，不分配画布。 */
export function computeMetrics(input: MetricsInput): Metrics {
  const fontSize = Math.max(8, Math.round(input.fontSize));
  const lineHeight = Math.max(1, Math.round(fontSize * input.lineHeightRatio));
  const lineCount = Math.max(1, input.lines.length);
  const maxDigits = String((input.startLineNumber ?? 1) + lineCount - 1).length;
  const padding = Math.max(0, Math.round(input.padding));
  const gutterPadding = Math.round(fontSize * 0.9);
  const gutterWidth = input.showLineNumbers
    ? Math.round(maxDigits * input.measure("0") + gutterPadding * 2)
    : 0;

  let contentWidth = 0;
  for (const line of input.lines) {
    let width = 0;
    for (const token of line) width += input.measure(token.text);
    if (width > contentWidth) contentWidth = width;
  }
  // 最小宽度，避免只有一两个字符时卡片窄得难看。
  const contentWidthFinal = Math.max(Math.round(fontSize * 4), Math.ceil(contentWidth));

  const titleHeight = input.showWindowTitle ? Math.round(fontSize * 2.4) : 0;
  const hasFooter = input.truncatedLines > 0 || input.watermark.trim().length > 0;
  const footerHeight = hasFooter ? Math.round(fontSize * 1.9) : 0;
  const cardWidth = padding * 2 + gutterWidth + contentWidthFinal;
  const cardHeight = padding * 2 + titleHeight + lineCount * lineHeight + footerHeight;
  const margin = input.shadow ? Math.max(20, padding) : 8;

  return {
    fontSize,
    lineHeight,
    padding,
    lineCount,
    titleHeight,
    footerHeight,
    gutterWidth,
    contentWidth: contentWidthFinal,
    cardWidth,
    cardHeight,
    margin,
    canvasWidth: cardWidth + margin * 2,
    canvasHeight: cardHeight + margin * 2,
    radius: Math.max(0, Math.min(48, Math.round(input.cornerRadius))),
    maxDigits,
  };
}

export interface ScaleInput {
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
  /** 用户配置的最大边长。 */
  maxDimension: number;
  maxArea?: number;
}

export interface ScalePlan {
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
  /** 是否为了适应上限而降了清晰度。 */
  downscaled: boolean;
  cappedBy: "none" | "dimension" | "area";
}

/**
 * 决定最终画布缩放系数（设备像素比 × 可选降级）。
 * 关键：永远返回一个能真正画出来的尺寸，或者明确的中文错误，
 * 绝不让 canvas 拿到 20000×20000 这种会挂起的尺寸。
 */
export function computeScalePlan(input: ScaleInput): ScalePlan | { error: string } {
  const { cssWidth, cssHeight, devicePixelRatio, maxDimension } = input;
  const maxArea = input.maxArea ?? MAX_CANVAS_AREA;
  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    cssWidth <= 0 ||
    cssHeight <= 0
  ) {
    return { error: "算出的图片尺寸异常，无法生成截图。" };
  }
  const dimensionLimit = Math.min(
    MAX_CANVAS_DIMENSION,
    Number.isFinite(maxDimension) && maxDimension > 0 ? maxDimension : MAX_CANVAS_DIMENSION
  );
  const wantScale = Math.min(2, Math.max(1, Number(devicePixelRatio) || 1));

  const limitOf = (scale: number): "none" | "dimension" | "area" | null => {
    if (cssWidth * scale > dimensionLimit || cssHeight * scale > dimensionLimit) return "dimension";
    if (cssWidth * cssHeight * scale * scale > maxArea) return "area";
    return null;
  };

  const direct = limitOf(wantScale);
  if (direct === null) {
    return {
      scale: wantScale,
      pixelWidth: Math.round(cssWidth * wantScale),
      pixelHeight: Math.round(cssHeight * wantScale),
      downscaled: wantScale < 1,
      cappedBy: "none",
    };
  }

  let low = MIN_SCALE;
  let high = wantScale;
  if (limitOf(low) !== null) {
    return {
      error:
        `代码内容太大（约 ${Math.round(cssWidth)}×${Math.round(cssHeight)} 像素），` +
        "浏览器画布放不下。请减少行数、缩小字号，或在设置里调小 codeScreenshot.maxLines。",
    };
  }
  for (let i = 0; i < 50; i += 1) {
    const mid = (low + high) / 2;
    if (limitOf(mid) === null) low = mid;
    else high = mid;
  }
  // 向下取两位小数，确保不越界。
  const scale = Math.floor(low * 100) / 100;
  if (limitOf(scale) !== null) {
    return { error: "代码内容太大，浏览器画布放不下，请减少行数或缩小字号。" };
  }
  return {
    scale,
    pixelWidth: Math.round(cssWidth * scale),
    pixelHeight: Math.round(cssHeight * scale),
    downscaled: scale < wantScale,
    cappedBy: direct,
  };
}

/** 把 base64 字符串切成固定大小的块，避免一次 postMessage 巨大字符串卡住两端。 */
export function chunkString(value: string, chunkSize: number): string[] {
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error("chunkSize 必须是大于 0 的数字");
  }
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += chunkSize) {
    chunks.push(value.slice(i, i + chunkSize));
  }
  return chunks;
}

/** 估算某个 scale 下的像素总数，用于状态栏提示。 */
export function estimateMegapixels(pixelWidth: number, pixelHeight: number): number {
  return Math.round((pixelWidth * pixelHeight) / 1_000_000 * 10) / 10;
}

/**
 * 拖动行号后的高亮结果：从已高亮的行开始拖 = 擦除经过的行；
 * 从未高亮的行开始拖 = 添加经过的行。返回新集合，不修改入参。
 */
export function applyDragHighlight(
  current: ReadonlySet<number>,
  startLine: number,
  endLine: number,
  erase: boolean
): Set<number> {
  const next = new Set(current);
  const from = Math.min(startLine, endLine);
  const to = Math.max(startLine, endLine);
  for (let line = from; line <= to; line += 1) {
    if (erase) next.delete(line);
    else next.add(line);
  }
  return next;
}

/* -------------------------------------------------------------------------- */
/* 自适应分段                                                                  */
/* -------------------------------------------------------------------------- */

export interface SegmentRange {
  /** 起始行（1 起始，含）。 */
  startLine: number;
  /** 结束行（1 起始，含）。 */
  endLine: number;
}

export interface SegmentPlanInput {
  lineCount: number;
  /** 整图 CSS 宽度（含左右留白）。 */
  canvasWidth: number;
  lineHeight: number;
  padding: number;
  titleHeight: number;
  footerHeight: number;
  margin: number;
  maxDimension: number;
  maxArea?: number;
  maxSegments?: number;
}

export interface SegmentPlan {
  segments: SegmentRange[];
  /** 每段最多多少行。 */
  linesPerSegment: number;
  /** 目标像素倍率（1 或 2）。 */
  scale: number;
  /** 因为段数上限被省略的行数。 */
  truncatedLines: number;
  /** 是否是因为超过最大段数而截断的。 */
  clippedBySegmentLimit: boolean;
}

/** 最多拆多少张，防止一个文件生成几十张图。 */
export const DEFAULT_MAX_SEGMENTS = 12;

/**
 * 自适应分段：先尽量保证清晰度（高分屏用 2 倍像素），装不下就按「一屏能放多少行」切段。
 * 这样短代码是一张高清图，长代码自动变成多张高清图，而不是把一张图压模糊。
 */
export function planSegments(input: SegmentPlanInput): SegmentPlan | { error: string } {
  const lineCount = Math.max(1, Math.floor(input.lineCount));
  const maxDimension = Math.min(
    MAX_CANVAS_DIMENSION,
    Number.isFinite(input.maxDimension) && input.maxDimension > 0
      ? input.maxDimension
      : MAX_CANVAS_DIMENSION
  );
  const maxArea = input.maxArea ?? MAX_CANVAS_AREA;
  const maxSegments = Math.max(1, Math.floor(input.maxSegments ?? DEFAULT_MAX_SEGMENTS));
  // 固定 2 倍：长图通常会被放大查看。如果跟随屏幕缩放，100% 缩放的屏幕只输出 1 倍像素，放大就糊。
  const wantScale = 2;
  const overhead = input.padding * 2 + input.titleHeight + input.footerHeight + input.margin * 2;
  const lineHeight = Math.max(1, input.lineHeight);
  const width = Math.max(1, input.canvasWidth);

  const capacity = (scale: number): number => {
    const byDimension = (maxDimension / scale - overhead) / lineHeight;
    const byArea = (maxArea / (width * scale * scale) - overhead) / lineHeight;
    return Math.floor(Math.min(byDimension, byArea));
  };

  // 清晰度优先：先按高分屏的 2 倍试，一行都放不下再退到 1 倍。
  let scale = wantScale;
  let linesPerSegment = capacity(scale);
  if (linesPerSegment < 1 && scale > 1) {
    scale = 1;
    linesPerSegment = capacity(1);
  }
  if (linesPerSegment < 1) {
    return { error: "代码单行太宽，已经超出画布上限，建议先手动折行或缩小字号。" };
  }

  const totalNeeded = Math.ceil(lineCount / linesPerSegment);
  const usedSegments = Math.min(totalNeeded, maxSegments);
  const segments: SegmentRange[] = [];
  for (let index = 0; index < usedSegments; index += 1) {
    const startLine = index * linesPerSegment + 1;
    const endLine = Math.min(lineCount, startLine + linesPerSegment - 1);
    if (startLine > endLine) break;
    segments.push({ startLine, endLine });
  }
  const linesCovered = segments.length > 0 ? segments[segments.length - 1].endLine : 0;
  return {
    segments,
    linesPerSegment,
    scale,
    truncatedLines: lineCount - linesCovered,
    clippedBySegmentLimit: totalNeeded > maxSegments,
  };
}
