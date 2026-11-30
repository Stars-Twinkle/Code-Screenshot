import { build, context } from "esbuild";
import { mkdirSync } from "node:fs";

const watch = process.argv.includes("--watch");
mkdirSync("dist", { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const shared = {
  bundle: true,
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  logLevel: "info",
  target: ["es2022"],
  legalComments: "none",
};

/** 扩展宿主：Node + CommonJS，vscode 由运行时提供。 */
const host = {
  ...shared,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  external: ["vscode"],
};

/** 预览面板 webview：浏览器环境 + IIFE，CSS 抽成 dist/webview.css。 */
const ui = {
  ...shared,
  entryPoints: ["src/webview/main.ts"],
  outfile: "dist/webview.js",
  platform: "browser",
  format: "iife",
};

if (watch) {
  const hostCtx = await context(host);
  const uiCtx = await context(ui);
  await Promise.all([hostCtx.watch(), uiCtx.watch()]);
  console.log("[watch] 监听中…");
} else {
  await Promise.all([build(host), build(ui)]);
  console.log("[build] 完成");
}
