// Pure-Node zero-dependency PNG codec, multi-frame motion strip stitcher,
// pixel-level visual differ, bounding-box clusterer, and Before|Heatmap|After composer.
// Uses only Node built-in `node:zlib` (no external npm image dependencies).
import { deflateSync, inflateSync } from "node:zlib";

export interface RawRgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DomSourceBox {
  rect: Rect;
  source?: string;
  component?: string;
  framework?: "react" | "vue" | "svelte";
}

export interface VisualDiffCluster {
  rect: Rect;
  pixelCount: number;
  diffPercent: number;
  componentSource: string | null;
  component?: string;
  framework?: "react" | "vue" | "svelte";
  viewport?: string;
}

export interface VisualDiffPngResult {
  width: number;
  height: number;
  diffRatio: number;
  changedPixelCount: number;
  totalPixels: number;
  changedClusters: VisualDiffCluster[];
  cropRect: Rect;
  compositePng: Buffer;
  compositeWidth: number;
  compositeHeight: number;
}

export interface StripFrameInput {
  png: Buffer;
  label: string;
  badge?: string;
}

export interface StripStitchResult {
  png: Buffer;
  width: number;
  height: number;
  columns: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_PIXELS = 33_554_432; // 32MP safety cap against decompression bombs
const MAX_COMPRESSED_IDAT_BYTES = 32 * 1024 * 1024;
// Standard IEEE 802.3 CRC32 table for PNG chunks
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      c = CRC32_TABLE[(c ^ part[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length >>> 0, 0);
  typeBuf.copy(out, 4);
  if (data.length > 0) Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32([typeBuf, data]), 8 + data.length);
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function isPngBuffer(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

export function decodePng(input: Buffer | Uint8Array): RawRgbaImage {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!isPngBuffer(buf)) {
    throw new Error("Invalid PNG: bad magic header");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let ihdrSeen = false;
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  const idatParts: Buffer[] = [];
  let totalIdatBytes = 0;
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Invalid PNG: truncated chunk '${type}'`);
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === "IHDR") {
      if (length < 13) throw new Error("Invalid PNG: short IHDR");
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const compression = chunkData[10]!;
      const filterMethod = chunkData[11]!;
      interlace = chunkData[12]!;
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`Unsupported PNG compression/filter (${compression}/${filterMethod})`);
      }
      if (width <= 0 || height <= 0 || width * height > MAX_PNG_PIXELS) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
      }
      if (interlace !== 0) {
        throw new Error("Unsupported interlaced PNG (only non-interlaced PNGs are supported)");
      }
      ihdrSeen = true;
    } else if (type === "PLTE") {
      palette = chunkData;
    } else if (type === "tRNS") {
      trns = chunkData;
    } else if (type === "IDAT") {
      totalIdatBytes += chunkData.length;
      if (totalIdatBytes > MAX_COMPRESSED_IDAT_BYTES) {
        throw new Error(`Invalid PNG: compressed IDAT size exceeds limit (${totalIdatBytes} > ${MAX_COMPRESSED_IDAT_BYTES})`);
      }
      idatParts.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!ihdrSeen) throw new Error("Invalid PNG: missing IHDR");
  if (idatParts.length === 0) throw new Error("Invalid PNG: missing IDAT");

  let channels = 0;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 3) channels = 1;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else throw new Error(`Unsupported PNG colorType: ${colorType}`);

  if (![1, 2, 4, 8, 16].includes(bitDepth)) {
    throw new Error(`Unsupported PNG bitDepth: ${bitDepth}`);
  }
  if (colorType === 3 && !palette) {
    throw new Error("Invalid PNG: indexed colorType=3 missing PLTE chunk");
  }

  const bitsPerPixel = channels * bitDepth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const expectedRawLen = (stride + 1) * height;
  const maxCompressedIdatBytes = Math.min(MAX_COMPRESSED_IDAT_BYTES, expectedRawLen * 2 + 65536);
  if (totalIdatBytes > maxCompressedIdatBytes) {
    throw new Error(`Invalid PNG: compressed IDAT size exceeds limit (${totalIdatBytes} > ${maxCompressedIdatBytes})`);
  }
  const maxOutputLength = expectedRawLen + 1024;
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatParts), { maxOutputLength });
  } catch (err: any) {
    if (err?.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|Cannot create a Buffer larger than/i.test(String(err?.message ?? ""))) {
      throw new Error(`Invalid PNG: inflated IDAT exceeds safe output limit (${maxOutputLength} bytes)`);
    }
    throw err;
  }
  if (inflated.length < expectedRawLen) {
    throw new Error(`Invalid PNG: inflated IDAT shorter than expected (${inflated.length} < ${expectedRawLen})`);
  }

  // Unfilter scanlines
  const recon = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const dstRow = y * stride;
    const filter = inflated[srcRow]!;
    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[srcRow + 1 + x]!;
      const left = x >= bpp ? recon[dstRow + x - bpp]! : 0;
      const up = y > 0 ? recon[dstRow - stride + x]! : 0;
      const upLeft = (y > 0 && x >= bpp) ? recon[dstRow - stride + x - bpp]! : 0;
      let val = rawByte;
      if (filter === 0) val = rawByte;
      else if (filter === 1) val = (rawByte + left) & 0xff;
      else if (filter === 2) val = (rawByte + up) & 0xff;
      else if (filter === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Invalid PNG filter byte ${filter} at scanline ${y}`);
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  const trnsGray = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsR = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(0) : -1;
  const trnsG = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(2) : -1;
  const trnsB = colorType === 2 && trns && trns.length >= 6 ? trns.readUInt16BE(4) : -1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    for (let x = 0; x < width; x++) {
      const outIdx = (y * width + x) * 4;
      if (colorType === 6 && bitDepth === 8) {
        const i = rowOff + x * 4;
        rgba[outIdx] = recon[i]!;
        rgba[outIdx + 1] = recon[i + 1]!;
        rgba[outIdx + 2] = recon[i + 2]!;
        rgba[outIdx + 3] = recon[i + 3]!;
      } else if (colorType === 2 && bitDepth === 8) {
        const i = rowOff + x * 3;
        const r = recon[i]!;
        const g = recon[i + 1]!;
        const b = recon[i + 2]!;
        rgba[outIdx] = r;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = b;
        rgba[outIdx + 3] = (r === trnsR && g === trnsG && b === trnsB) ? 0 : 255;
      } else if (colorType === 3) {
        let idx = 0;
        if (bitDepth === 8) {
          idx = recon[rowOff + x]!;
        } else {
          const perByte = 8 / bitDepth;
          const byteVal = recon[rowOff + Math.floor(x / perByte)]!;
          const shift = (perByte - 1 - (x % perByte)) * bitDepth;
          idx = (byteVal >> shift) & ((1 << bitDepth) - 1);
        }
        const pOff = idx * 3;
        rgba[outIdx] = palette![pOff] ?? 0;
        rgba[outIdx + 1] = palette![pOff + 1] ?? 0;
        rgba[outIdx + 2] = palette![pOff + 2] ?? 0;
        rgba[outIdx + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      } else if (colorType === 0) {
        let sample = 0;
        let scaled = 0;
        if (bitDepth === 8) {
          sample = recon[rowOff + x]!;
          scaled = sample;
        } else if (bitDepth === 16) {
          const i = rowOff + x * 2;
          sample = (recon[i]! << 8) | recon[i + 1]!;
          scaled = recon[i]!;
        } else {
          const perByte = 8 / bitDepth;
          const byteVal = recon[rowOff + Math.floor(x / perByte)]!;
          const shift = (perByte - 1 - (x % perByte)) * bitDepth;
          const maxV = (1 << bitDepth) - 1;
          sample = (byteVal >> shift) & maxV;
          scaled = Math.round((sample * 255) / maxV);
        }
        rgba[outIdx] = scaled;
        rgba[outIdx + 1] = scaled;
        rgba[outIdx + 2] = scaled;
        rgba[outIdx + 3] = sample === trnsGray ? 0 : 255;
      } else if (colorType === 4) {
        if (bitDepth === 8) {
          const i = rowOff + x * 2;
          const g = recon[i]!;
          rgba[outIdx] = g;
          rgba[outIdx + 1] = g;
          rgba[outIdx + 2] = g;
          rgba[outIdx + 3] = recon[i + 1]!;
        } else {
          const i = rowOff + x * 4;
          const g = recon[i]!;
          rgba[outIdx] = g;
          rgba[outIdx + 1] = g;
          rgba[outIdx + 2] = g;
          rgba[outIdx + 3] = recon[i + 2]!;
        }
      } else if (bitDepth === 16) {
        const i = rowOff + x * channels * 2;
        rgba[outIdx] = recon[i]!;
        rgba[outIdx + 1] = recon[i + 2]!;
        rgba[outIdx + 2] = recon[i + 4]!;
        rgba[outIdx + 3] = channels === 4 ? recon[i + 6]! : 255;
      }
    }
  }

  return { width, height, data: rgba };
}

export function encodePng(img: RawRgbaImage): Buffer {
  const { width, height, data } = img;
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    throw new Error(`Invalid RawRgbaImage for PNG encoding: ${width}x${height} (${data.length} bytes)`);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width >>> 0, 0);
  ihdr.writeUInt32BE(height >>> 0, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    raw[dstRow] = 1; // Sub filter compresses UI flat fills & borders efficiently
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? data[srcRow + x - 4]! : 0;
      raw[dstRow + 1 + x] = (data[srcRow + x]! - left) & 0xff;
    }
  }

  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function createRgbaImage(width: number, height: number, fill: [number, number, number, number] = [18, 21, 28, 255]): RawRgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill[0];
    data[i + 1] = fill[1];
    data[i + 2] = fill[2];
    data[i + 3] = fill[3];
  }
  return { width, height, data };
}

