import type { Image } from "./png.js";

// A JPEG decoder, from the standard (ITU-T T.81): baseline, extended and
// progressive Huffman files of 8 bits, one component (grey) or three (YCbCr,
// or RGB when an Adobe marker says so), any sampling factors, restart
// intervals. That is what Ludo's 3D textures, cameras and browsers write.
// CMYK, arithmetic coding, lossless and 12-bit files are refused as
// UNSUPPORTED: a converter on the machine may still read them.
//
// It exists because a Windows machine has no converter of its own, so a JPEG
// texture or photo could not be read there without ImageMagick or ffmpeg.

export class JpegError extends Error {
  code: "NOT_JPEG" | "UNSUPPORTED" | "BROKEN" | "TOO_LARGE";
  constructor(code: JpegError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export const isJpeg = (b: Uint8Array) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45,
  38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
]);

interface Huffman {
  // The longest codes are 16 bits: for each length, the last code and where
  // its values start (T.81 F.2.2.3).
  maxCode: Int32Array;
  offset: Int32Array;
  values: Uint8Array;
}

interface Component {
  id: number;
  h: number;
  v: number;
  tq: number;
  blocksWide: number; // its own blocks, for scans of it alone
  blocksHigh: number;
  stride: number; // blocks across, filled up to whole MCUs
  rows: number;
  coefs: Int16Array;
  dc?: Huffman;
  ac?: Huffman;
  pred: number;
}

function huffman(counts: Uint8Array, values: Uint8Array): Huffman {
  const maxCode = new Int32Array(17).fill(-1);
  const offset = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    offset[len] = k - code;
    if (counts[len - 1]) {
      k += counts[len - 1];
      code += counts[len - 1];
      maxCode[len] = code - 1;
    }
    code <<= 1;
  }
  return { maxCode, offset, values };
}

