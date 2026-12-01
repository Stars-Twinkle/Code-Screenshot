import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getWebviewHtml } from "./html";
import {
  BackgroundPreset,
  HIGHLIGHT_STYLES,
  HighlightStyle,
  HostMessage,
  InitPayload,
  MAX_IMAGE_BYTES,
  ScreenshotConfig,
  WebviewMessage,
  isWebviewMessage,
} from "./protocol";

const SECTION = "codeScreenshot";
/** 单条 init 消息里代码文本的上限，避免把几十 MB 文本塞进 webview 导致卡顿。 */
const MAX_CODE_CHARS = 2_000_000;
/** 一张图最多等这么久的数据，超时清理并发错，绝不无限期挂起。 */
const SAVE_TIMEOUT_MS = 60_000;
/** 面板创建后这么久还没收到 webview 的 ready，就提示用户重开，避免永久停在「正在连接」。 */
const READY_TIMEOUT_MS = 8_000;
/** 浏览器画布硬上限（边长），单张 canvas 超过必失败。 */
export const HARD_MAX_DIMENSION = 16384;
/** 拼接长图允许的最大高度：PNG 没有 canvas 的 16384 限制，但我们仍要一个兜底上限。 */
export const MAX_PNG_HEIGHT = 100_000;
/** 拼接长图允许的最大像素数（约 1.5 亿，约 600MB RGBA），防止异常数据。 */
export const MAX_PNG_PIXELS = 150_000_000;

const APPEARANCES = ["auto", "dark", "light"] as const;

const BACKGROUNDS: readonly BackgroundPreset[] = [
  "auto",
  "dark-gradient",
  "light-gradient",
  "blue-gradient",
  "purple-gradient",
  "solid",
  "transparent",
];

interface PendingSave {
  requestId: string;
  kind: "png" | "svg";
  filePath: string;
  /** 逐块解码后的原始字节，避免把整图拼成一份超大 base64 字符串。 */
  buffers: Buffer[];
  /** 分块总数，0 表示尚未收到第一块。 */
  total: number;
  /** 已收到的原始字节数。 */
  receivedBytes: number;
  /** 正在写盘：防止重复的 image-complete 对同一路径并发写。 */
  finishing: boolean;
  timer: NodeJS.Timeout;
}

/* -------------------------------------------------------------------------- */
/* 纯函数（可单测，不依赖 vscode API）                                          */
/* -------------------------------------------------------------------------- */

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** 把用户设置规整成安全值：任何非法/越界配置都不会导致渲染失控。 */
export function normalizeConfig(raw: Record<string, unknown>): ScreenshotConfig {
  const background = readString(raw.background, "auto") as BackgroundPreset;
  const highlightStyle = readString(raw.highlightStyle, "focus") as HighlightStyle;
  const appearance = readString(raw.appearance, "auto");
  return {
    fontFamily: readString(raw.fontFamily, "").trim(),
    appearance: (APPEARANCES as readonly string[]).includes(appearance)
      ? (appearance as ScreenshotConfig["appearance"])
      : "auto",
    enableHighlight: readBoolean(raw.enableHighlight, true),
    fontSize: clampNumber(raw.fontSize, 14, 8, 40),
    lineHeight: clampNumber(raw.lineHeight, 1.6, 1, 3),
    padding: clampNumber(raw.padding, 32, 0, 200),
    showLineNumbers: readBoolean(raw.showLineNumbers, true),
    highlightLines: readBoolean(raw.highlightLines, true),
    highlightStyle: HIGHLIGHT_STYLES.includes(highlightStyle) ? highlightStyle : "focus",
    realLineNumbers: readBoolean(raw.realLineNumbers, false),
    showWindowTitle: readBoolean(raw.showWindowTitle, true),
    watermark: readString(raw.watermark, "").slice(0, 120),
    background: BACKGROUNDS.includes(background) ? background : "auto",
    cornerRadius: clampNumber(raw.cornerRadius, 16, 0, 48),
    shadow: readBoolean(raw.shadow, true),
    maxDimension: clampNumber(raw.maxDimension, 12000, 2000, HARD_MAX_DIMENSION),
    maxLines: Math.floor(clampNumber(raw.maxLines, 4000, 0, 12000)),
  };
}