export function createSolidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  return encodePng(createRgbaImage(width, height, rgba));
}

export function drawRect(
  img: RawRgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  rgba: [number, number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width, Math.ceil(x + w));
  const y1 = Math.min(img.height, Math.ceil(y + h));
  const a = rgba[3] / 255;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const idx = (py * img.width + px) * 4;
      if (a >= 1) {
        img.data[idx] = rgba[0];
        img.data[idx + 1] = rgba[1];
        img.data[idx + 2] = rgba[2];
        img.data[idx + 3] = 255;
      } else if (a > 0) {
        img.data[idx] = Math.round(rgba[0] * a + img.data[idx]! * (1 - a));
        img.data[idx + 1] = Math.round(rgba[1] * a + img.data[idx + 1]! * (1 - a));
        img.data[idx + 2] = Math.round(rgba[2] * a + img.data[idx + 2]! * (1 - a));
        img.data[idx + 3] = 255;
      }
    }
  }
}

function drawRectOutline(
  img: RawRgbaImage,
  x: number,
  y: number,
  w: number,
  h: number,
  rgba: [number, number, number, number],
  thickness = 1,
): void {
  const t = Math.max(1, Math.floor(thickness));
  drawRect(img, x, y, w, t, rgba);
  drawRect(img, x, y + h - t, w, t, rgba);
  drawRect(img, x, y, t, h, rgba);
  drawRect(img, x + w - t, y, t, h, rgba);
}

