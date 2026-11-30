/**
 * 复制图片到剪贴板。
 *
 * 这是「复制出来是源代码文本而不是图片」这个 bug 的修复核心：
 * 1. 复制前无条件清空页面选区 —— 即使后续任何回退路径触发了浏览器的文本复制分支，
 *    也没有任何代码文本可供复制；
 * 2. 首选 navigator.clipboard.write + ClipboardItem 写 image/png，文本槽位只放一句固定说明，
 *    因此无论宿主以什么形式落库，剪贴板里都不可能出现源代码；
 * 3. 旧版回退只在一个「只有一张 <img>、没有任何文本节点」的隔离 DOM 里选中图片执行
 *    document.execCommand('copy')，从结构上杜绝复制到页面代码；
 * 4. 每条路径都带超时，绝不让界面永久停在「正在复制」。
 */
import { friendlyError, withTimeout } from "./async";

export type CopyMethod = "clipboard-image" | "clipboard-image-only" | "legacy-image";

export type CopyResult = { ok: true; method: CopyMethod } | { ok: false; message: string };

/**
 * 图片数据。允许直接传 Promise<Blob>：这样调用方可以在点击处理的同步阶段就把
 * ClipboardItem 构造出来（部分浏览器要求 ClipboardItem 必须在用户手势内创建），
 * 而真正的编码在后台异步完成。
 */
export type ImageSource = Blob | Promise<Blob>;

export interface ClipboardEnv {
  clipboard?: {
    write?: (items: unknown[]) => Promise<void>;
  };
  ClipboardItemCtor?: new (items: Record<string, Blob | Promise<Blob>>) => unknown;
  document: Document;
  window: Window & typeof globalThis;
  /** 读写超时，默认 8 秒。 */
  timeoutMs?: number;
  /** 测试可注入，避免依赖 FileReader。 */
  blobToDataUrl?: (blob: Blob) => Promise<string>;
}

const DEFAULT_TIMEOUT_MS = 8_000;
/** 旧版回退要把图片转 dataURL，过大的图直接放弃，避免主线程长时间阻塞。 */
const LEGACY_MAX_BYTES = 8 * 1024 * 1024;

function safeText(error: unknown): string {
  if (error instanceof Error) return error.name ? `${error.name}` : error.message;
  return String(error);
}

function describeClipboardError(error: unknown): string {
  const name = safeText(error);
  switch (name) {
    case "NotAllowedError":
      return "浏览器拒绝了剪贴板权限（NotAllowedError）";
    case "SecurityError":
      return "当前页面不是安全上下文，无法写入图片剪贴板（SecurityError）";
    case "NotFoundError":
      return "系统剪贴板不可用（NotFoundError）";
    case "DataError":
      return "图片数据无法写入剪贴板（DataError）";
    default:
      return friendlyError(error, "写入剪贴板失败");
  }
}

function clearSelection(env: ClipboardEnv): void {
  try {
    env.window.getSelection?.()?.removeAllRanges();
  } catch {
    /* 忽略：没有选区也不影响复制 */
  }
}

function defaultBlobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片数据失败"));
    reader.readAsDataURL(blob);
  });
}

/**
 * 「只放一张图」的隔离复制：DOM 里没有任何文本节点，所以 execCommand 只可能复制图片。
 * 用完立刻清选区并移除节点。
 */
