/**
 * 预览面板的前端逻辑：渲染、复制、保存、工具栏交互。
 *
 * 设计的核心约束（对应这次要修的两个问题）：
 * - 复制：只调用 clipboard 写图片，失败时回退到「隔离图片 DOM + execCommand」，
 *   任何路径都不会把页面上的代码文本写进剪贴板；
 * - 保存：先问宿主保存路径（用户取消则完全不生成），再异步生成、分块发送，
 *   每一步都有超时，任何异常都会把 UI 从「处理中」恢复回来，不会假死。
 */
import "./style.css";
import {
  IMAGE_CHUNK_BYTES,
  MAX_IMAGE_BYTES,
  type BackgroundPreset,
  type HighlightStyle,
  type HostMessage,
  type InitPayload,
  type ScreenshotConfig,
  type WebviewMessage,
} from "../protocol";
import { friendlyError, nextTick, withTimeout } from "./async";
import { copyImageToClipboard, type ClipboardEnv } from "./clipboard";
import { renderComposite } from "./composite";
import { applyDragHighlight } from "./layout";
import {
  buildSvg,
  bytesToBase64,
  canvasToPngBlob,
  createScene,
  highlightCode,
  renderScreenshot,
  resolveFontFamily,
  RenderError,
  type AppearancePreference,
  type Scene,
} from "./renderer";

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

const PNG_TIMEOUT_MS = 30_000;
const FONT_TIMEOUT_MS = 2_000;
const SAVE_DIALOG_TIMEOUT_MS = 120_000;
const SAVE_WRITE_TIMEOUT_MS = 70_000;

interface PendingTarget {
  resolve: (value: string | null) => void;
  reject: (error: Error) => void;
  timer: number;
}

interface SaveOutcome {
  ok: boolean;
  filePath?: string;
  message?: string;
}

interface PendingResult {
  resolve: (value: SaveOutcome) => void;
  reject: (error: Error) => void;
  timer: number;
}

interface RenderView {
  kind: "canvas" | "composite";
  canvas?: HTMLCanvasElement;
  blob?: Blob;
  objectUrl?: string;
  scene: Scene;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
  segmentCount: number;
  downscaled: boolean;
  truncatedLines: number;
  limitedBySegmentLimit: boolean;
}

/* ---------------------------------- 状态 ---------------------------------- */

let payload: InitPayload | null = null;
let config: ScreenshotConfig | null = null;
let appearance: AppearancePreference = "auto";
let background: BackgroundPreset = "auto";
let showLineNumbers = true;
let highlightLines = true;
let highlightStyle: HighlightStyle = "focus";
/** 预览里的字号临时覆盖：0 表示跟随设置。 */
let fontSizeOverride = 0;
let zoom = 1;
let highlights = new Set<number>();
let cachedLines: import("./layout").HighlightedLine[] | null = null;
let renderResult: RenderView | null = null;
let pngBlob: Blob | null = null;
let pngPromise: Promise<Blob> | null = null;
let renderToken = 0;
let renderError: string | null = null;
let busy = false;
/**
 * 操作序号：复制/保存各占一个序号。
 * 旧操作即使晚于新操作结束，也只能清理自己的序号，不会把新操作的「处理中」提前解锁。
 */
let operationSeq = 0;
let activeOperation = 0;
/** 正在进行的保存请求 id，用于预览刷新时主动中止并通知宿主。 */
let activeSaveRequest: string | null = null;

const pendingTargets = new Map<string, PendingTarget>();
const pendingResults = new Map<string, PendingResult>();

/* -------------------------------- DOM 工具 -------------------------------- */

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`界面缺少元素 #${id}`);
  return element as T;
}

function setStatus(text: string): void {
  const status = byId("status");
  status.textContent = text;
  status.title = text;
}

function setBusy(flag: boolean, text = ""): void {
  busy = flag;
  const panel = byId("busy");
  panel.hidden = !flag;
  if (flag) byId("busy-text").textContent = text;
  for (const id of ["btn-copy", "btn-save", "btn-save-svg"]) {
    byId<HTMLButtonElement>(id).disabled = flag;
  }
  document.body.classList.toggle("is-busy", flag);
}

/** 开启一个复制/保存操作；返回 0 表示已有操作在进行。 */
function beginOperation(): number {
  if (busy) return 0;
  operationSeq += 1;
  activeOperation = operationSeq;
  setBusy(true, "正在处理…");
  return activeOperation;
}

