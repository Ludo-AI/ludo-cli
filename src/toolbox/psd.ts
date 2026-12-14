import type { Image } from "../tty/png.js";

// Adobe Photoshop PSD (version 1, 8-bit RGBA, PackBits RLE) writer.
// Pure TypeScript with zero runtime dependencies.
//
// Callers supply layers front to back (layers[0] is the frontmost / top layer,
// matching Ludo's decomposeLayers z_index 0 = front). PSD stores layer records
// bottom to top, so this writer reverses them while keeping the merged preview
// composited in the exact same order.

export const PSD_MAX_SIDE = 30_000;

export type PsdErrorCode = "NO_LAYERS" | "INVALID" | "TOO_LARGE" | "SIZE_MISMATCH";

export class PsdError extends Error {
  code: PsdErrorCode;
  constructor(code: PsdErrorCode, message: string) {
    super(message);
    this.name = "PsdError";
    this.code = code;
  }
}

export interface PsdLayer {
  name: string;
  image: Image;
  hidden?: boolean;
  /** 0-255, default 255 (opaque). */
  opacity?: number;
}

// Standard TIFF / PSD PackBits run-length encoder for one scanline.
// Runs of 3+ identical bytes emit (257 - len, byte); literal runs of 1..128
// bytes emit (len - 1, ...bytes). Worst-case output is len + ceil(len / 128).
export function packBits(row: Uint8Array): Buffer {
  const n = row.length;
  const out = Buffer.allocUnsafe(n + Math.ceil(n / 128) + 2);
  let pos = 0;
  let i = 0;

  while (i < n) {
    // Check for a run of identical bytes starting at i.
    let run = 1;
    while (i + run < n && run < 128 && row[i + run] === row[i]) run++;

    if (run >= 3) {
      out[pos++] = (257 - run) & 0xff;
      out[pos++] = row[i];
      i += run;
      continue;
    }

    // Collect literals until we hit a 3+ run or 128 bytes.
    const litStart = i;
    while (i < n && i - litStart < 128) {
      if (i + 2 < n && row[i] === row[i + 1] && row[i] === row[i + 2]) break;
      i++;
    }
    const litLen = i - litStart;
    out[pos++] = litLen - 1;
    for (let k = 0; k < litLen; k++) out[pos++] = row[litStart + k];
  }

  return out.subarray(0, pos);
}

// Porter-Duff source-over compositing (straight alpha), back to front.
// `layers` is front-to-back, so we walk from last index down to 0.
export function compositeLayers(layers: PsdLayer[], width: number, height: number): Uint8Array {
  const total = width * height;
  const out = new Uint8Array(total * 4);
  const accR = new Float32Array(total);
  const accG = new Float32Array(total);
  const accB = new Float32Array(total);
  const accA = new Float32Array(total);

  for (let li = layers.length - 1; li >= 0; li--) {
    const layer = layers[li];
    if (layer.hidden) continue;
    const op = Math.max(0, Math.min(255, layer.opacity ?? 255)) / 255;
    if (op <= 0) continue;
    const src = layer.image.rgba;
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const sa = (src[p + 3] / 255) * op;
      if (sa <= 0) continue;
      const da = accA[i];
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      const inv = 1 - sa;
      accR[i] = (src[p] * sa + accR[i] * da * inv) / outA;
      accG[i] = (src[p + 1] * sa + accG[i] * da * inv) / outA;
      accB[i] = (src[p + 2] * sa + accB[i] * da * inv) / outA;
      accA[i] = outA;
    }
  }

  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const a = accA[i];
    if (a <= 0) continue;
    out[p] = Math.round(accR[i]);
    out[p + 1] = Math.round(accG[i]);
    out[p + 2] = Math.round(accB[i]);
    out[p + 3] = Math.round(a * 255);
  }
  return out;
}

interface EncodedChannel {
  id: number; // -1 = alpha, 0 = R, 1 = G, 2 = B
  data: Buffer; // 2-byte compression (1) + height*2 row lengths + packed scanlines
}