/** 从 VS Code 配置里读取并规整。 */
function readConfig(): ScreenshotConfig {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return normalizeConfig({
    fontFamily: cfg.get("fontFamily"),
    appearance: cfg.get("appearance"),
    enableHighlight: cfg.get("enableHighlight"),
    fontSize: cfg.get("fontSize"),
    lineHeight: cfg.get("lineHeight"),
    padding: cfg.get("padding"),
    showLineNumbers: cfg.get("showLineNumbers"),
    highlightLines: cfg.get("highlightLines"),
    highlightStyle: cfg.get("highlightStyle"),
    realLineNumbers: cfg.get("realLineNumbers"),
    showWindowTitle: cfg.get("showWindowTitle"),
    watermark: cfg.get("watermark"),
    background: cfg.get("background"),
    cornerRadius: cfg.get("cornerRadius"),
    shadow: cfg.get("shadow"),
    maxDimension: cfg.get("maxDimension"),
    maxLines: cfg.get("maxLines"),
  });
}

/** 按行数/字符数上限截断代码，并返回被省略的行数（>0 时图片底部会提示）。 */
export function truncateCode(
  code: string,
  maxLines: number,
  maxChars: number
): { code: string; truncatedLines: number } {
  const lines = code.split(/\r\n|\n|\r/);
  let kept = lines;
  let truncatedLines = 0;
  if (maxLines > 0 && lines.length > maxLines) {
    kept = lines.slice(0, maxLines);
    truncatedLines = lines.length - maxLines;
  }
  let text = kept.join("\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncatedLines = Math.max(truncatedLines, 1);
  }
  return { code: text, truncatedLines };
}

/** 清洗 webview 建议的文件名：只保留安全 basename，杜绝路径穿越与非法字符。 */
export function sanitizeFileName(name: string, ext: "png" | "svg"): string {
  let base = readString(name, "").trim();
  base = base.replace(/\.[a-z0-9]{1,6}$/i, "");
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
  // Unicode 格式字符（如 U+202E 双向覆盖）能让文件名显示成另一个样子，直接去掉。
  base = base.replace(/\p{Cf}/gu, "");
  // 连续的点既难看，也容易被系统当成路径片段，统一折叠掉。
  base = base.replace(/\.{2,}/g, ".");
  base = base.replace(/^[.\s-]+/, "").replace(/[.\s-]+$/, "");
  base = base.trim();
  if (base.length > 80) base = base.slice(0, 80).trim();
  if (!base) base = "code-screenshot";
  return `${base}.${ext}`;
}

export type ImageInfo = { width: number; height: number };

/**
 * 校验 PNG 头与 IHDR。这一步很关键：只有确认是「真正的 PNG 图片」才允许写盘，
 * 避免把空白图、半截数据或误传的文本当成图片保存。
 */
export function validatePng(buffer: Buffer): ImageInfo | { error: string } {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) {
    return { error: "生成的图片数据不完整（PNG 长度不足）" };
  }
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (buffer[i] !== signature[i]) {
      return { error: "生成的数据不是有效 PNG（文件头不匹配）" };
    }
  }
  if (buffer.toString("ascii", 12, 16) !== "IHDR") {
    return { error: "生成的 PNG 缺少 IHDR 头信息" };
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    return { error: "生成的 PNG 尺寸为 0" };
  }
  if (width > HARD_MAX_DIMENSION) {
    return { error: `生成的 PNG 宽度 ${width} 超出上限（${HARD_MAX_DIMENSION}）` };
  }
  if (height > MAX_PNG_HEIGHT) {
    return { error: `生成的 PNG 高度 ${height} 超出上限（${MAX_PNG_HEIGHT}）` };
  }
  if (width * height > MAX_PNG_PIXELS) {
    return { error: `生成的 PNG 像素数过大（${width}×${height}）` };
  }
  return { width, height };
}