/** 结束操作：只有仍是「当前操作」时才恢复界面，避免旧操作的 finally 解锁新操作。 */
function endOperation(operation: number): void {
  if (activeOperation !== operation) return;
  activeOperation = 0;
  setBusy(false);
}

/** 预览内容刷新时让所有进行中的操作失效（它们之后不会再把界面解锁）。 */
function invalidateOperations(): void {
  operationSeq += 1;
  activeOperation = 0;
}

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

function createRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* 忽略，用下面的兜底方案 */
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildSuggestedName(kind: "png" | "svg"): string {
  const base = payload?.fileName ? payload.fileName : "code-screenshot";
  const stem = base.replace(/\.[^.]+$/, "").trim() || "code-screenshot";
  return `${stem}.${kind}`;
}

/* ------------------------------- 渲染调度 -------------------------------- */

async function ensureFonts(fontSize: number, fontFamily: string): Promise<void> {
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!fonts) return;
  try {
    await withTimeout(fonts.ready, FONT_TIMEOUT_MS, "字体加载超时").catch(() => undefined);
    const loading = fonts.load(`${fontSize}px ${fontFamily}`, "Code 代码 0123");
    await withTimeout(loading, FONT_TIMEOUT_MS, "字体加载超时").catch(() => undefined);
  } catch {
    // 字体加载失败就用回退字体渲染，绝不卡住流程。
  }
}

function showPreview(view: RenderView): void {
  const wrap = byId("canvas-wrap");
  let element: HTMLElement;
  if (view.kind === "composite" && view.blob) {
    const url = URL.createObjectURL(view.blob);
    view.objectUrl = url;
    const img = document.createElement("img");
    img.src = url;
    img.className = "shot";
    img.id = "shot";
    img.alt = "代码截图预览";
    element = img;
  } else if (view.canvas) {
    view.canvas.id = "shot";
    view.canvas.className = "shot";
    view.canvas.setAttribute("aria-label", "代码截图预览");
    element = view.canvas;
  } else {
    return;
  }
  // 关键：img 默认允许浏览器原生拖拽，会把「按住拖动选行」截胡成拖图片。
  element.draggable = false;
  element.style.userSelect = "none";
  element.addEventListener("pointerdown", onPreviewPointerDown);
  element.addEventListener("pointermove", onPreviewPointerMove);
  element.addEventListener("pointerup", onPreviewPointerUp);
  const previous = wrap.querySelector("#shot");
  if (previous) previous.replaceWith(element);
  else wrap.replaceChildren(element);
  fitZoomToStage();
  applyZoom();
  const scaleInfo =
    view.kind === "composite"
      ? `，已自动拼接为一张长图（${view.segmentCount} 段 / ${view.scale} 倍清晰度）`
      : view.downscaled
        ? "，已自动降低清晰度以适应画布上限"
        : "";
  const truncated = view.truncatedLines > 0 ? `，已省略 ${view.truncatedLines} 行` : "";
  setStatus(`就绪：${view.pixelWidth}×${view.pixelHeight} 像素${scaleInfo}${truncated}`);
}

function updateZoomUi(): void {
  byId<HTMLInputElement>("rng-zoom").value = String(Math.round(zoom * 100));
  byId("lbl-zoom").textContent = `${Math.round(zoom * 100)}%`;
}

/** 渲染完成后让预览默认适应面板宽度：长图先整体可见，需要细节时再放大或滚动。 */
function fitZoomToStage(): void {
  if (!renderResult) return;
  const stage = byId("stage");
  const available = Math.max(160, (stage.clientWidth || 800) - 48);
  zoom =
    renderResult.cssWidth > available
      ? Math.max(0.1, Math.min(1, available / renderResult.cssWidth))
      : 1;
  updateZoomUi();
}

function applyZoom(): void {
  const element = document.querySelector<HTMLElement>("#canvas-wrap #shot");
  if (!element || !renderResult) return;
  // 显示宽度上限：zoom 拉到 200% 时不要让浏览器去合成一张两万多像素宽的画布。
  const width = Math.min(6000, Math.max(120, Math.round(renderResult.cssWidth * zoom)));
  element.style.width = `${width}px`;
  element.style.height = "auto";
}

