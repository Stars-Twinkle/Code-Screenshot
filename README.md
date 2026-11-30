# VsCode Code Screenshot

把选中的代码一键生成漂亮图片的 VS Code 扩展，中文界面。可以复制到剪贴板，或保存成 PNG / SVG。

**[在 VS Code Marketplace 安装](https://marketplace.visualstudio.com/items?itemName=starstwinkle.st-code-screenshot)** · [GitHub Releases](https://github.com/Stars-Twinkle/Code-Screenshot/releases)

![效果示例](https://raw.githubusercontent.com/Stars-Twinkle/Code-Screenshot/main/media/sample-git-add.png)

> C++ 代码截图：深色主题、行号、语法高亮，第 3–4 行使用「Git 新增」高亮样式。

![预览面板](https://raw.githubusercontent.com/Stars-Twinkle/Code-Screenshot/main/media/narrow-420.png)

> 预览面板（420px 窄面板下的中文工具栏）：复制 / 保存 PNG / 保存 SVG / 背景 / 外观 / 高亮样式 / 字号 / 缩放 / 设置。

## 安装

- **Marketplace（推荐）**：在 VS Code 扩展视图搜索 `Code Screenshot`，或执行：

  ```bash
  code --install-extension starstwinkle.st-code-screenshot
  ```

- **手动安装**：从 [Releases](https://github.com/Stars-Twinkle/Code-Screenshot/releases) 下载 `code-screenshot-*.vsix`，然后：

  ```bash
  code --install-extension st-code-screenshot-1.1.12.vsix
  ```

它参考了 CodeSnap / CodeSnap-plus 的操作方式，但重点重写了「复制」和「保存」两条链路，专门修掉同类插件里常见的两个问题：

1. **复制或保存时偶发卡死**（界面一直停在「正在生成」，按钮点不动）；
2. **点「复制」后粘贴出来的是源代码文本，而不是图片**。

## 功能

- 编辑器里选中代码（不选则截取整个文件），右键 **生成代码截图**，或按 `Ctrl+Shift+P` 执行 `Code Screenshot: 生成代码截图`。
- 预览面板里可以：
  - **复制**：图片写入系统剪贴板，可直接粘贴到文档、聊天窗口；复制成功后由 VS Code 原生通知提示（右下角，带像素尺寸，可一键「保存 PNG」）；
  - **保存 PNG**：选择路径后保存位图；
  - **保存 SVG**：矢量图，放大不模糊；
  - 切换背景（跟随主题 / 深色渐变 / 浅色渐变 / 蓝色 / 紫色 / 纯色 / 透明）；
  - 切换深浅外观、开关行号、开关行高亮、预览缩放；
  - 点击图片左侧行号切换单行高亮，**按住拖动可选连续多行**；编辑器里的选区只决定「截取哪段代码」，不会自动高亮。高亮样式支持 **聚焦 / Git 新增 / Git 删除** 三种（对应 CodeSnap-plus 的 focus / git-add / git-remove）。
  - 预览里可以直接调字号和缩放（长图默认适应面板宽度，导出图不受预览缩放影响）。缩进固定跟随编辑器的 tabSize，不提供单独设置。
  - 工具栏「设置」按钮直接跳转 VS Code 原生设置（自动定位到 Code Screenshot 配置）。
  - **长代码自适应**：单张放不下时会自动分段绘制、再拼接成**一张**高清长图——复制和保存仍然是一张图，不会拆成多张。
- 自动语法高亮（highlight.js，内置 27 种常用语言）。
- 中文界面：按钮、提示、错误信息全部中文。

## 为什么它不会卡死、也不会复制出源码

这部分是这次重写的核心，代码里都留有对应注释，方便核对。

### 复制只会是图片

- 「复制」全程使用 `navigator.clipboard.write` + `ClipboardItem`，只写 `image/png`（附带一句固定的 `text/plain` 说明「Code Screenshot 图片」）；
- **从不**调用 `document.execCommand('copy')` 去复制页面上的选区，也**从不**调用 `vscode.env.clipboard.writeText` 往剪贴板塞文本；
- 复制前会先 `getSelection().removeAllRanges()` 清空选区；万一需要回退到旧版 `execCommand`，也只会选中一个「隔离 DOM 里唯一的 `<img>`」，那个 DOM 里没有任何文本节点，结构上不可能复制出源码；
- 如果所有路径都失败，会给出明确的中文原因，并引导改用「保存 PNG」，而不是悄悄写一段文字进剪贴板。

### 保存有明确边界，不会无限等待

- 每条链路的等待都有超时：写入剪贴板 8 秒、生成 PNG 30 秒、等待保存对话框 2 分钟、等待写入结果 70 秒；任一超时都会恢复界面并给出中文提示；
- 生成 PNG 用异步的 `canvas.toBlob()`，不用会冻结主线程的 `toDataURL()`；
- 画布尺寸有双重守卫：先按 `computeScalePlan` 把「设备像素比 × 内容尺寸」压到 16384px 边长、1600 万像素以内，超限自动降低清晰度；实在放不下就直接给出中文错误，**不会**把 20000×20000 这种尺寸交给浏览器（这是同类插件卡死的常见原因）；
- 代码按总行数（`codeScreenshot.maxLines`，默认 4000，可在设置里改）和字符数截断，截断会在图片底部标注；
- 图片数据按 192 KB 的 base64 分块传给扩展进程，逐块累积、块序校验、重复块幂等丢弃，避免一次性超大消息；
- 同一时刻只允许一个保存请求，重复点击会被拒绝；用户取消对话框时**完全不生成、不传输**；
- 扩展端在写盘前校验 PNG 头与 IHDR（宽高非 0、不超上限），写盘失败会清理临时文件；
- **超长代码不会去撑 canvas**：单张需要降清晰度时，自动分段画到多个小画布，再逐行拼接、手工编码成一张任意长度的 PNG（绕开 canvas 16384px 硬上限），复制/保存仍是单张；
- webview 开启 `retainContextWhenHidden`，切走标签页不会被销毁，避免「请求发出去却没人应答」；
- 等待与节流统一用 `setTimeout(0)` 而不是 `requestAnimationFrame`，因为 webview 被隐藏时 rAF 根本不回调——那正是「假死」的来源之一。

## 上游问题根因对照

这次修复不是猜测，先定位了 CodeSnap / CodeSnap-plus 的具体实现（调研记录见 [notes/research.md](notes/research.md)，含源码行号与 issue 证据）。下面是根因与对应处理：

| 上游的问题（有源码/issue 证据） | 本插件的处理 |
| --- | --- |
| 把系统剪贴板当数据通道：每次刷新执行 `editor.action.clipboardCopyWithSyntaxHighlightingAction` 写入源码，webview 再 `execCommand('paste')` 读回；图片写入是 fire-and-forget，失败时剪贴板里只剩源码 | 完全不用剪贴板传代码，宿主通过 `postMessage` 传文本；复制图片只走 `ClipboardItem` |
| `document.addEventListener('copy')` 没有 `preventDefault()`，Ctrl+C 会把选中的代码当文本复制 | 预览里没有可选文本，Ctrl+C 被接管为复制图片，且复制前清空选区 |
| `navigator.clipboard.write(...)` 不 `await`、不 `catch`，失败无声 | 每次写入都 `await` + `try/catch`，三级回退，每一步 8 秒超时 |
| `dom-to-image` 逐元素内联计算样式后同步光栅化，`scale: 2` 且无尺寸上限，几百行就可能 >20 秒、>1.34 亿像素直接崩 | 自绘 canvas；先算尺寸并压到 16384px / 1600 万像素内；用异步 `toBlob` |
| 按钮监听器写在消息处理函数里反复注册，一次点击触发几十次并发渲染 | 监听器只在启动时注册一次，并加 busy 锁、操作序号与渲染令牌（旧操作/旧渲染自动作废） |
| 保存走 `toDataURL` → base64 `postMessage` → `fs.writeFile`，不 `await`、不校验空数据 | 分块传输 + 块序/长度/PNG 头/尺寸校验 + 原子写盘 + 全程 `await` |
| 没开 `retainContextWhenHidden`、没有 ready 握手，隐藏或重载后请求无人应答 | 开启保留上下文；`ready` 握手后才发 init，并保留最近一次内容，webview 重载/崩溃恢复后自动补发；8 秒未就绪会提示重开面板 |

## 配置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `codeScreenshot.fontFamily` | 空（跟随编辑器） | 截图使用的字体 |
| `codeScreenshot.fontSize` | 14 | 字号 |
| `codeScreenshot.lineHeight` | 1.6 | 行高倍数 |
| `codeScreenshot.padding` | 32 | 代码区留白 |
| `codeScreenshot.showLineNumbers` | true | 显示行号 |
| `codeScreenshot.highlightLines` | true | 高亮选中行 |
| `codeScreenshot.highlightStyle` | focus | 高亮样式：focus（聚焦）/ git-add（绿色）/ git-remove（红色） |
| `codeScreenshot.showWindowTitle` | true | 顶部文件名标题栏 |
| `codeScreenshot.watermark` | 空 | 右下角水印文字 |
| `codeScreenshot.background` | auto | 背景样式 |
| `codeScreenshot.cornerRadius` | 16 | 卡片圆角 |
| `codeScreenshot.shadow` | true | 卡片投影 |
| `codeScreenshot.maxDimension` | 12000 | 图片最大边长 |
| `codeScreenshot.maxLines` | 4000 | 导出的总行数上限（0–12000），超出会截断并在图底部提示 |

## 快捷键

- `Ctrl+C`（预览面板内）：复制图片
- `Ctrl+S`（预览面板内）：保存 PNG

也可以自己在 `keybindings.json` 里给命令 `codeScreenshot.capture` 绑定快捷键。

## 开发

```bash
npm install
npm run build        # 打包 dist/extension.js 与 dist/webview.js
npm run typecheck    # TypeScript 类型检查
npm test             # 全部测试：宿主 + 布局/剪贴板 + 渲染 + webview 集成（jsdom）
npm run package      # 生成 code-screenshot-<版本>.vsix
```

测试共 96 项，覆盖：保存分块/去重/乱序/超时/异常、复制三级回退（含「绝不写文本」断言）、画布像素上限、渲染绘制与 SVG 转义、webview 的忙锁与「保存中刷新内容」等回归场景。

安装本地包：

```bash
code --install-extension code-screenshot-1.0.0.vsix
```

## 目录结构

```
src/
  extension.ts        扩展入口：命令、面板、分块接收、校验与写盘
  protocol.ts         扩展与 webview 的消息协议
  html.ts             webview HTML（CSP nonce + 中文界面）
  webview/
    main.ts           预览面板交互：复制/保存/渲染调度/超时
    renderer.ts       高亮、主题、canvas 绘制、PNG/SVG 导出
    layout.ts         纯计算：尺寸、像素上限守卫、分块（可单测）
    clipboard.ts      复制图片的三级回退策略
    async.ts          withTimeout / nextTick
scripts/
  host-sim.cjs        扩展宿主自动化测试
  webview-unit.cjs    布局与剪贴板测试
  render-unit.cjs     渲染测试
  make-icon.py        生成图标
  package.cjs         生成 vsix
```

## 已知限制

- 剪贴板写图片依赖 VS Code webview 的 Clipboard API；个别系统策略会禁用该权限，此时请用「保存 PNG」（插件会明确提示，不会退化成复制源码）。
- 单行特别长（几万字符）的代码可能超出画布宽度上限，插件会给出中文错误而不是卡住，建议先手动折行。
- SVG 里的字体取决于打开图片的软件，可能和截图里的字体略有差异。

## License

MIT
