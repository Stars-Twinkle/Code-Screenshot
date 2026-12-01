/**
 * 扩展宿主与 webview 之间的消息协议。
 *
 * 设计要点（针对「复制/保存概率卡死」「复制出来是源代码」两个 bug）：
 * 1. webview 只发「图片原始字节的 base64 分块」，扩展宿主不做任何二次编码，
 *    且分块大小固定，避免一次性超大字符串造成主线程长任务。
 * 2. 每个保存请求有 requestId，宿主侧只接受「当前挂起请求」的块，重复/乱序/陈旧
 *    数据一律丢弃，避免并发请求互相污染导致永不完成（表现为卡死）。
 * 3. 复制完全在 webview 内完成，宿主从不调用 vscode.env.clipboard.writeText，
 *    因此剪贴板里永远不会出现源代码文本。
 */

/** 每个 base64 分块的字符数（约 144 KB 原始字节），兼顾消息开销与单条消息体积。 */
export const IMAGE_CHUNK_SIZE = 192 * 1024;

/**
 * 每个分块对应的原始字节数。
 * 必须是 3 的倍数，这样每一块的 base64 都能独立解码——扩展端因此可以逐块解码，
 * 不必先把整张图拼成一个巨大的 base64 字符串（可显著降低内存峰值）。
 */
export const IMAGE_CHUNK_BYTES = (IMAGE_CHUNK_SIZE / 4) * 3;

/** 单张图片允许的最大原始字节数（32 MB），超出说明渲染失控，直接拒绝。 */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export type BackgroundPreset =
  | "auto"
  | "dark-gradient"
  | "light-gradient"
  | "blue-gradient"
  | "purple-gradient"
  | "solid"
  | "transparent";

/**
 * 高亮行样式，对齐 CodeSnap-plus 的三种样式：
 * - focus：普通聚焦高亮；
 * - git-add：绿色，像 diff 里新增的行；
 * - git-remove：红色，像 diff 里删除的行。
 */
export type HighlightStyle = "focus" | "git-add" | "git-remove";

export const HIGHLIGHT_STYLES: readonly HighlightStyle[] = ["focus", "git-add", "git-remove"];

export interface ScreenshotConfig {
  fontFamily: string;
  /** 截图深浅外观（只能从 VS Code 设置改）。 */
  appearance: "auto" | "dark" | "light";
  /** 高亮功能总开关（关闭后不渲染高亮，预览里也隐藏高亮相关控件）。 */
  enableHighlight: boolean;
  fontSize: number;
  lineHeight: number;
  padding: number;
  showLineNumbers: boolean;
  highlightLines: boolean;
  highlightStyle: HighlightStyle;
  /** 选中部分代码时，行号显示它在原文件中的真实行号（关闭则从 1 开始）。 */
  realLineNumbers: boolean;
  showWindowTitle: boolean;
  watermark: string;
  background: BackgroundPreset;
  cornerRadius: number;
  shadow: boolean;
  maxDimension: number;
  maxLines: number;
}

export interface InitPayload {
  code: string;
  languageId: string;
  fileName: string;
  /** 去掉工作区前缀的相对路径，用于标题栏。 */
  relativePath: string;
  tabSize: number;
  /** 截取代码第一行在原文件中的行号（1 起始）。 */
  startLineNumber: number;
  /** 需要高亮的行号（1 起始，相对于截取内容）。 */
  highlightLineNumbers: number[];
  /** 因为行数/长度上限被截断的行数，>0 时在图片底部提示。 */
  truncatedLines: number;
  config: ScreenshotConfig;
}

export type HostMessage =
  | { type: "init"; payload: InitPayload }
  | { type: "config"; payload: ScreenshotConfig }
  | { type: "command"; payload: { command: "copy" | "save" | "saveSvg" } }
  | {
      type: "save-target";
      payload: { requestId: string; filePath: string | null };
    }
  | {
      type: "save-result";
      payload: { requestId: string; ok: boolean; filePath?: string; message?: string };
    };

export type WebviewMessage =
  | { type: "ready" }
  | {
      type: "request-save-target";
      payload: { requestId: string; suggestedName: string; kind: "png" | "svg" };
    }
  | {
      type: "image-chunk";
      payload: { requestId: string; seq: number; total: number; data: string };
    }
  | {
      type: "image-complete";
      payload: { requestId: string; byteLength: number };
    }
  | { type: "image-abort"; payload: { requestId: string; reason: string } }
  | {
      type: "copy-done";
      payload: { ok: boolean; message: string; pixelWidth?: number; pixelHeight?: number };
    }
  | { type: "notice"; payload: { level: "info" | "warn" | "error"; message: string } }
  | { type: "open-settings" };

export function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (typeof value !== "object" || value === null) return false;
  const message = value as { type?: unknown; payload?: unknown };
  const payload = message.payload as Record<string, unknown> | undefined;
  const isString = (input: unknown): boolean => typeof input === "string";
  const isInteger = (input: unknown): boolean => Number.isInteger(input);
  switch (message.type) {
    case "ready":
    case "open-settings":
      return true;
    case "request-save-target":
      return (
        !!payload &&
        isString(payload.requestId) &&
        isString(payload.suggestedName) &&
        (payload.kind === "png" || payload.kind === "svg")
      );
    case "image-chunk":
      return (
        !!payload &&
        isString(payload.requestId) &&
        isInteger(payload.seq) &&
        isInteger(payload.total) &&
        isString(payload.data) &&
        (payload.data as string).length > 0
      );
    case "image-complete":
      return !!payload && isString(payload.requestId) && isInteger(payload.byteLength);
    case "image-abort":
      return !!payload && isString(payload.requestId) && isString(payload.reason);
    case "copy-done":
      return !!payload && typeof payload.ok === "boolean" && isString(payload.message);
    case "notice":
      return (
        !!payload &&
        (payload.level === "info" || payload.level === "warn" || payload.level === "error") &&
        isString(payload.message)
      );
    default:
      return false;
  }
}