function showStageError(message: string): void {
  const wrap = byId("canvas-wrap");
  wrap.replaceChildren();
  const box = document.createElement("div");
  box.className = "error-box";
  const title = document.createElement("div");
  title.className = "error-title";
  title.textContent = "无法生成截图";
  const detail = document.createElement("div");
  detail.className = "error-detail";
  detail.textContent = message;
  const retry = document.createElement("button");
  retry.className = "btn primary";
  retry.textContent = "重试";
  retry.addEventListener("click", () => void scheduleRender(true));
  box.append(title, detail, retry);
  wrap.appendChild(box);
}

function handleRenderError(error: unknown): void {
  const message =
    error instanceof RenderError ? error.message : friendlyError(error, "渲染失败，请重试。");
  renderError = message;
  renderResult = null;
  pngBlob = null;
  setStatus("渲染失败");
  showStageError(message);
  post({ type: "notice", payload: { level: "error", message } });
}

async function scheduleRender(rehighlight: boolean): Promise<void> {
  if (!payload || !config) return;
  const token = ++renderToken;
  setStatus(rehighlight ? "正在解析代码…" : "正在重绘…");
  await nextTick();
  if (token !== renderToken) return;
  try {
    await ensureFonts(config.fontSize, resolveFontFamily(config.fontFamily));
    if (token !== renderToken) return;
    if (rehighlight || !cachedLines) {
      setStatus("正在高亮代码…");
      await nextTick();
      if (token !== renderToken) return;
      cachedLines = highlightCode(payload.code, payload.languageId);
    }
    if (token !== renderToken) return;
    // 预览里的「字号 / 缩进」可以临时覆盖设置，导出图同样生效。
    const effectiveConfig: ScreenshotConfig =
      fontSizeOverride > 0 ? { ...config, fontSize: fontSizeOverride } : config;
    const renderOptions = {
      lines: cachedLines,
      relativePath: payload.relativePath,
      truncatedLines: payload.truncatedLines,
      config: effectiveConfig,
      appearance,
      background,
      showLineNumbers,
      highlightLines,
      highlightStyle,
      highlightSet: highlights,
      tabSize: payload.tabSize,
      startLineNumber: config.realLineNumbers ? payload.startLineNumber ?? 1 : 1,
    };

    // 先按单张图估算：如果单张需要降清晰度，就自动改走「分段绘制 + 拼接成一张」，保持 2 倍清晰。
    const bundle = createScene(renderOptions);
    if (token !== renderToken) return;
    let view: RenderView;
    if (bundle.plan.downscaled) {
      setStatus("代码较长，正在拼接高清长图…");
      await nextTick();
      if (token !== renderToken) return;
      const composite = await renderComposite(renderOptions, { maxSegments: 60 });
      if (token !== renderToken) return;
      if ("error" in composite) throw new RenderError(composite.error);
      view = {
        kind: "composite",
        blob: composite.blob,
        scene: composite.scene,
        cssWidth: composite.cssWidth,
        cssHeight: composite.cssHeight,
        pixelWidth: composite.pixelWidth,
        pixelHeight: composite.pixelHeight,
        scale: composite.scale,
        segmentCount: composite.segmentCount,
        downscaled: false,
        truncatedLines: composite.truncatedLines,
        limitedBySegmentLimit: composite.limitedBySegmentLimit,
      };
    } else {
      const result = renderScreenshot(renderOptions);
      view = {
        kind: "canvas",
        canvas: result.canvas,
        scene: result.scene,
        cssWidth: result.metrics.canvasWidth,
        cssHeight: result.metrics.canvasHeight,
        pixelWidth: result.plan.pixelWidth,
        pixelHeight: result.plan.pixelHeight,
        scale: result.plan.scale,
        segmentCount: 1,
        downscaled: result.plan.downscaled,
        truncatedLines: renderOptions.truncatedLines,
        limitedBySegmentLimit: false,
      };
    }
    if (token !== renderToken) return;
    if (renderResult?.objectUrl) URL.revokeObjectURL(renderResult.objectUrl);
    renderResult = view;
    pngBlob = view.kind === "composite" ? view.blob ?? null : null;
    pngPromise = null;
    renderError = null;
    showPreview(view);
  } catch (error) {
    if (token !== renderToken) return;
    handleRenderError(error);
  }
}

async function ensureRendered(): Promise<RenderView> {
  if (renderResult) return renderResult;
  await scheduleRender(!cachedLines);
  if (renderResult) return renderResult;
  throw new Error(renderError ?? "图片还没有准备好，请稍后重试。");
}