// Compact 5x7 pixel font for crisp contact-sheet timestamps & panel headers (0 external deps)
const FONT_5X7: Record<string, string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  "D": ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "%": ["11001", "11010", "00010", "00100", "01000", "01011", "10011"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
  "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
  "@": ["01110", "10001", "10111", "10101", "10110", "10000", "01110"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
};

function drawText5x7(
  img: RawRgbaImage,
  x: number,
  y: number,
  text: string,
  rgba: [number, number, number, number] = [240, 244, 252, 255],
  scale = 1,
): void {
  const s = Math.max(1, Math.floor(scale));
  const upper = String(text ?? "").toUpperCase();
  let curX = Math.floor(x);
  const startY = Math.floor(y);
  for (let i = 0; i < upper.length; i++) {
    const glyph = FONT_5X7[upper[i]!] ?? FONT_5X7[" "]!;
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] === "1") {
          drawRect(img, curX + gx * s, startY + gy * s, s, s, rgba);
        }
      }
    }
    curX += 6 * s;
    if (curX >= img.width) break;
  }
}

function blitRgba(dst: RawRgbaImage, src: RawRgbaImage, dstX: number, dstY: number): void {
  const ox = Math.floor(dstX);
  const oy = Math.floor(dstY);
  for (let sy = 0; sy < src.height; sy++) {
    const ty = oy + sy;
    if (ty < 0 || ty >= dst.height) continue;
    for (let sx = 0; sx < src.width; sx++) {
      const tx = ox + sx;
      if (tx < 0 || tx >= dst.width) continue;
      const si = (sy * src.width + sx) * 4;
      const di = (ty * dst.width + tx) * 4;
      const a = src.data[si + 3]! / 255;
      if (a >= 1) {
        dst.data[di] = src.data[si]!;
        dst.data[di + 1] = src.data[si + 1]!;
        dst.data[di + 2] = src.data[si + 2]!;
        dst.data[di + 3] = 255;
      } else if (a > 0) {
        dst.data[di] = Math.round(src.data[si]! * a + dst.data[di]! * (1 - a));
        dst.data[di + 1] = Math.round(src.data[si + 1]! * a + dst.data[di + 1]! * (1 - a));
        dst.data[di + 2] = Math.round(src.data[si + 2]! * a + dst.data[di + 2]! * (1 - a));
        dst.data[di + 3] = 255;
      }
    }
  }
}

