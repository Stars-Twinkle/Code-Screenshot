#!/usr/bin/env node
"use strict";
/**
 * png.ts 的自编码 PNG 单测：用 Node 的 zlib 反解，确认输出是合法 PNG。
 * 覆盖：小尺寸、跨块（blockRows 边界）、多块大尺寸。
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const zlib = require("node:zlib");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });
const outfile = path.join(OUT_DIR, "png.test.cjs");
esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/webview/png.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  outfile,
  logLevel: "silent",
});
const { encodePng } = require(outfile);

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  \u2717 ${name}\n      ${String(error.message).split("\n").join("\n      ")}`);
  }
}

function parsePng(buffer) {
  const signature = [...buffer.subarray(0, 8)];
  let offset = 8;
  let ihdr = null;
  const idat = [];
  let sawIend = false;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const crc = buffer.readUInt32BE(offset + 8 + length);
    // 校验 CRC
    const computed = (() => {
      const table = (() => {
        const t = new Int32Array(256);
        for (let n = 0; n < 256; n += 1) {
          let c = n;
          for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          t[n] = c;
        }
        return t;
      })();
      let c = -1;
      const bytes = Buffer.concat([Buffer.from(type, "ascii"), data]);
      for (let i = 0; i < bytes.length; i += 1) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
      return (c ^ -1) >>> 0;
    })();
    assert.equal(crc, computed, `chunk ${type} CRC 错误`);
    if (type === "IHDR") ihdr = data;
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") sawIend = true;
    offset += 12 + length;
  }
  return { signature, ihdr, idat, sawIend };
}

async function main() {
  console.log("PNG 编码器测试\n=================");

  await check("小尺寸 PNG 结构合法且像素可还原", async () => {
    const width = 5;
    const height = 7;
    const fill = (x, y) => [x * 40 % 256, y * 30 % 256, (x + y) * 20 % 256, 255];
    const blob = await encodePng(width, height, (y0, rows, out) => {
      for (let r = 0; r < rows; r += 1) {
        const base = r * (1 + width * 4);
        out[base] = 0;
        for (let x = 0; x < width; x += 1) {
          const [rr, gg, bb, aa] = fill(x, y0 + r);
          const offset = base + 1 + x * 4;
          out[offset] = rr;
          out[offset + 1] = gg;
          out[offset + 2] = bb;
          out[offset + 3] = aa;
        }
      }
    });
    const png = Buffer.from(await blob.arrayBuffer());
    const { signature, ihdr, idat, sawIend } = parsePng(png);
    assert.deepEqual(signature, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(ihdr.readUInt32BE(0), width);
    assert.equal(ihdr.readUInt32BE(4), height);
    assert.equal(ihdr[8], 8);
    assert.equal(ihdr[9], 6);
    assert.equal(sawIend, true, "缺少 IEND");
    const raw = zlib.inflateSync(Buffer.concat(idat));
    assert.equal(raw.length, height * (1 + width * 4));
    const lastRow = (height - 1) * (1 + width * 4);
    assert.equal(raw[lastRow], 0, "filter 字节应为 0");
    const [rr, gg, bb, aa] = fill(3, height - 1);
    assert.deepEqual([...raw.subarray(lastRow + 1 + 3 * 4, lastRow + 1 + 3 * 4 + 4)], [rr, gg, bb, aa]);
  });

  await check("跨块边界（blockRows=4）时像素顺序正确", async () => {
    const width = 3;
    const height = 11;
    const blob = await encodePng(
      width,
      height,
      (y0, rows, out) => {
        for (let r = 0; r < rows; r += 1) {
          const base = r * (1 + width * 4);
          out[base] = 0;
          for (let x = 0; x < width; x += 1) {
            const offset = base + 1 + x * 4;
            out[offset] = (y0 + r) & 255;
            out[offset + 1] = x & 255;
            out[offset + 2] = 99;
            out[offset + 3] = 255;
          }
        }
      },
      { blockRows: 4 }
    );
    const png = Buffer.from(await blob.arrayBuffer());
    const { idat } = parsePng(png);
    const raw = zlib.inflateSync(Buffer.concat(idat));
    for (let y = 0; y < height; y += 1) {
      const base = y * (1 + width * 4);
      for (let x = 0; x < width; x += 1) {
        const offset = base + 1 + x * 4;
        assert.equal(raw[offset], y & 255, `第 ${y} 行 R 通道错误`);
        assert.equal(raw[offset + 1], x & 255, `第 ${y} 行 G 通道错误`);
        assert.equal(raw[offset + 3], 255);
      }
    }
  });

  await check("大尺寸（1200×9000）编码成功且体积可控", async () => {
    const width = 1200;
    const height = 9000;
    const startedAt = Date.now();
    const blob = await encodePng(width, height, (y0, rows, out) => {
      for (let r = 0; r < rows; r += 1) {
        const base = r * (1 + width * 4);
        out[base] = 0;
        for (let x = 0; x < width; x += 1) {
          const offset = base + 1 + x * 4;
          out[offset] = 0x25;
          out[offset + 1] = 0x25;
          out[offset + 2] = 0x26;
          out[offset + 3] = 255;
        }
      }
    });
    const elapsed = Date.now() - startedAt;
    const png = Buffer.from(await blob.arrayBuffer());
    const { ihdr, sawIend } = parsePng(png);
    assert.equal(ihdr.readUInt32BE(0), width);
    assert.equal(ihdr.readUInt32BE(4), height);
    assert.equal(sawIend, true);
    assert.ok(png.length > 1000, `体积异常：${png.length}`);
    console.log(`      （1200×9000 编码 ${elapsed} ms，${(png.length / 1024 / 1024).toFixed(2)} MB）`);
  });

  await check("非法尺寸被拒绝", async () => {
    await assert.rejects(() => encodePng(0, 10, () => {}), /尺寸无效/);
    await assert.rejects(() => encodePng(10, -1, () => {}), /尺寸无效/);
  });

  console.log(`\n================================`);
  if (failures.length === 0) {
    console.log(`全部通过：${passed} 项`);
    process.exit(0);
  }
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项：`);
  for (const failure of failures) {
    console.log(`\n- ${failure.name}`);
    console.log(String(failure.error && failure.error.stack ? failure.error.stack : failure.error));
  }
  process.exit(1);
}

main().catch((error) => {
  console.error("测试脚本自身异常：", error);
  process.exit(2);
});