async function ensurePngBlob(view: RenderView): Promise<Blob> {
  if (view.kind === "composite" && view.blob) return view.blob;
  const source = startPngBlob(view);
  return withTimeout(
    Promise.resolve(source),
    PNG_TIMEOUT_MS,
    "生成 PNG 超时（30 秒）：图片可能太大，请减少行数或缩小字号后重试。"
  );
}

/**
 * 在用户点击的同步栈里启动 PNG 编码，并缓存 Promise。
 * 这样 ClipboardItem 可以拿 Promise<Blob> 立刻构造，满足浏览器对用户手势的要求。
 * 超长图在渲染阶段已经得到完整 Blob，直接返回即可。
 */
function startPngBlob(view: RenderView): Blob | Promise<Blob> {
  if (view.kind === "composite" && view.blob) return view.blob;
  if (pngBlob) return pngBlob;
  if (pngPromise) return pngPromise;
  if (!view.canvas) {
    return Promise.reject(new Error("图片还没有准备好，请稍后重试。"));
  }
  const promise: Promise<Blob> = canvasToPngBlob(view.canvas).then(
    (blob) => {
      if (pngPromise === promise) pngPromise = null;
      // 只有画面仍是发起编码时的这一帧，才允许缓存，避免把上一张图缓存给下一次复制/保存。
      if (renderResult === view) pngBlob = blob;
      return blob;
    },
    (error) => {
      if (pngPromise === promise) pngPromise = null;
      throw error;
    }
  );
  pngPromise = promise;
  return promise;
}

async function ensurePngBytes(view: RenderView): Promise<Uint8Array> {
  const blob = await ensurePngBlob(view);
  return new Uint8Array(await blob.arrayBuffer());
}

/* --------------------------------- 复制 ---------------------------------- */

async function handleCopy(): Promise<void> {
  if (!payload || !config) {
    setStatus("还没有可复制的代码，请重新执行「生成代码截图」");
    return;
  }
  const operation = beginOperation();
  if (operation === 0) {
    setStatus("正在处理上一个操作，请稍候…");
    return;
  }
  setBusy(true, "正在生成图片…");
  try {
    // 关键：在点击的同步栈里就启动 PNG 编码并构造 ClipboardItem，
    // 避免「先 await 渲染、再写剪贴板」导致部分浏览器判定失去用户手势而拒绝写入。
    let view = renderResult;
    if (!view) {
      await ensureRendered();
      view = renderResult;
    }
    if (!view) throw new Error("图片还没有准备好，请稍后重试。");
    const source = startPngBlob(view);
    const env: ClipboardEnv = {
      clipboard: navigator.clipboard as unknown as ClipboardEnv["clipboard"],
      ClipboardItemCtor:
        typeof ClipboardItem !== "undefined"
          ? (ClipboardItem as unknown as ClipboardEnv["ClipboardItemCtor"])
          : undefined,
      document,
      window,
    };
    const outcome = await copyImageToClipboard(source, env);
    if (outcome.ok) {
      setStatus(`已复制：${view.pixelWidth}×${view.pixelHeight} 像素`);
      // 成功提示交给 VS Code 原生通知（右下角），预览里不再重复弹 toast。
      post({
        type: "copy-done",
        payload: { ok: true, message: "图片已复制", pixelWidth: view.pixelWidth, pixelHeight: view.pixelHeight },
      });
    } else {
      // 复制失败同样由宿主弹原生警告，这里只更新状态栏。
      setStatus("复制失败");
      post({ type: "copy-done", payload: { ok: false, message: outcome.message } });
    }
  } catch (error) {
    const message = friendlyError(error, "复制失败，请重试。");
    setStatus("复制失败");
    post({ type: "copy-done", payload: { ok: false, message } });
  } finally {
    endOperation(operation);
  }
}

/* --------------------------------- 保存 ---------------------------------- */

function requestSaveTarget(
  requestId: string,
  suggestedName: string,
  kind: "png" | "svg"
): Promise<string | null> {
  return new Promise<string | null>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingTargets.delete(requestId);
      reject(new Error("等待保存对话框超时（2 分钟），请重试。"));
    }, SAVE_DIALOG_TIMEOUT_MS);
    pendingTargets.set(requestId, { resolve, reject, timer });
    post({ type: "request-save-target", payload: { requestId, suggestedName, kind } });
  });
}