export function cropRgba(src: RawRgbaImage, rect: Rect): RawRgbaImage {
  const x0 = Math.max(0, Math.min(src.width, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(src.height, Math.floor(rect.y)));
  const w = Math.max(1, Math.min(src.width - x0, Math.ceil(rect.width)));
  const h = Math.max(1, Math.min(src.height - y0, Math.ceil(rect.height)));
  const out = createRgbaImage(w, h, [0, 0, 0, 255]);
  for (let y = 0; y < h; y++) {
    const srcOff = ((y0 + y) * src.width + x0) * 4;
    const dstOff = y * w * 4;
    out.data.set(src.data.subarray(srcOff, srcOff + w * 4), dstOff);
  }
  return out;
}

function resizeRgba(src: RawRgbaImage, targetW: number, targetH: number): RawRgbaImage {
  const w = Math.max(1, Math.floor(targetW));
  const h = Math.max(1, Math.floor(targetH));
  if (w === src.width && h === src.height) return src;
  const out = new Uint8Array(w * h * 4);
  const scaleX = src.width / w;
  const scaleY = src.height / h;
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * scaleX)));
      let r = 0, g = 0, b = 0, a = 0, cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * src.width + sx) * 4;
          r += src.data[i]!;
          g += src.data[i + 1]!;
          b += src.data[i + 2]!;
          a += src.data[i + 3]!;
          cnt++;
        }
      }
      const oi = (y * w + x) * 4;
      out[oi] = Math.round(r / cnt);
      out[oi + 1] = Math.round(g / cnt);
      out[oi + 2] = Math.round(b / cnt);
      out[oi + 3] = Math.round(a / cnt);
    }
  }
  return { width: w, height: h, data: out };
}