function encodePlaneRle(rgba: Uint8Array, width: number, height: number, offset: number): { lengths: Uint16Array; rows: Buffer[] } {
  const row = new Uint8Array(width);
  const lengths = new Uint16Array(height);
  const rows: Buffer[] = new Array(height);
  for (let y = 0; y < height; y++) {
    const base = y * width * 4 + offset;
    for (let x = 0; x < width; x++) row[x] = rgba[base + x * 4];
    const packed = packBits(row);
    lengths[y] = packed.length;
    rows[y] = packed;
  }
  return { lengths, rows };
}

function encodeLayerChannel(rgba: Uint8Array, width: number, height: number, id: number): EncodedChannel {
  const offset = id === -1 ? 3 : id;
  const { lengths, rows } = encodePlaneRle(rgba, width, height, offset);
  const header = Buffer.alloc(2 + height * 2);
  header.writeUInt16BE(1, 0); // compression: PackBits RLE
  for (let y = 0; y < height; y++) header.writeUInt16BE(lengths[y], 2 + y * 2);
  return { id, data: Buffer.concat([header, ...rows]) };
}

function pascalName4(name: string): Buffer {
  // Legacy Pascal layer name: ASCII (non-ASCII replaced with '?'), max 255 bytes,
  // padded with zero bytes so (1 + len + pad) is a multiple of 4.
  const clean = (name || "Layer").replace(/[^\x20-\x7e]/g, "?").slice(0, 255);
  const ascii = Buffer.from(clean, "ascii");
  const total = Math.ceil((1 + ascii.length) / 4) * 4;
  const buf = Buffer.alloc(total);
  buf[0] = ascii.length;
  ascii.copy(buf, 1);
  return buf;
}

function unicodeNameBlock(name: string): Buffer {
  // Additional Layer Information: "8BIM" + "luni" + uint32 len + uint32 utf16Count + UTF-16BE chars (padded to 4 bytes).
  const text = name || "Layer";
  const units = text.length;
  const rawBodyLen = 4 + units * 2;
  const paddedBodyLen = Math.ceil(rawBodyLen / 4) * 4;
  const buf = Buffer.alloc(12 + paddedBodyLen);
  buf.write("8BIM", 0, "ascii");
  buf.write("luni", 4, "ascii");
  buf.writeUInt32BE(paddedBodyLen, 8);
  buf.writeUInt32BE(units, 12);
  for (let i = 0; i < units; i++) buf.writeUInt16BE(text.charCodeAt(i), 16 + i * 2);
  return buf;
}

function padEven(buf: Buffer): Buffer {
  return buf.length % 2 === 0 ? buf : Buffer.concat([buf, Buffer.alloc(1)]);
}