function resolveSaveTarget(requestId: string, filePath: string | null): void {
  const pending = pendingTargets.get(requestId);
  if (!pending) return;
  window.clearTimeout(pending.timer);
  pendingTargets.delete(requestId);
  pending.resolve(filePath);
}

function waitForSaveResult(requestId: string): Promise<SaveOutcome> {
  return new Promise<SaveOutcome>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingResults.delete(requestId);
      reject(new Error("等待写入结果超时（70 秒），请重试。"));
    }, SAVE_WRITE_TIMEOUT_MS);
    pendingResults.set(requestId, { resolve, reject, timer });
  });
}

function resolveSaveResult(payloadIn: {
  requestId: string;
  ok: boolean;
  filePath?: string;
  message?: string;
}): void {
  const pending = pendingResults.get(payloadIn.requestId);
  if (!pending) return;
  window.clearTimeout(pending.timer);
  pendingResults.delete(payloadIn.requestId);
  pending.resolve({ ok: payloadIn.ok, filePath: payloadIn.filePath, message: payloadIn.message });
}

function rejectPending(requestId: string, reason: string): void {
  const target = pendingTargets.get(requestId);
  if (target) {
    window.clearTimeout(target.timer);
    pendingTargets.delete(requestId);
    target.reject(new Error(reason));
  }
  const result = pendingResults.get(requestId);
  if (result) {
    window.clearTimeout(result.timer);
    pendingResults.delete(requestId);
    result.reject(new Error(reason));
  }
}