export function decodeJpeg(buf: Uint8Array, opts: { maxPixels?: number } = {}): Image {
  if (!isJpeg(buf)) throw new JpegError("NOT_JPEG", "not a JPEG");
  const quant: (Uint16Array | undefined)[] = [];
  const dcTables: (Huffman | undefined)[] = [];
  const acTables: (Huffman | undefined)[] = [];
  let components: Component[] = [];
  let [width, height, hMax, vMax, mcusWide, mcusHigh, restart] = [0, 0, 1, 1, 0, 0, 0];
  let progressive = false;
  let adobe: number | undefined;
  let scans = 0;
  let pos = 2;
  const u16 = (o: number) => {
    if (o + 2 > buf.length) throw new JpegError("BROKEN", "the file ends early");
    return (buf[o] << 8) | buf[o + 1];
  };

  for (;;) {
    while (pos < buf.length && buf[pos] !== 0xff) pos++;
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break; // no end marker: what was read is kept
    const marker = buf[pos++];
    if (marker === 0xd9) break;
    if (marker === 0 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const size = u16(pos);
    const end = pos + size;
    if (size < 2 || end > buf.length) throw new JpegError("BROKEN", "a segment runs past the end of the file");
    let o = pos + 2;
    if (marker === 0xdb) {
      while (o < end) {
        const [wide, id] = [buf[o] >> 4, buf[o] & 15];
        o++;
        if (id > 3 || o + (wide ? 128 : 64) > end) throw new JpegError("BROKEN", "a bad quantization table");
        const t = new Uint16Array(64);
        for (let i = 0; i < 64; i++, o += wide ? 2 : 1) t[ZIGZAG[i]] = wide ? u16(o) : buf[o];
        quant[id] = t;
      }
    } else if (marker === 0xc4) {
      while (o < end) {
        const [ac, id] = [buf[o] >> 4, buf[o] & 15];
        const counts = buf.subarray(o + 1, o + 17);
        const n = counts.reduce((a, b) => a + b, 0);
        o += 17;
        if (ac > 1 || id > 3 || n > 256 || o + n > end) throw new JpegError("BROKEN", "a bad Huffman table");
        (ac ? acTables : dcTables)[id] = huffman(counts, buf.subarray(o, o + n));
        o += n;
      }
    } else if (marker === 0xdd) {
      restart = u16(o);
    } else if (marker === 0xee && size >= 14 && String.fromCharCode(...buf.subarray(o, o + 5)) === "Adobe") {
      adobe = buf[o + 11];
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) {
      if (marker > 0xc2) throw new JpegError("UNSUPPORTED", "a lossless or arithmetic-coded JPEG");
      if (components.length) throw new JpegError("BROKEN", "two frame headers");
      if (size < 8) throw new JpegError("BROKEN", "a short frame header");
      progressive = marker === 0xc2;
      if (buf[o] !== 8) throw new JpegError("UNSUPPORTED", `a ${buf[o]}-bit JPEG`);
      height = u16(o + 1);
      width = u16(o + 3);
      const n = buf[o + 5];
      if (!width || !height) throw new JpegError("UNSUPPORTED", "a JPEG with no size in its header");
      if (n !== 1 && n !== 3) throw new JpegError("UNSUPPORTED", `a JPEG of ${n} components (CMYK)`);
      if (size < 8 + 3 * n) throw new JpegError("BROKEN", "a short frame header");
      if (width * height > (opts.maxPixels ?? Infinity)) throw new JpegError("TOO_LARGE", `${width}x${height} is too large`);
      const heads = Array.from({ length: n }, (_, i) => ({ id: buf[o + 6 + i * 3], h: buf[o + 7 + i * 3] >> 4, v: buf[o + 7 + i * 3] & 15, tq: buf[o + 8 + i * 3] }));
      if (heads.some(c => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4 || c.tq > 3)) throw new JpegError("BROKEN", "bad sampling factors");
      hMax = Math.max(...heads.map(c => c.h));
      vMax = Math.max(...heads.map(c => c.v));
      mcusWide = Math.ceil(width / (8 * hMax));
      mcusHigh = Math.ceil(height / (8 * vMax));
      components = heads.map(c => {
        const [stride, rows] = [mcusWide * c.h, mcusHigh * c.v];
        return { ...c, blocksWide: Math.ceil((width * c.h) / hMax / 8), blocksHigh: Math.ceil((height * c.v) / vMax / 8), stride, rows, coefs: new Int16Array(stride * rows * 64), pred: 0 };
      });
    } else if (marker === 0xda) {
      if (!components.length) throw new JpegError("BROKEN", "a scan before the frame header");
      const n = buf[o];
      if (n < 1 || n > components.length || size < 6 + 2 * n) throw new JpegError("BROKEN", "a bad scan header");
      if (++scans > 200) throw new JpegError("BROKEN", "too many scans");
      const list = Array.from({ length: n }, (_, i) => {
        const c = components.find(x => x.id === buf[o + 1 + i * 2]);
        if (!c) throw new JpegError("BROKEN", "a scan of a component there is none of");
        c.dc = dcTables[buf[o + 2 + i * 2] >> 4];
        c.ac = acTables[buf[o + 2 + i * 2] & 15];
        return c;
      });
      const [ss, se, approx] = [buf[o + 1 + 2 * n], buf[o + 2 + 2 * n], buf[o + 3 + 2 * n]];
      if (progressive && (ss > se || se > 63 || (ss === 0 && se > 0) || (ss > 0 && n > 1))) throw new JpegError("BROKEN", "a bad progressive scan");
      pos = scan(list, end, progressive ? { ss, se, ah: approx >> 4, al: approx & 15 } : undefined);
      continue;
    }
    pos = end;
  }
  if (!components.length || !scans) throw new JpegError("BROKEN", "no picture in it");
  return picture();

  function scan(list: Component[], start: number, prog?: { ss: number; se: number; ah: number; al: number }): number {
    let p = start;
    let bits = 0;
    let left = 0;
    let ended = false;
    let eobrun = 0;
    const bit = (): number => {
      if (!left) {
        if (ended || p >= buf.length) {
          ended = true;
          return 0;
        }
        bits = buf[p];
        if (bits === 0xff) {
          let q = p + 1;
          while (q < buf.length && buf[q] === 0xff) q++;
          if (buf[q] !== 0) {
            // A marker: the scan (or this interval) is over, and what is
            // missing reads as zeros, as other decoders do.
            ended = true;
            return 0;
          }
          p = q;
        }
        p++;
        left = 8;
      }
      return (bits >> --left) & 1;
    };
    const receive = (n: number): number => {
      let v = 0;
      while (n--) v = (v << 1) | bit();
      return v;
    };
    const extend = (n: number): number => {
      if (!n) return 0;
      const v = receive(n);
      return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
    };
    const symbol = (t: Huffman | undefined): number => {
      if (!t) throw new JpegError("BROKEN", "a missing Huffman table");
      let code = 0;
      for (let len = 1; len <= 16; len++) {
        code = (code << 1) | bit();
        if (t.maxCode[len] >= 0 && code <= t.maxCode[len]) return t.values[code + t.offset[len]] ?? 0;
      }
      if (ended) return 0;
      throw new JpegError("BROKEN", "a code no table has");
    };

    const baseline = (c: Component, b: number) => {
      c.pred += extend(symbol(c.dc) & 15);
      c.coefs[b] = c.pred;
      for (let k = 1; k < 64; k++) {
        const rs = symbol(c.ac);
        const s = rs & 15;
        if (!s) {
          if (rs !== 0xf0) return;
          k += 15;
          continue;
        }
        k += rs >> 4;
        if (k > 63) return;
        c.coefs[b + ZIGZAG[k]] = extend(s);
      }
    };
    const step = (c: Component, b: number) => {
      const { ss, se, ah, al } = prog!;
      if (ss === 0) {
        if (!ah) {
          c.pred += extend(symbol(c.dc) & 15);
          c.coefs[b] = c.pred * (1 << al);
        } else if (bit()) c.coefs[b] |= 1 << al;
        return;
      }
      if (!ah) {
        if (eobrun) {
          eobrun--;
          return;
        }
        for (let k = ss; k <= se; k++) {
          const rs = symbol(c.ac);
          const [r, s] = [rs >> 4, rs & 15];
          if (!s) {
            if (r < 15) {
              eobrun = (1 << r) - 1 + receive(r);
              return;
            }
            k += 15;
            continue;
          }
          k += r;
          if (k > 63) return;
          c.coefs[b + ZIGZAG[k]] = extend(s) * (1 << al);
        }
        return;
      }
      // Refinement (T.81 G.1.2.3): one more bit for each coefficient already
      // there, with new ones put into the zeros between.
      const plus = 1 << al;
      const refine = (z: number) => {
        if (bit() && !(c.coefs[z] & plus)) c.coefs[z] += c.coefs[z] > 0 ? plus : -plus;
      };
      let k = ss;
      if (!eobrun) {
        for (; k <= se; k++) {
          const rs = symbol(c.ac);
          let r = rs >> 4;
          let value = 0;
          if (rs & 15) value = bit() ? plus : -plus;
          else if (r < 15) {
            eobrun = (1 << r) + receive(r);
            break;
          }
          for (; k <= se; k++) {
            const z = b + ZIGZAG[k];
            if (c.coefs[z]) refine(z);
            else if (r-- === 0) {
              if (value) c.coefs[z] = value;
              break;
            }
          }
          if (ended) break;
        }
      }
      if (eobrun) {
        for (; k <= se; k++) if (c.coefs[b + ZIGZAG[k]]) refine(b + ZIGZAG[k]);
        eobrun--;
      }
    };
    const block = prog ? step : baseline;

    const alone = list.length === 1;
    const units = alone ? list[0].blocksWide * list[0].blocksHigh : mcusWide * mcusHigh;
    for (const c of list) c.pred = 0;
    for (let u = 0; u < units; u++) {
      if (restart && u && u % restart === 0) {
        left = 0;
        eobrun = 0;
        for (const c of list) c.pred = 0;
        // On to the restart marker, over any damaged bytes before it.
        while (p + 1 < buf.length && !(buf[p] === 0xff && buf[p + 1] !== 0 && buf[p + 1] !== 0xff)) p++;
        if (p + 1 < buf.length && buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7) {
          p += 2;
          ended = false;
        }
      }
      if (ended && !restart) break;
      if (alone) {
        const c = list[0];
        block(c, (Math.floor(u / c.blocksWide) * c.stride + (u % c.blocksWide)) * 64);
        continue;
      }
      const [mx, my] = [u % mcusWide, Math.floor(u / mcusWide)];
      for (const c of list) for (let y = 0; y < c.v; y++) for (let x = 0; x < c.h; x++) block(c, ((my * c.v + y) * c.stride + mx * c.h + x) * 64);
    }
    return p;
  }

  function picture(): Image {
    const planes = components.map(c => {
      const q = quant[c.tq];
      if (!q) throw new JpegError("BROKEN", "a missing quantization table");
      return { data: samples(c, q), stride: c.stride * 8, w: Math.ceil((width * c.h) / hMax), h: Math.ceil((height * c.v) / vMax), fx: c.h / hMax, fy: c.v / vMax };
    });
    const rgba = new Uint8Array(width * height * 4);
    const rows = planes.map(() => new Float32Array(width));
    const rgb = planes.length === 3 && (adobe === 0 || (adobe === undefined && components.map(c => String.fromCharCode(c.id)).join("") === "RGB"));
    for (let y = 0, o = 0; y < height; y++) {
      planes.forEach((p, i) => sampleRow(p, y, rows[i]));
      const [a, b, c] = rows;
      for (let x = 0; x < width; x++, o += 4) {
        if (planes.length === 1) rgba[o] = rgba[o + 1] = rgba[o + 2] = clamp(a[x]);
        else if (rgb) {
          rgba[o] = clamp(a[x]);
          rgba[o + 1] = clamp(b[x]);
          rgba[o + 2] = clamp(c[x]);
        } else {
          const [cb, cr] = [b[x] - 128, c[x] - 128];
          rgba[o] = clamp(a[x] + 1.402 * cr);
          rgba[o + 1] = clamp(a[x] - 0.344136 * cb - 0.714136 * cr);
          rgba[o + 2] = clamp(a[x] + 1.772 * cb);
        }
        rgba[o + 3] = 255;
      }
    }
    return { width, height, rgba };
  }
}

const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

interface Plane {
  data: Uint8Array;
  stride: number;
  w: number;
  h: number;
  fx: number;
  fy: number;
}

// One row of a component at full size: a subsampled one is interpolated
// between its samples, which sit centred on the pixels they cover.
function sampleRow(p: Plane, y: number, out: Float32Array) {
  const sy = Math.max(0, (y + 0.5) * p.fy - 0.5);
  const y0 = Math.min(p.h - 1, Math.floor(sy));
  const y1 = Math.min(p.h - 1, y0 + 1);
  const ty = sy - y0;
  const [r0, r1] = [y0 * p.stride, y1 * p.stride];
  if (p.fx === 1 && p.fy === 1) {
    for (let x = 0; x < out.length; x++) out[x] = p.data[r0 + x];
    return;
  }
  for (let x = 0; x < out.length; x++) {
    const sx = Math.max(0, (x + 0.5) * p.fx - 0.5);
    const x0 = Math.min(p.w - 1, Math.floor(sx));
    const x1 = Math.min(p.w - 1, x0 + 1);
    const tx = sx - x0;
    const top = p.data[r0 + x0] * (1 - tx) + p.data[r0 + x1] * tx;
    const bottom = p.data[r1 + x0] * (1 - tx) + p.data[r1 + x1] * tx;
    out[x] = top * (1 - ty) + bottom * ty;
  }
}

// cos((2x + 1) u pi / 16) * C(u) / 2, x across and u down.
const COS = Float64Array.from({ length: 64 }, (_, i) => Math.cos((((i & 7) * 2 + 1) * (i >> 3) * Math.PI) / 16) * (i >> 3 ? 0.5 : Math.SQRT1_2 / 2));

// The inverse DCT, rows then columns.
function samples(c: Component, q: Uint16Array): Uint8Array {
  const stride = c.stride * 8;
  const out = new Uint8Array(stride * c.rows * 8);
  const tmp = new Float64Array(64);
  for (let by = 0; by < c.rows; by++) {
    for (let bx = 0; bx < c.stride; bx++) {
      const b = (by * c.stride + bx) * 64;
      const at = by * 8 * stride + bx * 8;
      let flat = true;
      for (let i = 1; i < 64 && flat; i++) if (c.coefs[b + i]) flat = false;
      if (flat) {
        const v = clamp((c.coefs[b] * q[0]) / 8 + 128);
        for (let y = 0; y < 8; y++) out.fill(v, at + y * stride, at + y * stride + 8);
        continue;
      }
      tmp.fill(0);
      for (let v = 0; v < 8; v++) {
        for (let u = 0; u < 8; u++) {
          const s = c.coefs[b + v * 8 + u] * q[v * 8 + u];
          if (s) for (let x = 0; x < 8; x++) tmp[v * 8 + x] += s * COS[u * 8 + x];
        }
      }
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          let s = 128;
          for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * COS[v * 8 + y];
          out[at + y * stride + x] = clamp(s);
        }
      }
    }
  }
  return out;
}