export function stitchPngStrip(
  frames: StripFrameInput[],
  opts: {
    maxColumns?: number;
    maxTileWidth?: number;
    gap?: number;
    headerHeight?: number;
    labelScale?: number;
    canvasBg?: [number, number, number, number];
    headerBg?: [number, number, number, number];
    headerFg?: [number, number, number, number];
    borderColor?: [number, number, number, number];
  } = {},
): StripStitchResult {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("stitchPngStrip requires at least 1 PNG frame");
  }
  const decoded = frames.map((f) => ({
    img: decodePng(f.png),
    label: String(f.label ?? ""),
    badge: f.badge ? String(f.badge) : undefined,
  }));

  const labelScale = Math.max(1, Math.min(4, Math.floor(opts.labelScale ?? 1)));
  const maxTileWidth = Math.max(16, Math.floor(opts.maxTileWidth ?? 480));
  const gap = Math.max(2, Math.floor(opts.gap ?? 8));
  const minHeaderH = 7 * labelScale + 8;
  const headerHeight = Math.max(minHeaderH, Math.floor(opts.headerHeight ?? Math.max(18, 7 * labelScale + 12)));
  const canvasBg = opts.canvasBg ?? [16, 19, 26, 255];
  const headerBg = opts.headerBg ?? [28, 35, 48, 255];
  const headerFg = opts.headerFg ?? [232, 240, 255, 255];
  const borderColor = opts.borderColor ?? [64, 78, 102, 255];

  const rawMaxW = Math.max(...decoded.map((d) => d.img.width));
  const rawMaxH = Math.max(...decoded.map((d) => d.img.height));
  const scale = rawMaxW > maxTileWidth ? maxTileWidth / rawMaxW : 1;
  const tileWidth = Math.max(1, Math.round(rawMaxW * scale));
  const tileHeight = Math.max(1, Math.round(rawMaxH * scale));

  const defaultCols = decoded.length <= 4 ? decoded.length : Math.ceil(decoded.length / 2);
  const columns = Math.max(1, Math.min(decoded.length, Math.floor(opts.maxColumns ?? defaultCols)));
  const rows = Math.ceil(decoded.length / columns);

  const cellH = headerHeight + tileHeight;
  const totalW = gap + columns * (tileWidth + gap);
  const totalH = gap + rows * (cellH + gap);

  const canvas = createRgbaImage(totalW, totalH, canvasBg);

  for (let i = 0; i < decoded.length; i++) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const x = gap + col * (tileWidth + gap);
    const y = gap + row * (cellH + gap);

    // Header bar
    drawRect(canvas, x, y, tileWidth, headerHeight, headerBg);
    const textY = y + Math.max(2, Math.floor((headerHeight - 7 * labelScale) / 2));
    drawText5x7(canvas, x + 6 * labelScale, textY, decoded[i]!.label, headerFg, labelScale);
    if (decoded[i]!.badge) {
      const badgeText = decoded[i]!.badge!;
      const badgeW = badgeText.length * 6 * labelScale;
      if (tileWidth > badgeW + 40) {
        drawText5x7(canvas, x + tileWidth - badgeW - 6 * labelScale, textY, badgeText, [255, 196, 86, 255], labelScale);
      }
    }

    // Tile image
    const tileImg = (decoded[i]!.img.width === tileWidth && decoded[i]!.img.height === tileHeight)
      ? decoded[i]!.img
      : resizeRgba(decoded[i]!.img, tileWidth, tileHeight);
    blitRgba(canvas, tileImg, x, y + headerHeight);
    drawRectOutline(canvas, x, y, tileWidth, cellH, borderColor, 1);
  }
  return {
    png: encodePng(canvas),
    width: totalW,
    height: totalH,
    columns,
    rows,
    tileWidth,
    tileHeight,
  };
}

function padImageToSize(img: RawRgbaImage, width: number, height: number): RawRgbaImage {
  if (img.width === width && img.height === height) return img;
  const out = createRgbaImage(width, height, [0, 0, 0, 0]);
  blitRgba(out, img, 0, 0);
  return out;
}

