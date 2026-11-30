import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

/** 生成一份带随机 nonce 的 CSP，避免 webview 内联脚本被注入执行。 */
function makeNonce(): string {
  return randomBytes(16).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
}

/**
 * 预览面板的 HTML（中文界面）。
 * 注意：这里不内联任何脚本逻辑，全部通过 dist/webview.js 加载，满足 CSP。
 */
export function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = makeNonce();
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "webview.js")
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "webview.css")
  );
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data: blob:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource} data:`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>代码截图预览</title>
<link rel="stylesheet" href="${styleUri}" />
</head>
<body>
<div class="app">
  <header class="toolbar" role="toolbar" aria-label="截图工具栏">
    <div class="group">
      <button id="btn-copy" class="btn primary" title="把图片复制到剪贴板（Ctrl+C）">复制</button>
      <button id="btn-save" class="btn" title="保存为 PNG 图片（Ctrl+S）">保存 PNG</button>
      <button id="btn-save-svg" class="btn" title="保存为 SVG 矢量图，放大不模糊">保存 SVG</button>
    </div>
      <label class="field" for="sel-background"><span>背景</span>
        <select id="sel-background">
          <option value="auto">跟随主题</option>
          <option value="dark-gradient">深色渐变</option>
          <option value="light-gradient">浅色渐变</option>
          <option value="blue-gradient">蓝色渐变</option>
          <option value="purple-gradient">紫色渐变</option>
          <option value="solid">纯色</option>
          <option value="transparent">透明</option>
        </select>
      </label>
      <label class="field" for="sel-theme"><span>外观</span>
        <select id="sel-theme">
          <option value="auto">跟随编辑器</option>
          <option value="dark">深色</option>
          <option value="light">浅色</option>
        </select>
      </label>
      <label class="field checkbox" for="chk-lines"><input type="checkbox" id="chk-lines" checked /><span>行号</span></label>
      <label class="field checkbox" for="chk-highlight"><input type="checkbox" id="chk-highlight" checked /><span>高亮行</span></label>
      <label class="field" for="sel-highlight-style"><span>高亮样式</span>
        <select id="sel-highlight-style">
          <option value="focus">聚焦</option>
          <option value="git-add">Git 新增</option>
          <option value="git-remove">Git 删除</option>
        </select>
      </label>
      <label class="field" for="sel-font-size"><span>字号</span>
        <select id="sel-font-size">
          <option value="0">跟随设置</option>
          <option value="12">12</option>
          <option value="14">14</option>
          <option value="16">16</option>
          <option value="18">18</option>
          <option value="20">20</option>
          <option value="24">24</option>
        </select>
      </label>
      <label class="field" for="rng-zoom"><span>缩放</span><input type="range" id="rng-zoom" min="10" max="200" step="10" value="100" /><span id="lbl-zoom" class="zoom-label">100%</span></label>
    <div class="group status-group">
      <span id="status" class="status" role="status">准备中…</span>
      <button id="btn-settings" class="btn" title="打开 Code Screenshot 的 VS Code 原生设置">设置</button>
    </div>
  </header>
  <main class="stage" id="stage">
    <div class="canvas-wrap" id="canvas-wrap">
      <canvas id="shot" aria-label="代码截图预览"></canvas>
    </div>
  </main>
  <footer class="hint" id="hint">提示：点击图片左侧行号切换高亮，按住拖动可选连续多行；Ctrl+C 复制图片，Ctrl+S 保存 PNG。</footer>
  <div id="busy" class="busy" hidden><div class="spinner" aria-hidden="true"></div><span id="busy-text">正在生成…</span></div>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