async function copyViaIsolatedImage(blob: Blob, env: ClipboardEnv, timeoutMs: number): Promise<boolean> {
  if (blob.size > LEGACY_MAX_BYTES) {
    throw new Error("图片超过 8 MB，已跳过旧版复制方式");
  }
  const doc = env.document;
  const toDataUrl = env.blobToDataUrl ?? defaultBlobToDataUrl;
  const dataUrl = await withTimeout(toDataUrl(blob), timeoutMs, "读取图片数据超时");
  const host = doc.createElement("div");
  host.setAttribute("data-code-screenshot-clipboard", "true");
  host.contentEditable = "true";
  host.style.cssText =
    "position:fixed;left:-100000px;top:0;width:2px;height:2px;overflow:hidden;opacity:0;pointer-events:none;";
  const image = doc.createElement("img");
  image.alt = "代码截图";
  image.src = dataUrl;
  host.appendChild(image);
  doc.body.appendChild(host);
  const previousActive = doc.activeElement as HTMLElement | null;
  try {
    if (typeof image.decode === "function") {
      await withTimeout(image.decode(), timeoutMs, "图片解码超时");
    } else {
      await withTimeout(
        new Promise<void>((resolve) => {
          image.onload = () => resolve();
          image.onerror = () => resolve();
        }),
        timeoutMs,
        "图片加载超时"
      );
    }
    host.focus();
    const selection = env.window.getSelection?.() ?? null;
    // 没有选区 API 时不能退化成「复制当前选区」——那正是会复制到页面文本的危险路径。
    if (!selection) throw new Error("当前环境没有选区 API，无法使用旧版复制方式");
    selection.removeAllRanges();
    const range = doc.createRange();
    range.selectNode(image);
    selection.addRange(range);
    const ok = doc.execCommand("copy") === true;
    selection.removeAllRanges();
    return ok;
  } finally {
    host.remove();
    previousActive?.focus?.();
    clearSelection(env);
  }
}

/** 等待图片数据（Blob 或 Promise<Blob>），并校验确实是二进制数据。 */
async function resolveBlob(source: ImageSource, timeoutMs: number): Promise<Blob> {
  const value = await withTimeout(Promise.resolve(source), timeoutMs, "等待图片数据超时");
  if (!value || typeof value.size !== "number" || typeof value.arrayBuffer !== "function") {
    throw new Error("图片数据无效");
  }
  return value;
}

/** 按「图片优先、文本永不出现源代码」的顺序尝试写入剪贴板。 */
export async function copyImageToClipboard(
  source: ImageSource,
  env: ClipboardEnv
): Promise<CopyResult> {
  const timeoutMs = env.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 第 0 步：先清选区，这是防止「复制成源代码」的第一道闸。
  clearSelection(env);

  const failures: string[] = [];
  const Item = env.ClipboardItemCtor;
  const write = env.clipboard?.write;

  if (typeof Item === "function" && typeof write === "function") {
    // 首选：图片 + 固定说明文字。
    try {
      const item = new Item({
        "image/png": source,
        "text/plain": new Blob(["Code Screenshot 图片"], { type: "text/plain" }),
      });
      await withTimeout(write.call(env.clipboard, [item]), timeoutMs, "写入剪贴板超时（8 秒）");
      return { ok: true, method: "clipboard-image" };
    } catch (error) {
      failures.push(describeClipboardError(error));
    }
    // 回退 1：只写图片（个别环境多类型会整体失败）。
    try {
      const item = new Item({ "image/png": source });
      await withTimeout(write.call(env.clipboard, [item]), timeoutMs, "写入剪贴板超时（8 秒）");
      return { ok: true, method: "clipboard-image-only" };
    } catch (error) {
      failures.push(describeClipboardError(error));
    }
  } else {
    failures.push("当前环境不支持 ClipboardItem API");
  }

  // 回退 2：隔离图片 DOM + execCommand('copy')。这条路径必须拿到真实 Blob。
  try {
    const blob = await resolveBlob(source, timeoutMs);
    const ok = await copyViaIsolatedImage(blob, env, timeoutMs);
    if (ok) return { ok: true, method: "legacy-image" };
    failures.push("旧版复制方式返回失败");
  } catch (error) {
    failures.push(friendlyError(error, "旧版复制方式失败"));
  }

  return {
    ok: false,
    message: failures.length > 0 ? failures[failures.length - 1] : "未知原因",
  };
}
