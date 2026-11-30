/**
 * 不依赖 canvas 的 PNG 编码器。
 *
 * 为什么要自己编码：canvas 有 16384px 的边长硬上限，长代码单张图放不下。
 * 分段画到小 canvas 上、逐行取像素、用浏览器内置的 CompressionStream 压缩，
 * 再按 PNG 规范拼成文件——这样就能输出任意长度的单张图片，复制/保存都不用分段。
 *
 * 依赖的只有标准 Web API：CompressionStream('deflate') 输出的就是 PNG 需要的 zlib 流。
 */

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface PngEncodeOptions {
  /** 每次回调填充的行数，越大越快但峰值内存越高。 */
  blockRows?: number;
}

/**
 * 编码 PNG（8bit RGBA）。
 * @param fillRows 填充 [y0, y0+rows) 这些行：每行先写 1 字节 filter(0)，再写 width*4 字节 RGBA。
 */
export async function encodePng(
  width: number,
  height: number,
  fillRows: (y0: number, rows: number, out: Uint8Array) => void,
  options: PngEncodeOptions = {}
): Promise<Blob> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`PNG 尺寸无效：${width}×${height}`);
  }
  if (typeof CompressionStream === "undefined") {
    throw new Error("当前浏览器不支持 CompressionStream，无法生成超长图片。");
  }
  const blockRows = Math.max(1, Math.min(512, Math.floor(options.blockRows ?? 64)));
  const rowBytes = width * 4;
  const stride = 1 + rowBytes;
  const buffer = new Uint8Array(blockRows * stride);

  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const compressedParts: Uint8Array[] = [];
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) compressedParts.push(value as Uint8Array);
    }
  })();

  for (let y = 0; y < height; y += blockRows) {
    const rows = Math.min(blockRows, height - y);
    fillRows(y, rows, buffer);
    await writer.write(buffer.slice(0, rows * stride));
  }
  await writer.close();
  await pump;

  const compressed = concatBytes(compressedParts);
  const ihdr = new Uint8Array(13);
  const header = new DataView(ihdr.buffer);
  header.setUint32(0, width);
  header.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const png = concatBytes([
    SIGNATURE,
    buildChunk("IHDR", ihdr),
    buildChunk("IDAT", compressed),
    buildChunk("IEND", new Uint8Array(0)),
  ]);
  // concatBytes 返回的 buffer 长度正好等于图片字节数，转成 ArrayBuffer 交给 Blob。
  const pngBuffer = png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) as ArrayBuffer;
  return new Blob([pngBuffer], { type: "image/png" });
}