function resetPending(reason: string): void {
  for (const [, pending] of pendingTargets) {
    window.clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  pendingTargets.clear();
  for (const [, pending] of pendingResults) {
    window.clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  pendingResults.clear();
}

async function handleSave(kind: "png" | "svg"): Promise<void> {
  if (!payload || !config) {
    setStatus("还没有可保存的代码，请重新执行「生成代码截图」");
    return;
  }
  const operation = beginOperation();
  if (operation === 0) {
    setStatus("正在处理上一个操作，请稍候…");
    return;
  }
  const requestId = createRequestId();
  activeSaveRequest = requestId;
  setBusy(true, "请在系统对话框中选择保存位置…");
  // 先登记「等结果」：即使宿主很早就回写结果、或者编码耗时异常长，也不会错过。
  const done = waitForSaveResult(requestId);
  done.catch(() => undefined); // 被提前取消时避免未处理的 Promise 拒绝
  try {
    const target = await requestSaveTarget(requestId, buildSuggestedName(kind), kind);
    if (!target) {
      setStatus("已取消保存");
      return;
    }
    setBusy(true, kind === "png" ? "正在生成 PNG…" : "正在生成 SVG…");
    const result = await ensureRendered();
    const bytes =
      kind === "png"
        ? await ensurePngBytes(result)
        : new TextEncoder().encode(buildSvg(result.scene));
    if (bytes.length === 0) throw new Error("生成的图片数据为空，请重试。");
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(
        `图片数据过大（${(bytes.length / 1024 / 1024).toFixed(1)} MB），请减少行数或缩小字号后重试。`
      );
    }
    // 按原始字节分块、每块单独转 base64：避免先把整张图编码成一个几十 MB 的字符串。
    const total = Math.ceil(bytes.length / IMAGE_CHUNK_BYTES);
    for (let seq = 0; seq < total; seq += 1) {
      const start = seq * IMAGE_CHUNK_BYTES;
      const slice = bytes.subarray(start, Math.min(bytes.length, start + IMAGE_CHUNK_BYTES));
      post({
        type: "image-chunk",
        payload: { requestId, seq, total, data: bytesToBase64(slice) },
      });
      if (seq % 4 === 3) await nextTick();
    }
    post({ type: "image-complete", payload: { requestId, byteLength: bytes.length } });
    setStatus("正在写入文件…");
    const outcome = await done;
    if (outcome.ok) {
      setStatus(`已保存：${outcome.filePath ?? target}`);
    } else {
      // 错误提示由扩展宿主用 VS Code 原生通知弹出，这里只更新状态栏。
      setStatus("保存失败");
    }
  } catch (error) {
    const message = friendlyError(error, "保存失败，请重试。");
    post({ type: "image-abort", payload: { requestId, reason: message } });
    post({ type: "notice", payload: { level: "error", message } });
    setStatus("保存失败");
  } finally {
    if (activeSaveRequest === requestId) activeSaveRequest = null;
    rejectPending(requestId, "操作结束时清理");
    endOperation(operation);
  }
}

/* ------------------------------ 宿主消息处理 ------------------------------ */

function applyConfig(next: ScreenshotConfig): void {
  config = next;
  if (payload) payload.config = next;
  // 只更新配置本身，保留用户在工具栏上手动选择的背景/外观/行号/高亮，
  // 否则改任意一个 VS Code 设置都会把用户的临时选择重置掉。
  syncControls();
  void scheduleRender(false);
}

async function applyInit(next: InitPayload): Promise<void> {
  // 让所有进行中的复制/保存作废：它们之后既不会解锁界面，也不会影响新内容。
  invalidateOperations();
  if (activeSaveRequest) {
    post({ type: "image-abort", payload: { requestId: activeSaveRequest, reason: "预览内容已刷新" } });
    activeSaveRequest = null;
  }
  resetPending("预览内容已刷新，之前的操作已取消。");
  setBusy(false);
  payload = next;
  config = next.config;
  appearance = "auto";
  background = next.config.background;
  showLineNumbers = next.config.showLineNumbers;
  highlightLines = next.config.highlightLines;
  highlightStyle = next.config.highlightStyle ?? "focus";
  fontSizeOverride = 0;
  highlights = new Set(next.highlightLineNumbers);
  cachedLines = null;
  renderResult = null;
  pngBlob = null;
  pngPromise = null;
  renderError = null;
  syncControls();
  await scheduleRender(true);
}

async function onHostMessage(raw: unknown): Promise<void> {
  if (typeof raw !== "object" || raw === null) return;
  const message = raw as HostMessage;
  switch (message.type) {
    case "init":
      await applyInit(message.payload);
      break;
    case "config":
      applyConfig(message.payload);
      break;
    case "save-target":
      resolveSaveTarget(message.payload.requestId, message.payload.filePath);
      break;
    case "save-result":
      resolveSaveResult(message.payload);
      break;
    case "command":
      if (message.payload.command === "copy") await handleCopy();
      else if (message.payload.command === "save") await handleSave("png");
      else await handleSave("svg");
      break;
    default:
      break;
  }
}

/* --------------------------------- 交互 ---------------------------------- */

function syncControls(): void {
  if (!config) return;
  byId<HTMLSelectElement>("sel-background").value = background;
  byId<HTMLSelectElement>("sel-theme").value = appearance;
  byId<HTMLSelectElement>("sel-highlight-style").value = highlightStyle;
  byId<HTMLSelectElement>("sel-font-size").value = String(fontSizeOverride);
  byId<HTMLInputElement>("chk-lines").checked = showLineNumbers;
  byId<HTMLInputElement>("chk-highlight").checked = highlightLines;
  byId<HTMLInputElement>("rng-zoom").value = String(Math.round(zoom * 100));
  byId("lbl-zoom").textContent = `${Math.round(zoom * 100)}%`;
}

/** 按住行号拖动时记录起点，松开时一次性应用，避免拖动过程反复重绘。 */
let lineDrag: { startLine: number; moved: boolean; wasHighlighted: boolean } | null = null;

/** 把预览上的指针位置换算成「第几行」；不在行号列或行范围外返回 null。 */
function lineNumberAt(event: PointerEvent): number | null {
  if (!renderResult) return null;
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const metrics = renderResult.scene.metrics;
  const x = ((event.clientX - rect.left) * renderResult.cssWidth) / rect.width;
  const y = ((event.clientY - rect.top) * renderResult.cssHeight) / rect.height;
  const codeTop = metrics.margin + metrics.titleHeight + metrics.padding;
  const gutterLeft = metrics.margin + metrics.padding;
  const gutterRight = gutterLeft + metrics.gutterWidth;
  if (metrics.gutterWidth <= 0 || x < gutterLeft || x > gutterRight) return null;
  const index = Math.floor((y - codeTop) / metrics.lineHeight);
  if (index < 0 || index >= metrics.lineCount) return null;
  return index + 1;
}

function onPreviewPointerDown(event: PointerEvent): void {
  if (!renderResult || busy || event.button !== 0) return;
  // 阻止图片原生拖拽 / 文本选择，否则拖动会被浏览器接管，pointermove 收不到。
  event.preventDefault();
  const lineNumber = lineNumberAt(event);
  if (lineNumber === null) return;
  lineDrag = { startLine: lineNumber, moved: false, wasHighlighted: highlights.has(lineNumber) };
  try {
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  } catch {
    /* 部分环境不支持指针捕获，忽略 */
  }
}

function onPreviewPointerMove(event: PointerEvent): void {
  if (!lineDrag) return;
  const lineNumber = lineNumberAt(event);
  if (lineNumber !== null && Math.abs(lineNumber - lineDrag.startLine) >= 1) {
    lineDrag.moved = true;
  }
}

function onPreviewPointerUp(event: PointerEvent): void {
  if (!lineDrag) return;
  const { startLine, moved, wasHighlighted } = lineDrag;
  lineDrag = null;
  const endLine = lineNumberAt(event) ?? startLine;
  if (!moved) {
    // 单击行号：切换单行高亮（再点一次取消）。
    if (highlights.has(startLine)) highlights.delete(startLine);
    else highlights.add(startLine);
  } else {
    // 按住拖动：起点已高亮则这一范围为「取消高亮」，否则为「添加高亮」。
    highlights = applyDragHighlight(highlights, startLine, endLine, wasHighlighted);
  }
  void scheduleRender(false);
}

function bindUi(): void {
  byId("btn-settings").addEventListener("click", () => post({ type: "open-settings" }));
  byId("btn-copy").addEventListener("click", () => void handleCopy());
  byId("btn-save").addEventListener("click", () => void handleSave("png"));
  byId("btn-save-svg").addEventListener("click", () => void handleSave("svg"));

  const backgroundSelect = byId<HTMLSelectElement>("sel-background");
  backgroundSelect.addEventListener("change", () => {
    background = backgroundSelect.value as BackgroundPreset;
    void scheduleRender(false);
  });

  const themeSelect = byId<HTMLSelectElement>("sel-theme");
  themeSelect.addEventListener("change", () => {
    appearance = themeSelect.value as AppearancePreference;
    void scheduleRender(false);
  });

  byId<HTMLInputElement>("chk-lines").addEventListener("change", (event) => {
    showLineNumbers = (event.target as HTMLInputElement).checked;
    void scheduleRender(false);
  });

  byId<HTMLInputElement>("chk-highlight").addEventListener("change", (event) => {
    highlightLines = (event.target as HTMLInputElement).checked;
    void scheduleRender(false);
  });

  const highlightStyleSelect = byId<HTMLSelectElement>("sel-highlight-style");
  highlightStyleSelect.addEventListener("change", () => {
    highlightStyle = highlightStyleSelect.value as HighlightStyle;
    void scheduleRender(false);
  });

  // 预览内临时调整字号 / 缩进：立即重绘，导出图同样生效。
  const fontSizeSelect = byId<HTMLSelectElement>("sel-font-size");
  fontSizeSelect.addEventListener("change", () => {
    fontSizeOverride = Math.max(0, Math.min(40, Number(fontSizeSelect.value) || 0));
    void scheduleRender(false);
  });

  const zoomRange = byId<HTMLInputElement>("rng-zoom");
  zoomRange.addEventListener("input", () => {
    zoom = Math.max(0.1, Math.min(2, Number(zoomRange.value) / 100 || 1));
    updateZoomUi();
    applyZoom();
  });

  window.addEventListener("keydown", (event) => {
    const ctrl = event.ctrlKey || event.metaKey;
    if (!ctrl) return;
    const key = event.key.toLowerCase();
    if (key === "c") {
      event.preventDefault();
      void handleCopy();
    } else if (key === "s") {
      event.preventDefault();
      void handleSave("png");
    }
  });
}

function reportUnexpected(reason: unknown): void {
  const message = friendlyError(reason, "发生未知错误");
  // 上报到扩展宿主（原生通知 + 输出面板），预览里只留状态栏。
  post({ type: "notice", payload: { level: "error", message } });
}

/* --------------------------------- 启动 ---------------------------------- */

bindUi();
window.addEventListener("message", (event: MessageEvent) => {
  void onHostMessage(event.data);
});
window.addEventListener("error", (event) => {
  reportUnexpected(event.message || "脚本错误");
});
window.addEventListener("unhandledrejection", (event) => {
  reportUnexpected(event.reason);
});

setStatus("正在连接扩展…");
post({ type: "ready" });