/** 校验 SVG 是否完整，并尽力解析宽高。 */
export function validateSvg(text: string): ImageInfo | { error: string } {
  const head = text.slice(0, 8192);
  if (!/<svg[\s>]/i.test(head)) return { error: "生成的 SVG 不是有效内容" };
  if (!/<\/svg>\s*$/i.test(text)) return { error: "生成的 SVG 内容不完整" };
  const widthMatch = /\bwidth\s*=\s*"([\d.]+)"/i.exec(head);
  const heightMatch = /\bheight\s*=\s*"([\d.]+)"/i.exec(head);
  return {
    width: widthMatch ? Math.round(Number(widthMatch[1])) : 0,
    height: heightMatch ? Math.round(Number(heightMatch[1])) : 0,
  };
}

/** 文件系统错误 → 中文提示。 */
export function describeFsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "ENOSPC":
      return "磁盘空间不足，无法写入图片。";
    case "EACCES":
    case "EPERM":
      return "没有写入权限，请换一个保存位置（例如工作区目录或桌面）。";
    case "ENOENT":
      return "目标文件夹不存在，请重新选择保存位置。";
    case "EROFS":
      return "目标位置是只读的，请换一个保存位置。";
    default:
      return `写入图片失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 先写临时文件再落到目标路径，避免覆盖时留下半张图。
 * Windows 上 rename 覆盖已存在文件偶发失败，这里回退到 copyFile。
 */
async function writeFileAtomic(filePath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${randomUUID().slice(0, 8)}.tmp`);
  await fs.writeFile(tmp, data, { flag: "w" });
  try {
    await fs.rename(tmp, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY") {
      await fs.copyFile(tmp, filePath);
      await fs.unlink(tmp).catch(() => undefined);
      return;
    }
    await fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* 控制器                                                                      */
/* -------------------------------------------------------------------------- */

export class ScreenshotController implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private webviewReady = false;
  private pendingInit: InitPayload | undefined;
  /** 最近一次下发的初始化内容。webview 重载（崩溃恢复 / Reload Webviews）后靠它补发。 */
  private lastInit: InitPayload | undefined;
  private readyTimer: NodeJS.Timeout | undefined;
  private pendingSave: PendingSave | undefined;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel
  ) {}

  async capture(requireSelection: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showErrorMessage("Code Screenshot：请先打开要截图的代码文件。");
      return;
    }
    const doc = editor.document;
    const selection = editor.selection;
    let range: vscode.Range;
    if (!selection.isEmpty) {
      range = new vscode.Range(selection.start, selection.end);
    } else if (requireSelection) {
      void vscode.window.showWarningMessage("Code Screenshot：请先选中要截图的代码，再执行这个命令。");
      return;
    } else {
      const lastLine = Math.max(0, doc.lineCount - 1);
      range = new vscode.Range(0, 0, lastLine, doc.lineAt(lastLine).range.end.character);
    }

    const raw = doc.getText(range);
    if (!raw.trim()) {
      void vscode.window.showWarningMessage("Code Screenshot：选中的内容是空的，没有可截图的代码。");
      return;
    }

    const config = readConfig();
    const { code, truncatedLines } = truncateCode(raw, config.maxLines, MAX_CODE_CHARS);

    const fileName = path.basename(doc.fileName || "untitled");
    const payload: InitPayload = {
      code,
      languageId: doc.languageId,
      fileName,
      relativePath: this.relativePathOf(doc),
      tabSize: Math.max(1, Math.min(16, Number(editor.options.tabSize) || 4)),
      startLineNumber: range.start.line + 1,
      // 编辑器选区只用来决定「截取哪段代码」，不自动高亮任何行；
      // 高亮由用户在预览里点击 / 拖动行号自己选。
      highlightLineNumbers: [],
      truncatedLines,
      config,
    };

    this.showPanel(payload);
  }

  /** 配置变化时把新配置推给已打开的预览面板。 */
  async refreshConfig(): Promise<void> {
    if (!this.panel || !this.webviewReady) return;
    this.post({ type: "config", payload: readConfig() });
  }

  private relativePathOf(doc: vscode.TextDocument): string {
    if (doc.uri.scheme === "file" && vscode.workspace.workspaceFolders?.length) {
      const rel = vscode.workspace.asRelativePath(doc.uri, false);
      if (rel && rel !== doc.uri.fsPath && !rel.startsWith("..")) return rel;
    }
    return path.basename(doc.fileName || "未命名文件");
  }

  private showPanel(payload: InitPayload): void {
    this.pendingInit = payload;
    if (!this.panel) {
      this.createPanel();
      return;
    }
    this.panel.reveal(undefined, false);
    if (this.webviewReady) {
      this.flushInit();
    }
  }

  private createPanel(): void {
    const panel = vscode.window.createWebviewPanel(
      "codeScreenshot.preview",
      "代码截图预览",
      // 在编辑器右侧打开，不覆盖当前编辑区。
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        // 关键：切走标签页后 webview 不被销毁，避免「保存请求发出去后没人应答」的卡死。
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, "dist"),
          vscode.Uri.joinPath(this.context.extensionUri, "media"),
        ],
      }
    );
    panel.webview.html = getWebviewHtml(panel.webview, this.context.extensionUri);
    // 面板级监听器单独持有，面板销毁时立即释放，避免反复打开面板导致监听器累积。
    const messageDisposable = panel.webview.onDidReceiveMessage((message: unknown) =>
      void this.handleMessage(message)
    );
    const viewStateDisposable = panel.onDidChangeViewState(() => {
      // 每次重新可见都补发一次初始化内容：webview 重载后 webviewReady 已复位，
      // 这里由 ready 消息负责；可见时补发可以兜住「ready 丢失」的极端情况。
      if (panel.visible && this.webviewReady) this.flushInit(true);
    });
    panel.onDidDispose(() => {
      messageDisposable.dispose();
      viewStateDisposable.dispose();
      this.clearReadyTimer();
      this.panel = undefined;
      this.webviewReady = false;
      this.pendingInit = undefined;
      this.abortSave(this.pendingSave?.requestId, "预览面板已关闭，已取消保存。", false);
    });
    this.panel = panel;
    this.webviewReady = false;
    // 兜底：脚本没跑起来 / 被策略拦住时，别让面板永远停在「正在连接扩展…」。
    this.clearReadyTimer();
    this.readyTimer = setTimeout(() => {
      this.readyTimer = undefined;
      if (this.disposed || this.webviewReady || !this.panel) return;
      this.output.appendLine("[警告] 预览面板 8 秒内没有就绪，可能是 webview 脚本被拦截。");
      void vscode.window.showWarningMessage(
        "Code Screenshot：预览面板加载超时。可以重新执行「生成代码截图」再试一次。"
      );
    }, READY_TIMEOUT_MS);
    this.readyTimer.unref?.();
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
  }

  /**
   * 下发初始化内容。
   * force=true 时会重放最近一次的 init，专门用于 webview 重载/重新可见后的补发，
   * 否则面板会一直停在「正在连接扩展…」。
   */
  private flushInit(force = false): void {
    const payload = this.pendingInit ?? (force ? this.lastInit : undefined);
    if (!payload) return;
    this.pendingInit = undefined;
    this.lastInit = payload;
    void this.panel?.webview.postMessage({ type: "init", payload } satisfies HostMessage);
  }

  private post(message: HostMessage): void {
    void this.panel?.webview.postMessage(message);
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (this.disposed) return;
    if (!isWebviewMessage(raw)) {
      this.output.appendLine(`[忽略] 无法识别的消息：${JSON.stringify(raw)?.slice(0, 200)}`);
      return;
    }
    const message: WebviewMessage = raw;
    try {
      switch (message.type) {
        case "ready":
          this.clearReadyTimer();
          this.webviewReady = true;
          // force=true：webview 重载后也要把上一次的内容补发下去。
          this.flushInit(true);
          break;
        case "request-save-target":
          await this.requestSaveTarget(message.payload.requestId, message.payload.suggestedName, message.payload.kind);
          break;
        case "image-chunk":
          this.handleChunk(message.payload);
          break;
        case "image-complete":
          await this.finishSave(message.payload.requestId, message.payload.byteLength);
          break;
        case "image-abort":
          this.abortSave(message.payload.requestId, `已取消保存：${message.payload.reason}`, true);
          break;
        case "copy-done":
          this.output.appendLine(`[复制] ok=${message.payload.ok} ${message.payload.message}`);
          if (message.payload.ok) {
            void this.notifyCopySuccess(message.payload.pixelWidth, message.payload.pixelHeight);
          } else {
            void this.showCopyFailure(message.payload.message);
          }
          break;
        case "notice":
          this.handleNotice(message.payload.level, message.payload.message);
          break;
        case "open-settings":
          void vscode.commands.executeCommand("workbench.action.openSettings", SECTION);
          break;
        default:
          break;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[错误] 处理消息 ${message.type} 失败：${detail}`);
      // 只中止这条消息对应的保存，避免一条坏消息把别的正常保存也取消掉。
      const maybeRequestId = (raw as { payload?: { requestId?: unknown } }).payload?.requestId;
      const failingId =
        typeof maybeRequestId === "string" ? maybeRequestId : this.pendingSave?.requestId;
      this.abortSave(failingId, `处理请求失败：${detail}`, true);
    }
  }

  private handleNotice(level: "info" | "warn" | "error", message: string): void {
    this.output.appendLine(`[提示/${level}] ${message}`);
    const text = `Code Screenshot：${message}`;
    if (level === "error") void vscode.window.showErrorMessage(text);
    else if (level === "warn") void vscode.window.showWarningMessage(text);
  }

  /** 复制成功：走 VS Code 原生信息通知（右下角），可一键转去保存。 */
  private async notifyCopySuccess(pixelWidth?: number, pixelHeight?: number): Promise<void> {
    const size =
      Number.isFinite(pixelWidth) && Number.isFinite(pixelHeight)
        ? `（${pixelWidth}×${pixelHeight} 像素）`
        : "";
    const choice = await vscode.window.showInformationMessage(
      `代码截图已复制到剪贴板${size}，可以直接粘贴到文档或聊天窗口。`,
      "保存 PNG"
    );
    if (choice === "保存 PNG") {
      this.post({ type: "command", payload: { command: "save" } });
    }
  }

  private async showCopyFailure(message: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Code Screenshot：复制图片到剪贴板失败（${message}）。可以改用「保存 PNG」再插入图片。`,
      "保存 PNG",
      "打开设置"
    );
    if (choice === "打开设置") {
      void vscode.commands.executeCommand("workbench.action.openSettings", SECTION);
    } else if (choice === "保存 PNG") {
      this.post({ type: "command", payload: { command: "save" } });
    }
  }

  private async requestSaveTarget(
    requestId: string,
    suggestedName: string,
    kind: "png" | "svg"
  ): Promise<void> {
    if (typeof requestId !== "string" || !requestId) {
      this.output.appendLine("[忽略] 收到缺少 requestId 的保存请求。");
      return;
    }
    if (kind !== "png" && kind !== "svg") {
      this.post({ type: "save-target", payload: { requestId, filePath: null } });
      return;
    }
    if (this.pendingSave) {
      // 已有一个保存请求在等数据：拒绝新的，避免两份数据互相污染后永久卡住。
      this.post({ type: "save-target", payload: { requestId, filePath: null } });
      void vscode.window.showWarningMessage("Code Screenshot：上一次保存还没有结束，请稍候再试。");
      return;
    }
    const defaultUri = this.buildDefaultUri(sanitizeFileName(suggestedName, kind));
    let uri: vscode.Uri | undefined;
    try {
      uri = await vscode.window.showSaveDialog({
        title: kind === "png" ? "保存代码截图（PNG）" : "保存代码截图（SVG）",
        saveLabel: "保存",
        defaultUri,
        filters: kind === "png" ? { "PNG 图片": ["png"] } : { "SVG 矢量图": ["svg"] },
      });
    } catch (error) {
      // 对话框本身失败（网络盘、远程环境异常）也必须给 webview 一个回应，
      // 否则那边会一直等到 2 分钟超时，看起来就像卡死。
      this.output.appendLine(
        `[保存] 打开保存对话框失败：${error instanceof Error ? error.message : String(error)}`
      );
      this.post({ type: "save-target", payload: { requestId, filePath: null } });
      void vscode.window.showWarningMessage(
        `Code Screenshot：无法打开保存对话框（${describeFsError(error)}）`
      );
      return;
    }
    // 用户还在挑路径时面板被关了：直接放弃，不留下无主的等待状态。
    if (!this.panel) {
      this.output.appendLine("[保存] 保存对话框返回时预览面板已关闭，已取消本次保存。");
      return;
    }
    if (!uri) {
      this.post({ type: "save-target", payload: { requestId, filePath: null } });
      return;
    }
    const save: PendingSave = {
      requestId,
      kind,
      filePath: uri.fsPath,
      buffers: [],
      total: 0,
      receivedBytes: 0,
      finishing: false,
      timer: setTimeout(() => undefined, 0),
    };
    this.armTimer(save);
    this.pendingSave = save;
    this.post({ type: "save-target", payload: { requestId, filePath: uri.fsPath } });
  }

  private buildDefaultUri(fileName: string): vscode.Uri | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (folder) return vscode.Uri.joinPath(folder, fileName);
    const doc = vscode.window.activeTextEditor?.document;
    if (doc && doc.uri.scheme === "file") {
      return vscode.Uri.joinPath(doc.uri, "..", fileName);
    }
    return undefined;
  }

  private armTimer(save: PendingSave): void {
    clearTimeout(save.timer);
    save.timer = setTimeout(() => {
      this.abortSave(save.requestId, "等待图片数据超时（60 秒），已取消保存，请重试。", true);
    }, SAVE_TIMEOUT_MS);
    save.timer.unref?.();
  }

  private handleChunk(payload: {
    requestId: string;
    seq: number;
    total: number;
    data: string;
  }): void {
    const save = this.pendingSave;
    if (!save || save.finishing) return; // 用户取消/已开始写盘后 webview 仍在发块：直接丢弃。
    if (payload.requestId !== save.requestId) return;
    const { seq, total, data } = payload;
    if (!Number.isInteger(seq) || seq < 0 || !Number.isInteger(total) || total <= 0 || total > 5000) {
      this.abortSave(save.requestId, "图片数据分块信息异常。", true);
      return;
    }
    if (typeof data !== "string" || data.length === 0 || data.length > 512 * 1024) {
      this.abortSave(save.requestId, "图片数据分块内容异常。", true);
      return;
    }
    // 每块都是 4 的倍数长度、且按 3 字节对齐，才能逐块独立解码。
    if (data.length % 4 !== 0) {
      this.abortSave(save.requestId, "图片数据分块不是合法的 base64 片段。", true);
      return;
    }
    if (save.total === 0) save.total = total;
    else if (save.total !== total) {
      this.abortSave(save.requestId, "图片数据分块数量前后不一致。", true);
      return;
    }
    if (seq < save.buffers.length) return; // 重复块：幂等忽略。
    if (seq !== save.buffers.length) {
      this.abortSave(save.requestId, "图片数据分块乱序，已取消保存。", true);
      return;
    }
    const chunkBuffer = Buffer.from(data, "base64");
    if (chunkBuffer.length === 0) {
      this.abortSave(save.requestId, "图片数据分块为空。", true);
      return;
    }
    save.buffers.push(chunkBuffer);
    save.receivedBytes += chunkBuffer.length;
    if (save.receivedBytes > MAX_IMAGE_BYTES) {
      this.abortSave(save.requestId, "图片数据过大，已取消保存。", true);
      return;
    }
    this.armTimer(save);
  }

  private async finishSave(requestId: string, byteLength: number): Promise<void> {
    const save = this.pendingSave;
    if (!save || save.requestId !== requestId) return;
    // 重复的 image-complete 直接忽略，避免对同一路径并发写盘。
    if (save.finishing) return;
    save.finishing = true;
    if (save.buffers.length === 0 || save.total !== save.buffers.length) {
      this.abortSave(save.requestId, "图片数据不完整，已取消保存。", true);
      return;
    }
    if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength > MAX_IMAGE_BYTES) {
      this.abortSave(save.requestId, "图片大小信息异常，已取消保存。", true);
      return;
    }
    let buffer: Buffer;
    try {
      buffer = Buffer.concat(save.buffers, save.receivedBytes);
    } catch {
      this.abortSave(save.requestId, "图片数据解码失败。", true);
      return;
    }
    if (buffer.length !== byteLength) {
      this.abortSave(
        save.requestId,
        `图片数据长度不一致（收到 ${buffer.length} 字节，声明 ${byteLength} 字节）。`,
        true
      );
      return;
    }
    const info = save.kind === "png" ? validatePng(buffer) : validateSvg(buffer.toString("utf8"));
    if ("error" in info) {
      this.abortSave(save.requestId, info.error, true);
      return;
    }
    // 写盘期间不再受 60 秒计时约束（否则写盘慢时会同时回成功与失败两条结果）。
    clearTimeout(save.timer);
    try {
      await writeFileAtomic(save.filePath, buffer);
    } catch (error) {
      this.abortSave(save.requestId, describeFsError(error), true);
      return;
    }
    clearTimeout(save.timer);
    this.pendingSave = undefined;
    const filePath = save.filePath;
    this.post({ type: "save-result", payload: { requestId, ok: true, filePath } });
    this.output.appendLine(`[保存] 成功 ${filePath}（${info.width}×${info.height}，${buffer.length} 字节）`);
    const hint = info.width > 0 ? `（${info.width}×${info.height}）` : "";
    const action = await vscode.window.showInformationMessage(
      `代码截图已保存${hint}：${path.basename(filePath)}`,
      "复制路径",
      "打开图片"
    );
    if (action === "复制路径") {
      await vscode.env.clipboard.writeText(filePath);
    } else if (action === "打开图片") {
      void vscode.commands.executeCommand("vscode.open", vscode.Uri.file(filePath));
    }
  }

  private abortSave(requestId: string | undefined, message: string, notifyWebview: boolean): void {
    const save = this.pendingSave;
    if (!save || !requestId || save.requestId !== requestId) return;
    clearTimeout(save.timer);
    this.pendingSave = undefined;
    this.output.appendLine(`[保存失败] ${message}`);
    if (notifyWebview) {
      this.post({ type: "save-result", payload: { requestId: save.requestId, ok: false, message } });
      // 保存失败统一用 VS Code 原生错误提示（用户取消 / 面板关闭不弹）。
      if (!message.includes("已取消") && !this.disposed) {
        void vscode.window.showErrorMessage(`Code Screenshot：保存失败 —— ${message}`);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.abortSave(this.pendingSave?.requestId, "插件已停用。", false);
    this.panel?.dispose();
    this.panel = undefined;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Code Screenshot");
  const controller = new ScreenshotController(context, output);
  context.subscriptions.push(
    output,
    controller,
    vscode.commands.registerCommand("codeScreenshot.capture", () => void controller.capture(false)),
    vscode.commands.registerCommand("codeScreenshot.captureSelection", () =>
      void controller.capture(true)
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SECTION)) void controller.refreshConfig();
    })
  );
  output.appendLine(`Code Screenshot 已激活（VS Code ${vscode.version}）。`);
}

export function deactivate(): void {
  /* 无需清理 */
}

/** 仅用于自动化测试：把纯函数暴露出来，不参与运行时逻辑。 */
export const __testing = {
  normalizeConfig,
  truncateCode,
  sanitizeFileName,
  validatePng,
  validateSvg,
  describeFsError,
  writeFileAtomic,
  HARD_MAX_DIMENSION,
};