function matchClusterDomSource(
  clusterRect: Rect,
  domSources: DomSourceBox[] | undefined,
  scaleX: number,
  scaleY: number,
): { componentSource: string | null; component?: string; framework?: "react" | "vue" | "svelte" } {
  if (!domSources || domSources.length === 0) {
    return { componentSource: null };
  }
  const cx = (clusterRect.x + clusterRect.width / 2) / scaleX;
  const cy = (clusterRect.y + clusterRect.height / 2) / scaleY;
  const rx1 = clusterRect.x / scaleX;
  const ry1 = clusterRect.y / scaleY;
  const rx2 = (clusterRect.x + clusterRect.width) / scaleX;
  const ry2 = (clusterRect.y + clusterRect.height) / scaleY;

  let best: DomSourceBox | undefined;
  let bestScore = -1;

  for (const box of domSources) {
    if (!box.source || !box.rect) continue;
    const bx1 = box.rect.x;
    const by1 = box.rect.y;
    const bx2 = box.rect.x + box.rect.width;
    const by2 = box.rect.y + box.rect.height;
    const ix1 = Math.max(rx1, bx1);
    const iy1 = Math.max(ry1, by1);
    const ix2 = Math.min(rx2, bx2);
    const iy2 = Math.min(ry2, by2);
    const interW = Math.max(0, ix2 - ix1);
    const interH = Math.max(0, iy2 - iy1);
    const interArea = interW * interH;
    const containsCenter = cx >= bx1 && cx <= bx2 && cy >= by1 && cy <= by2;
    if (interArea <= 0 && !containsCenter) continue;
    const boxArea = Math.max(1, box.rect.width * box.rect.height);
    const clusterArea = Math.max(1, (rx2 - rx1) * (ry2 - ry1));
    // Prefer tight enclosing components with high intersection ratio
    const coverage = interArea / clusterArea;
    const specificity = interArea / boxArea;
    const score = (containsCenter ? 2 : 0) + coverage * 2 + specificity;
    if (score > bestScore) {
      bestScore = score;
      best = box;
    }
  }

  if (!best || !best.source) return { componentSource: null };
  return {
    componentSource: best.source,
    ...(best.component ? { component: best.component } : {}),
    ...(best.framework ? { framework: best.framework } : {}),
  };
}

