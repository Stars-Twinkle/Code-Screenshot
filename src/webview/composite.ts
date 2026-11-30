/**
 * 超长图渲染：分段画到多个小画布上，再逐行取像素拼成一张 PNG。
 *
 * 为什么这样做：canvas 有 16384px 边长上限，几百行代码用 2 倍像素必然放不下，
 * 而直接降清晰度又会糊。这里把同一场景按纵向切片（每片都 < 16384），
 * 每片用 translate 画整图、超出部分被裁掉——切片之间因此没有接缝；
 * 最后交给 png.ts 手工编码成一张任意长度的 PNG，复制和保存都还是单张图片。
 */
import { planSegments, type Metrics } from "./layout";
import { encodePng } from "./png";
import { createScene, drawScene, type RenderOptions, type Scene } from "./renderer";

export interface CompositeResult {
  blob: Blob;
  /** 整图 CSS 尺寸（预览缩放与点击换算用）。 */
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  /** 像素倍率（1 或 2）。 */
  scale: number;
  segmentCount: number;
  scene: Scene;
  metrics: Metrics;
  truncatedLines: number;
  limitedBySegmentLimit: boolean;
}

export interface CompositeOptions {
  /** 最多切多少片，防止极端内容产生几十张画布。 */
  maxSegments?: number;
}

/** 渲染成一张超长 PNG；失败时返回中文错误对象。 */
export async function renderComposite(
  options: RenderOptions,
  compositeOptions: CompositeOptions = {}
): Promise<CompositeResult | { error: string }> {
  const { scene, metrics } = createScene(options);
  const segmentPlan = planSegments({
    lineCount: scene.lines.length,
    canvasWidth: metrics.canvasWidth,
    lineHeight: metrics.lineHeight,
    padding: metrics.padding,
    titleHeight: metrics.titleHeight,
    footerHeight: metrics.footerHeight,
    margin: metrics.margin,
    maxDimension: options.config.maxDimension,
    maxSegments: compositeOptions.maxSegments,
  });
  if ("error" in segmentPlan) return segmentPlan;

  const scale = segmentPlan.scale;
  const totalCssHeight = metrics.canvasHeight;
  const codeTop = metrics.margin + metrics.titleHeight + metrics.padding;
  const pixelWidth = Math.round(metrics.canvasWidth * scale);
  const pixelHeight = Math.round(totalCssHeight * scale);

  // 每个切片在整图中的 CSS 纵向范围 [y0, y1)。首片含标题栏与顶部留白，末片含底部留白。
  const slices: Array<{ y0: number; y1: number }> = [];
  let cursor = 0;
  for (let index = 0; index < segmentPlan.segments.length; index += 1) {
    const segment = segmentPlan.segments[index];
    const isLast = index === segmentPlan.segments.length - 1;
    const codeEnd = codeTop + segment.endLine * metrics.lineHeight;
    const y1 = isLast ? totalCssHeight : codeEnd;
    slices.push({ y0: cursor, y1 });
    cursor = y1;
  }

  // 逐片渲染：进入某片才建画布，离开立即释放，控制内存峰值。
  let currentIndex = -1;
  let currentCanvas: HTMLCanvasElement | null = null;
  let currentCtx: CanvasRenderingContext2D | null = null;
  let currentPixelStart = 0;
  let currentPixelEnd = 0;

  const releaseCurrent = (): void => {
    if (currentCanvas) {
      currentCanvas.width = 0;
      currentCanvas.height = 0;
    }
    currentCanvas = null;
    currentCtx = null;
  };

  const buildSegment = (index: number): void => {
    releaseCurrent();
    const slice = slices[index];
    const canvas = document.createElement("canvas");
    canvas.width = pixelWidth;
    canvas.height = Math.max(1, Math.round(slice.y1 * scale) - Math.round(slice.y0 * scale));
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) throw new Error("浏览器没有提供画布上下文，无法生成超长图片。");
    ctx.scale(scale, scale);
    // 关键：把整图坐标系平移到本切片，绘制同一个场景，超出部分自动被裁掉。
    ctx.translate(0, -slice.y0);
    drawScene(ctx, scene);
    currentIndex = index;
    currentCanvas = canvas;
    currentCtx = ctx;
    currentPixelStart = Math.round(slice.y0 * scale);
    currentPixelEnd = currentPixelStart + canvas.height;
  };

  buildSegment(0);

  const rowBytes = pixelWidth * 4;
  const fillRows = (y0: number, rows: number, out: Uint8Array): void => {
    let y = y0;
    let written = 0;
    while (written < rows) {
      while (currentCtx === null || y >= currentPixelEnd) {
        if (currentIndex + 1 >= slices.length) throw new Error("超长图切片范围异常");
        buildSegment(currentIndex + 1);
      }
      const localStart = y - currentPixelStart;
      const take = Math.min(rows - written, currentPixelEnd - y, currentCanvas!.height - localStart);
      const data = currentCtx!.getImageData(0, localStart, pixelWidth, take).data;
      for (let r = 0; r < take; r += 1) {
        const base = (written + r) * (1 + rowBytes);
        out[base] = 0; // PNG filter: None
        out.set(data.subarray(r * rowBytes, (r + 1) * rowBytes), base + 1);
      }
      y += take;
      written += take;
    }
  };

  const blob = await encodePng(pixelWidth, pixelHeight, fillRows, { blockRows: 64 });
  releaseCurrent();

  return {
    blob,
    cssWidth: metrics.canvasWidth,
    cssHeight: metrics.canvasHeight,
    pixelWidth,
    pixelHeight,
    scale,
    segmentCount: slices.length,
    scene,
    metrics,
    truncatedLines: segmentPlan.truncatedLines,
    limitedBySegmentLimit: segmentPlan.clippedBySegmentLimit,
  };
}
