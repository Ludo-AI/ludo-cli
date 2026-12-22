import fs from "node:fs";
import { EXIT, CliError } from "../errors.js";
import { printJson, type Ctx } from "../generate.js";
import type { Image } from "../tty/png.js";
import { noteFact } from "../telemetry.js";
import { CONFIDENT, countFrames, guessGrid } from "./grid.js";
import { gridFlag } from "./flags.js";
import { loadImageFile, shown } from "./io.js";
import { hint, playHint, TOOLS, type ToolCall } from "./registry.js";

// `ludo toolbox image info`: what an image file is, before an agent decides
// what to do with it. It only reads.

const FORMATS: [string, (b: Buffer) => boolean][] = [
  ["png", b => b[0] === 0x89 && b[1] === 0x50],
  ["jpeg", b => b[0] === 0xff && b[1] === 0xd8],
  ["gif", b => b.toString("latin1", 0, 3) === "GIF"],
  ["webp", b => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"]
];

function look(img: Image) {
  const { width, height, rgba } = img;
  const colours = new Set<number>();
  let [clear, soft, x0, y0, x1, y1] = [0, 0, width, height, -1, -1];
  for (let y = 0, o = 0; y < height; y++) {
    for (let x = 0; x < width; x++, o += 4) {
      const a = rgba[o + 3];
      if (!a) {
        clear++;
        continue;
      }
      if (a < 255) soft++;
      colours.add((rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]);
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  return { clear, soft, colours: colours.size, art: x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } };
}

/**
 * The size of one art pixel: the largest n for which the image is all n x n
 * blocks of one colour. Exact, so 1 for a blurred or lossy enlargement too.
 */
export function pixelBlock(img: Image): number {
  const { width, height } = img;
  const px = new Uint32Array(img.rgba.buffer.slice(img.rgba.byteOffset, img.rgba.byteOffset + width * height * 4));
  // Fully clear pixels are alike, whatever colour is stored under them.
  for (let i = 0; i < px.length; i++) if (!img.rgba[i * 4 + 3]) px[i] = 0;
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  // Every place a colour changes along a row or a column is a block's edge.
  let n = gcd(width, height);
  for (let y = 0; y < height && n > 1; y++) for (let x = 1; x < width; x++) if (px[y * width + x] !== px[y * width + x - 1]) n = gcd(n, x);
  for (let y = 1; y < height && n > 1; y++) for (let x = 0; x < width; x++) if (px[y * width + x] !== px[(y - 1) * width + x]) n = gcd(n, y);
  return n;
}

TOOLS.push({
  group: "image",
  name: "info",
  files: "image",
  each: true,
  args: "<image>",
  summary: "Size, transparency, colours, where the art is, and a sheet's grid",
  details: [
    "Its real format (whatever the extension says), size and bytes; how much of it is transparent, and",
    "the box the art fills; how many colours it has; for pixel art drawn larger than life, how many image",
    "pixels make one art pixel (pixel_block, when every block is exact); and for a spritesheet the grid:",
    "from --grid, its Ludo stamp, a GIF's or WebP's frames, or detection when that is sure.",
    "For a sheet's ground line and pivot, use `ludo toolbox sprite metrics`."
  ],
  flags: [{ flag: "--grid", value: "CxR", description: "Read it as a sheet of this grid" }],
  async run(ctx: Ctx, call: ToolCall) {
    if (call.args.length !== 1) throw new CliError("Usage: ludo toolbox image info <image>", EXIT.USAGE);
    const src = loadImageFile(call.args[0]);
    const { width, height } = src.image;
    const head = Buffer.alloc(16);
    const fd = fs.openSync(src.file, "r");
    try {
      fs.readSync(fd, head, 0, 16, 0);
    } finally {
      fs.closeSync(fd);
    }
    const bytes = fs.statSync(src.file).size;
    const format = FORMATS.find(([, is]) => is(head))?.[0] ?? "other";
    const l = look(src.image);
    const total = width * height;
    const block = l.colours ? pixelBlock(src.image) : 1;

    const flag = gridFlag(call);
    if (flag && (flag.cols > width || flag.rows > height)) throw new CliError(`A ${flag.cols}x${flag.rows} grid does not fit a ${width}x${height} image`, EXIT.USAGE);
    let grid = flag ? { ...flag, frames: countFrames(src.image, flag.cols, flag.rows), fps: src.grid?.fps ?? 10 } : src.grid;
    let from: string | undefined = flag ? "flag" : src.grid ? (src.animation ?? "stamp") : undefined;
    if (!grid && l.art) {
      const g = guessGrid(src.image);
      if (g.confidence >= CONFIDENT && g.cols * g.rows > 1) [grid, from] = [{ cols: g.cols, rows: g.rows, frames: g.frames, fps: 10 }, "detected"];
    }
    if (from) noteFact("grid_from", from);
    const sheet = !!grid && grid.cols * grid.rows > 1;
    const frame = grid && sheet ? { width: Math.floor(width / grid.cols), height: Math.floor(height / grid.rows) } : undefined;
    const share = (n: number) => Math.round((n / total) * 1000) / 10;
    const next = sheet ? playHint(ctx, shown(src.file)) : hint("Animate it with Ludo", `ludo sprite animate --initial-image ${shown(src.file)} --motion-prompt "<what it does>"`);
    if (ctx.jsonOut) {
      printJson(
        {
          image: shown(src.file),
          format,
          bytes,
          // An animation is read as a sheet of its frames; its own size is one frame's.
          ...(src.animation && frame ? frame : { width, height }),
          transparent_pct: share(l.clear),
          soft_edge_pct: share(l.soft),
          art: src.animation && sheet ? undefined : l.art,
          colors: l.colours,
          ...(block > 1 ? { pixel_block: block } : {}),
          ...(grid && frame ? { grid: { cols: grid.cols, rows: grid.rows, frames: grid.frames, frame_width: frame.width, frame_height: frame.height, ...(from === "stamp" || src.animation ? { fps: grid.fps } : {}) }, grid_from: from } : {}),
          ...(src.trim ? { trim: src.trim } : {}),
          ...(src.extrude ? { extrude: src.extrude } : {}),
          ...(ctx.globals.quiet ? {} : { hint: next })
        },
        false
      );
    } else {
      const out = (line: string) => process.stdout.write(line + "\n");
      out(`${format.toUpperCase()}, ${src.animation && frame ? `${frame.width}x${frame.height}` : `${width}x${height}`}, ${bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`}`);
      out(l.clear || l.soft ? `${share(l.clear)}% transparent, ${share(l.soft)}% soft edges` : "Opaque: no transparency");
      if (l.art && !src.animation && (l.art.width < width || l.art.height < height)) out(`The art is ${l.art.width}x${l.art.height} at ${l.art.x},${l.art.y}`);
      out(`${l.colours} colour${l.colours === 1 ? "" : "s"}${block > 1 ? `; pixel art, ${block} px to one art pixel` : ""}`);
      if (grid && frame) out(`${src.animation ? "Animation" : "Sheet"}: ${grid.frames} frames of ${frame.width}x${frame.height}${src.animation ? "" : ` in a ${grid.cols}x${grid.rows} grid`} (${from === "flag" ? "from --grid" : from === "stamp" ? "from its Ludo stamp" : from === "detected" ? "detected" : `the ${format.toUpperCase()}'s`})`);
      if (src.trim) out(`Trimmed from ${src.trim.source_w}x${src.trim.source_h}`);
      if (src.extrude) out(`Extruded by ${src.extrude}`);
      if (!ctx.globals.quiet) process.stderr.write(`Next: ${next.text}: ${next.command}\n`);
    }
    return EXIT.OK;
  }
});