export function computeVisualDiffPng(
  beforePng: Buffer,
  afterPng: Buffer,
  opts: {
    threshold?: number;
    clusterGap?: number;
    padding?: number;
    maxClusters?: number;
    maxPanelWidth?: number;
    domSources?: DomSourceBox[];
    cssViewport?: { width: number; height: number };
    labelPrefix?: string;
  } = {},
): VisualDiffPngResult {
  const rawBefore = decodePng(beforePng);
  const rawAfter = decodePng(afterPng);
  const width = Math.max(rawBefore.width, rawAfter.width);
  const height = Math.max(rawBefore.height, rawAfter.height);
  const before = padImageToSize(rawBefore, width, height);
  const after = padImageToSize(rawAfter, width, height);

  const threshold = Math.max(0, Math.floor(opts.threshold ?? 12));
  const clusterGap = Math.max(1, Math.min(32, Math.floor(opts.clusterGap ?? 8)));
  const padding = Math.max(0, Math.floor(opts.padding ?? 16));
  const maxClusters = Math.max(1, Math.min(50, Math.floor(opts.maxClusters ?? 20)));
  const maxPanelWidth = Math.max(32, Math.floor(opts.maxPanelWidth ?? 520));

  const totalPixels = width * height;
  const diffMask = new Uint8Array(totalPixels);
  const heatmap = createRgbaImage(width, height, [18, 21, 28, 255]);

  const cellSize = clusterGap;
  const gridW = Math.ceil(width / cellSize);
  const gridH = Math.ceil(height / cellSize);
  interface GridCell {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    count: number;
  }
  const cells = new Map<number, GridCell>();
  let changedPixelCount = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pIdx = y * width + x;
      const i = pIdx * 4;
      const dr = Math.abs(before.data[i]! - after.data[i]!);
      const dg = Math.abs(before.data[i + 1]! - after.data[i + 1]!);
      const db = Math.abs(before.data[i + 2]! - after.data[i + 2]!);
      const da = Math.abs(before.data[i + 3]! - after.data[i + 3]!);
      const delta = dr + dg + db + da;

      if (delta > threshold) {
        diffMask[pIdx] = 1;
        changedPixelCount++;
        const intensity = Math.min(1, 0.45 + delta / 510);
        heatmap.data[i] = Math.round(255 * intensity);
        heatmap.data[i + 1] = Math.round(45 * intensity);
        heatmap.data[i + 2] = Math.round(107 * intensity);
        heatmap.data[i + 3] = 255;

        const gx = Math.floor(x / cellSize);
        const gy = Math.floor(y / cellSize);
        const key = gy * gridW + gx;
        const cell = cells.get(key);
        if (!cell) {
          cells.set(key, { minX: x, minY: y, maxX: x, maxY: y, count: 1 });
        } else {
          if (x < cell.minX) cell.minX = x;
          if (y < cell.minY) cell.minY = y;
          if (x > cell.maxX) cell.maxX = x;
          if (y > cell.maxY) cell.maxY = y;
          cell.count++;
        }
      } else {
        // Dimmed grayscale context so changed pixels pop visually
        const lum = Math.round((after.data[i]! * 0.299 + after.data[i + 1]! * 0.587 + after.data[i + 2]! * 0.114) * 0.35);
        heatmap.data[i] = lum;
        heatmap.data[i + 1] = lum;
        heatmap.data[i + 2] = lum;
        heatmap.data[i + 3] = 255;
      }
    }
  }

  // BFS 8-connected components over occupied grid cells -> exact pixel-tight cluster rects
  const visited = new Set<number>();
  const rawClusters: Array<{ minX: number; minY: number; maxX: number; maxY: number; pixelCount: number }> = [];
  for (const [startKey] of cells) {
    if (visited.has(startKey)) continue;
    const queue = [startKey];
    visited.add(startKey);
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let pixelCount = 0;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      const cell = cells.get(cur)!;
      if (cell.minX < minX) minX = cell.minX;
      if (cell.minY < minY) minY = cell.minY;
      if (cell.maxX > maxX) maxX = cell.maxX;
      if (cell.maxY > maxY) maxY = cell.maxY;
      pixelCount += cell.count;
      const cx = cur % gridW;
      const cy = Math.floor(cur / gridW);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= gridW || ny < 0 || ny >= gridH) continue;
          const nKey = ny * gridW + nx;
          if (!visited.has(nKey) && cells.has(nKey)) {
            visited.add(nKey);
            queue.push(nKey);
          }
        }
      }
    }
    rawClusters.push({ minX, minY, maxX, maxY, pixelCount });
  }

  rawClusters.sort((a, b) => b.pixelCount - a.pixelCount);

  const scaleX = opts.cssViewport && opts.cssViewport.width > 0 ? width / opts.cssViewport.width : 1;
  const scaleY = opts.cssViewport && opts.cssViewport.height > 0 ? height / opts.cssViewport.height : scaleX;

  const changedClusters: VisualDiffCluster[] = rawClusters.slice(0, maxClusters).map((c) => {
    const rect: Rect = {
      x: c.minX,
      y: c.minY,
      width: c.maxX - c.minX + 1,
      height: c.maxY - c.minY + 1,
    };
    const matched = matchClusterDomSource(rect, opts.domSources, scaleX, scaleY);
    return {
      rect,
      pixelCount: c.pixelCount,
      diffPercent: totalPixels > 0 ? Math.round((c.pixelCount / totalPixels) * 10000) / 100 : 0,
      ...matched,
    };
  });

  // Draw bounding-box outlines around clusters on heatmap
  for (const cl of changedClusters) {
    drawRectOutline(heatmap, cl.rect.x, cl.rect.y, cl.rect.width, cl.rect.height, [0, 229, 255, 255], 1);
  }

  // Compute cropped union bounding box with padding
  let cropRect: Rect;
  if (rawClusters.length > 0) {
    let uMinX = width;
    let uMinY = height;
    let uMaxX = 0;
    let uMaxY = 0;
    for (const c of rawClusters) {
      if (c.minX < uMinX) uMinX = c.minX;
      if (c.minY < uMinY) uMinY = c.minY;
      if (c.maxX > uMaxX) uMaxX = c.maxX;
      if (c.maxY > uMaxY) uMaxY = c.maxY;
    }
    const x0 = Math.max(0, uMinX - padding);
    const y0 = Math.max(0, uMinY - padding);
    const x1 = Math.min(width, uMaxX + 1 + padding);
    const y1 = Math.min(height, uMaxY + 1 + padding);
    cropRect = { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
  } else {
    cropRect = { x: 0, y: 0, width, height };
  }

  const beforeCrop = cropRgba(before, cropRect);
  const heatCrop = cropRgba(heatmap, cropRect);
  const afterCrop = cropRgba(after, cropRect);

  const panelScale = cropRect.width > maxPanelWidth ? maxPanelWidth / cropRect.width : 1;
  const panelW = Math.max(1, Math.round(cropRect.width * panelScale));
  const panelH = Math.max(1, Math.round(cropRect.height * panelScale));
  const gap = 8;
  const headerH = 18;
  const totalW = gap + 3 * (panelW + gap);
  const totalH = gap * 2 + headerH + panelH;

  const composite = createRgbaImage(totalW, totalH, [16, 19, 26, 255]);
  const prefix = opts.labelPrefix ? `${opts.labelPrefix} ` : "";
  const panels: Array<{ label: string; img: RawRgbaImage; accent: [number, number, number, number] }> = [
    { label: `${prefix}Before`, img: beforeCrop, accent: [148, 163, 184, 255] },
    { label: `${prefix}Diff Heatmap`, img: heatCrop, accent: [255, 77, 130, 255] },
    { label: `${prefix}After`, img: afterCrop, accent: [74, 222, 128, 255] },
  ];

  for (let i = 0; i < panels.length; i++) {
    const px = gap + i * (panelW + gap);
    const py = gap;
    drawRect(composite, px, py, panelW, headerH, [28, 35, 48, 255]);
    drawText5x7(composite, px + 4, py + Math.max(2, Math.floor((headerH - 7) / 2)), panels[i]!.label, panels[i]!.accent, 1);
    const resized = resizeRgba(panels[i]!.img, panelW, panelH);
    blitRgba(composite, resized, px, py + headerH);
    drawRectOutline(composite, px, py, panelW, headerH + panelH, [64, 78, 102, 255], 1);
  }

  return {
    width,
    height,
    diffRatio: totalPixels > 0 ? changedPixelCount / totalPixels : 0,
    changedPixelCount,
    totalPixels,
    changedClusters,
    cropRect,
    compositePng: encodePng(composite),
    compositeWidth: totalW,
    compositeHeight: totalH,
  };
}

export function stackPngsVertically(pngs: Buffer[], gap = 8): Buffer {
  if (pngs.length === 0) throw new Error("stackPngsVertically requires at least 1 PNG");
  if (pngs.length === 1) return pngs[0]!;
  const imgs = pngs.map((p) => decodePng(p));
  const width = Math.max(...imgs.map((i) => i.width));
  const height = imgs.reduce((sum, i) => sum + i.height, 0) + gap * (imgs.length - 1);
  const out = createRgbaImage(width, height, [16, 19, 26, 255]);
  let y = 0;
  for (const img of imgs) {
    blitRgba(out, img, 0, y);
    y += img.height + gap;
  }
  return encodePng(out);
}