/** Encodes front-to-back RGBA layers as an 8-bit RGB+Alpha Adobe PSD file (PackBits RLE). */
export function encodePsd(layers: PsdLayer[]): Buffer {
  if (!layers.length) throw new PsdError("NO_LAYERS", "a PSD needs at least one layer");

  const { width, height } = layers[0].image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new PsdError("INVALID", `invalid layer dimensions ${width}x${height}`);
  }
  if (width > PSD_MAX_SIDE || height > PSD_MAX_SIDE) {
    throw new PsdError("TOO_LARGE", `a PSD is at most ${PSD_MAX_SIDE} pixels a side (got ${width}x${height})`);
  }
  const expectedBytes = width * height * 4;
  for (const [i, layer] of layers.entries()) {
    const img = layer.image;
    if (img.width !== width || img.height !== height) {
      throw new PsdError(
        "SIZE_MISMATCH",
        `layer "${layer.name || i + 1}" is ${img.width}x${img.height}, expected ${width}x${height} to match "${layers[0].name || 1}"`
      );
    }
    if (img.rgba.length !== expectedBytes) {
      throw new PsdError("INVALID", `layer "${layer.name || i + 1}" needs 4 bytes a pixel`);
    }
  }

  // 1. File Header (26 bytes)
  const header = Buffer.alloc(26);
  header.write("8BPS", 0, "ascii");
  header.writeUInt16BE(1, 4); // PSD version 1
  header.writeUInt16BE(4, 12); // 4 channels: R, G, B, A
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22); // 8 bits per channel
  header.writeUInt16BE(3, 24); // RGB color mode

  // 2. Color Mode Data (empty) + 3. Image Resources (empty)
  const emptySections = Buffer.alloc(8); // 4 + 4 zero bytes

  // 4. Layer and Mask Information Section (layers stored bottom-to-top)
  const bottomUp = [...layers].reverse();
  const layerRecords: Buffer[] = [];
  const layerChannelBlobs: Buffer[] = [];

  for (const layer of bottomUp) {
    const channels = [-1, 0, 1, 2].map(id => encodeLayerChannel(layer.image.rgba, width, height, id));

    const fixed = Buffer.alloc(16 + 2 + 4 * 6 + 12);
    fixed.writeInt32BE(0, 0); // top
    fixed.writeInt32BE(0, 4); // left
    fixed.writeInt32BE(height, 8); // bottom
    fixed.writeInt32BE(width, 12); // right
    fixed.writeUInt16BE(4, 16); // channel count
    let off = 18;
    for (const ch of channels) {
      fixed.writeInt16BE(ch.id, off);
      fixed.writeUInt32BE(ch.data.length, off + 2);
      off += 6;
    }
    fixed.write("8BIM", off, "ascii");
    fixed.write("norm", off + 4, "ascii");
    fixed[off + 8] = Math.max(0, Math.min(255, Math.round(layer.opacity ?? 255)));
    fixed[off + 9] = 0; // base clipping
    fixed[off + 10] = layer.hidden ? 0x02 : 0x00; // flags: bit 1 = visible (1 = hidden)
    fixed[off + 11] = 0; // filler

    const maskAndBlend = Buffer.alloc(8); // mask len 0 + blending ranges len 0
    const extra = Buffer.concat([maskAndBlend, pascalName4(layer.name), unicodeNameBlock(layer.name)]);
    const extraLen = Buffer.alloc(4);
    extraLen.writeUInt32BE(extra.length, 0);

    layerRecords.push(fixed, extraLen, extra);
    for (const ch of channels) layerChannelBlobs.push(ch.data);
  }

  const layerCountBuf = Buffer.alloc(2);
  // Negative count tells Photoshop the merged composite's 4th channel is transparency.
  layerCountBuf.writeInt16BE(-bottomUp.length, 0);
  const layerInfoBody = padEven(Buffer.concat([layerCountBuf, ...layerRecords, ...layerChannelBlobs]));
  const layerInfoLen = Buffer.alloc(4);
  layerInfoLen.writeUInt32BE(layerInfoBody.length, 0);

  const globalMaskEmpty = Buffer.alloc(4); // 0 bytes
  const layerAndMaskBody = padEven(Buffer.concat([layerInfoLen, layerInfoBody, globalMaskEmpty]));
  const layerAndMaskLen = Buffer.alloc(4);
  layerAndMaskLen.writeUInt32BE(layerAndMaskBody.length, 0);

  // 5. Merged Composite Image Data (planar order: R, G, B, A; PackBits RLE)
  const merged = compositeLayers(layers, width, height);
  const planes = [0, 1, 2, 3].map(ch => encodePlaneRle(merged, width, height, ch));
  const mergedHeader = Buffer.alloc(2 + 4 * height * 2);
  mergedHeader.writeUInt16BE(1, 0); // compression: PackBits RLE
  let rOff = 2;
  for (const plane of planes) {
    for (let y = 0; y < height; y++) {
      mergedHeader.writeUInt16BE(plane.lengths[y], rOff);
      rOff += 2;
    }
  }
  const mergedRows = planes.flatMap(p => p.rows);

  return Buffer.concat([header, emptySections, layerAndMaskLen, layerAndMaskBody, mergedHeader, ...mergedRows]);
}
