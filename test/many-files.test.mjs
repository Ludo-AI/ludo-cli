// Toolbox tools on many files, the names and sizes agents guess, image info
// and crop, palettes of a set, GIFs joined as frames, packs for one Godot
// node, JPEGs and pictures of 3D models.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decodePng, encodePng, withText } from "../dist/tty/png.js";
import { readGrid } from "../dist/tty/preview.js";
import { decodeJpeg, JpegError } from "../dist/tty/jpeg.js";
import { expandFiles, expandPattern } from "../dist/toolbox/inputs.js";
import { closest, guessTool } from "../dist/toolbox/names.js";
import "../dist/toolbox/index.js";
import { pixelBlock } from "../dist/toolbox/image-info.js";
import { spriteFramesSetTres } from "../dist/tty/godot.js";
import { EXIT } from "../dist/errors.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const JPEGS = fileURLToPath(new URL("./jpeg/", import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ludo-many-"));

function run(cwd, args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, "toolbox", ...args], {
      cwd,
      env: { ...process.env, LUDO_API_KEY: "", LUDO_CONFIG_DIR: path.join(cwd, ".config"), LUDO_CACHE_DIR: path.join(cwd, ".cache"), LUDO_TELEMETRY: "0", CLAUDECODE: "", ...env }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d));
    child.stderr.on("data", d => (stderr += d));
    child.on("close", code => {
      let json;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ code, stdout, stderr, json });
    });
  });
}

// A w x h picture with a filled box in it.
function box(w, h, [x, y, bw, bh], colour = [200, 60, 40]) {
  const rgba = new Uint8Array(w * h * 4);
  for (let j = y; j < y + bh; j++) for (let i = x; i < x + bw; i++) rgba.set([...colour, 255], (j * w + i) * 4);
  return { width: w, height: h, rgba };
}
function sheetOf(frames) {
  const { width: w, height: h } = frames[0];
  const rgba = new Uint8Array(w * frames.length * h * 4);
  frames.forEach((f, k) => {
    for (let y = 0; y < h; y++) rgba.set(f.rgba.subarray(y * w * 4, (y + 1) * w * 4), (y * w * frames.length + k * w) * 4);
  });
  return { width: w * frames.length, height: h, rgba };
}
const save = (dir, name, img, grid) => {
  const png = encodePng(img);
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), grid ? withText(png, "ludo:grid", JSON.stringify(grid)) : png);
  return name;
};
const read = (dir, file) => decodePng(fs.readFileSync(path.resolve(dir, file)));

function wav(seconds, rate = 8000) {
  const n = Math.round(seconds * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), 44 + i * 2);
  return b;
}

test("patterns match as a shell's do: * and ? in a name, ** across folders, hidden files left out", () => {
  const dir = tmp();
  for (const f of ["a.png", "b10.png", "b2.png", ".hidden.png", "c.txt", "sub/d.png", "sub/deep/e.png", "node_modules/x.png"]) save(dir, f, box(2, 2, [0, 0, 1, 1]));
  const rel = p => expandPattern(path.join(dir, p)).map(f => path.relative(dir, f).split(path.sep).join("/"));
  assert.deepEqual(rel("*.png"), ["a.png", "b2.png", "b10.png"]);
  assert.deepEqual(rel("b?.png"), ["b2.png"]);
  assert.deepEqual(rel("**/*.png").sort(), ["a.png", "b10.png", "b2.png", "sub/d.png", "sub/deep/e.png"]);
  assert.deepEqual(rel("*/d.png"), ["sub/d.png"]);
  assert.deepEqual(rel("*.gif"), []);
  // A file that is really called that is itself, not a pattern.
  if (process.platform !== "win32") {
    save(dir, "odd*.png", box(2, 2, [0, 0, 1, 1]));
    assert.deepEqual(expandFiles([path.join(dir, "odd*.png")], "image"), { files: [path.join(dir, "odd*.png")], many: false });
  }
});

test("a folder is its files of the kind, a WebP beside its PNG once", () => {
  const dir = tmp();
  for (const f of ["a.png", "a.webp", "b.webp", "note.txt", "s.wav"]) fs.writeFileSync(path.join(dir, f), "x");
  assert.deepEqual(expandFiles([dir], "image").files.map(f => path.basename(f)), ["a.png", "b.webp"]);
  assert.deepEqual(expandFiles([dir], "audio").files.map(f => path.basename(f)), ["s.wav"]);
  assert.throws(() => expandFiles([dir], "model"), /No GLB or glTF files/);
});

test("one file answers as before; several, a folder or a pattern answer as a list", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "snd"));
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, `snd/s${n}.wav`), wav(n / 2));
  const one = await run(dir, ["audio", "info", "snd/s1.wav"]);
  assert.equal(one.code, EXIT.OK, one.stderr);
  assert.equal(one.json.results, undefined);
  assert.equal(one.json.duration, 0.5);
  const each = await Promise.all([["snd/s1.wav", "snd/s2.wav", "snd/s3.wav"], ["snd"], ["snd/*.wav"]].map(args => run(dir, ["audio", "info", ...args])));
  for (const r of each) {
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.deepEqual([r.json.count, r.json.failed], [3, 0]);
    assert.deepEqual(r.json.results.map(x => x.duration), [0.5, 1, 1.5]);
    assert.ok(r.json.results.every(x => !x.hint) && r.json.hint, "one hint for the run");
    // Apart from its name, each result is what the tool says of that file alone.
    const { file, ...rest } = r.json.results[0];
    const { hint, ...alone } = one.json;
    assert.deepEqual(rest, alone);
  }
});

test("a file that fails is reported in its place and the rest still run", async () => {
  const dir = tmp();
  save(dir, "a.png", box(16, 16, [4, 4, 8, 8]));
  fs.writeFileSync(path.join(dir, "b.png"), "not a png");
  save(dir, "c.png", box(16, 16, [2, 2, 4, 4]));
  const r = await run(dir, ["image", "trim", "*.png", "--out", "out"]);
  assert.equal(r.code, EXIT.BAD_INPUT);
  assert.deepEqual([r.json.count, r.json.failed], [3, 1]);
  assert.match(r.json.results[1].error.message, /Cannot read b\.png/);
  assert.deepEqual([read(dir, "out/a.png").width, read(dir, "out/c.png").width], [8, 4]);
  assert.match(r.stderr, /1 of 3 files failed: b\.png/);
  // A bad flag is one error, not one per file.
  const bad = await run(dir, ["image", "scale", "a.png", "c.png", "--by", "nope"]);
  assert.equal(bad.code, EXIT.USAGE);
  assert.match(bad.json.error.message, /--by takes a factor/);
  const none = await run(dir, ["image", "trim", "*.gif"]);
  assert.equal(none.code, EXIT.USAGE);
  assert.match(none.json.error.message, /No files match \*\.gif/);
});

test("many files of one name never overwrite each other", async () => {
  const dir = tmp();
  save(dir, "knight/walk.png", box(8, 8, [0, 0, 8, 8]));
  save(dir, "frog/walk.png", box(8, 8, [0, 0, 8, 8]));
  const r = await run(dir, ["image", "scale", "**/walk.png", "--by", "2", "--out", "out"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(new Set(r.json.results.map(x => x.image)).size, 2);
  assert.deepEqual(fs.readdirSync(path.join(dir, "out")).sort(), ["walk-2.png", "walk.png"]);
});

test("scale --to: a size, one side, or fitted inside another shape", async () => {
  const dir = tmp();
  save(dir, "a.png", box(64, 32, [0, 0, 64, 32]));
  const size = async args => {
    const r = await run(dir, ["image", "scale", "a.png", ...args, "--out", "o"]);
    assert.equal(r.code, EXIT.OK, r.stderr);
    return { ...r.json, img: read(dir, r.json.image) };
  };
  const [exact, wide, tall, fitted, stretched, alias] = await Promise.all([["--to", "128x64"], ["--to", "32x"], ["--height", "96"], ["--to", "48x48"], ["--to", "48x48", "--fit", "stretch"], ["--size", "128"]].map((a, i) => size([...a, "--name", `n${i}`])));
  assert.deepEqual([exact.width, exact.height, exact.note], [128, 64, undefined]);
  assert.deepEqual([wide.width, wide.height], [32, 16]);
  assert.deepEqual([tall.width, tall.height], [192, 96]);
  assert.deepEqual([fitted.width, fitted.height], [48, 48]);
  assert.deepEqual(fitted.art, { x: 0, y: 12, width: 48, height: 24 });
  assert.equal(fitted.img.rgba[3], 0, "clear above the art");
  assert.equal(fitted.img.rgba[(24 * 48 + 5) * 4 + 3], 255);
  assert.deepEqual([stretched.width, stretched.height, stretched.art], [48, 48, undefined]);
  assert.deepEqual([alias.width, alias.height], [128, 64]);
  // A sheet's size is each frame's, and its grid stays.
  save(dir, "s.png", sheetOf([box(16, 16, [2, 2, 8, 8]), box(16, 16, [4, 4, 8, 8])]), { cols: 2, rows: 1, frames: 2, fps: 8 });
  const s = await run(dir, ["image", "scale", "s.png", "--to", "32x32", "--out", "o"]);
  assert.deepEqual([s.json.width, s.json.height, s.json.grid.frame_width], [64, 32, 32]);
  for (const args of [["--by", "2", "--to", "8x8"], [], ["--to", "axb"], ["--to", "8x", "--fit", "stretch"]]) assert.equal((await run(dir, ["image", "scale", "a.png", ...args])).code, EXIT.USAGE, args.join(" "));
});

test("crop: a rectangle, a size from an anchor, every frame of a sheet, and never past the edge", async () => {
  const dir = tmp();
  save(dir, "a.png", box(20, 20, [5, 6, 4, 3]));
  const r = await run(dir, ["image", "crop", "a.png", "--rect", "5,6,4,3", "--out", "o"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  const img = read(dir, r.json.image);
  assert.deepEqual([img.width, img.height], [4, 3]);
  assert.ok(img.rgba.every((v, i) => i % 4 !== 3 || v === 255), "only the box is left");
  const foot = await run(dir, ["image", "crop", "a.png", "--to", "10x8", "--anchor", "bottom", "--out", "o"]);
  assert.deepEqual(foot.json.crop, { x: 5, y: 12, width: 10, height: 8 });
  save(dir, "s.png", sheetOf([box(16, 16, [2, 2, 8, 8]), box(16, 16, [4, 4, 8, 8])]), { cols: 2, rows: 1, frames: 2, fps: 8 });
  const s = await run(dir, ["image", "crop", "s.png", "--rect", "4,4,6,6", "--out", "o"]);
  assert.deepEqual([s.json.width, s.json.height, s.json.grid.frames], [12, 6, 2]);
  const past = await run(dir, ["image", "crop", "a.png", "--rect", "10,10,20,20"]);
  assert.equal(past.code, EXIT.USAGE);
  assert.match(past.json.error.message, /20x20/);
});

test("info: format, transparency, the art's box, colours, art pixels and a sheet's grid", async () => {
  const dir = tmp();
  save(dir, "a.png", box(40, 20, [4, 8, 8, 8]));
  const { json } = await run(dir, ["image", "info", "a.png"]);
  assert.deepEqual([json.format, json.width, json.height, json.transparent_pct, json.colors, json.pixel_block], ["png", 40, 20, 92, 1, 4]);
  assert.deepEqual(json.art, { x: 4, y: 8, width: 8, height: 8 });
  // The real format, whatever the name says.
  fs.copyFileSync(path.join(JPEGS, "base420.jpg"), path.join(dir, "photo.png"));
  const photo = await run(dir, ["image", "info", "photo.png"]);
  assert.deepEqual([photo.json.format, photo.json.width, photo.json.height, photo.json.transparent_pct], ["jpeg", 75, 53, 0]);
  save(dir, "s.png", sheetOf([box(16, 16, [2, 2, 8, 8]), box(16, 16, [4, 4, 8, 8])]), { cols: 2, rows: 1, frames: 2, fps: 8 });
  const s = await run(dir, ["image", "info", "s.png"]);
  assert.deepEqual([s.json.grid, s.json.grid_from], [{ cols: 2, rows: 1, frames: 2, frame_width: 16, frame_height: 16, fps: 8 }, "stamp"]);
  const n = { width: 6, height: 6, rgba: Uint8Array.from({ length: 144 }, (_, i) => (i % 4 === 3 ? 255 : (i * 37) % 251)) };
  assert.equal(pixelBlock(n), 1);
});

test("a guessed name runs the one tool it can mean, and asks when there are two", async () => {
  const at = (group, name, args = []) => {
    const { tool, candidates } = guessTool(group, name, args);
    return tool ? `${tool.group} ${tool.name}` : candidates.length;
  };
  assert.equal(at(undefined, "slice"), "sprite slice");
  assert.equal(at("image", "resize"), "image scale");
  assert.equal(at("sprite", "loop-check"), "sprite loop");
  assert.equal(at("sprite", "info"), "image info");
  assert.equal(at("sprite", "trim"), "image trim");
  assert.equal(at(undefined, "info", ["a.glb"]), "model info");
  assert.equal(at(undefined, "info", ["a.wav"]), "audio info");
  assert.equal(at(undefined, "info"), 3);
  assert.equal(at(undefined, "contact", ["a.png"]), "image contact");
  assert.equal(at(undefined, "sharpen"), 0);
  assert.equal(closest("--col", ["--cols", "--cell"]), "--cols");
  assert.equal(closest("--prompt", ["--cols", "--cell"]), undefined);

  const dir = tmp();
  save(dir, "s.png", sheetOf([box(16, 16, [2, 2, 8, 8]), box(16, 16, [4, 4, 8, 8])]), { cols: 2, rows: 1, frames: 2, fps: 8 });
  const r = await run(dir, ["slice", "s.png"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(r.json.files.length, 2);
  assert.match(r.stderr, /Running ludo toolbox sprite slice/);
  const two = await run(dir, ["info"]);
  assert.equal(two.code, EXIT.USAGE);
  for (const group of ["image", "audio", "model"]) assert.match(two.stderr, new RegExp(`ludo toolbox ${group} info`));
  const near = await run(dir, ["sprite", "join", "s.png", "--col", "2"]);
  assert.match(near.stderr, /Did you mean --cols\?/);
});

test("--out with a file name saves that file, not a folder of its name", async () => {
  const dir = tmp();
  save(dir, "a.png", box(8, 8, [0, 0, 8, 8]));
  const r = await run(dir, ["image", "scale", "a.png", "--by", "2", "--out", "big/hero.png"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.ok(fs.statSync(path.join(dir, "big/hero.png")).isFile());
  const w = await run(dir, ["image", "convert", "a.png", "--out", "hero.webp"]);
  assert.equal(w.json.format, "webp");
  assert.ok(fs.statSync(path.join(dir, "hero.webp")).isFile());
});

test("contact takes more columns than images, a cell of any size, and a pattern", async () => {
  const dir = tmp();
  for (const n of [1, 2]) save(dir, `i${n}.png`, box(16, 16, [2, 2, 8, 8]));
  for (const args of [["i1.png", "i2.png", "--cols", "4"], ["i*.png", "--cell", "4000"], ["i*.png", "--columns", "1"]]) {
    const r = await run(dir, ["image", "contact", ...args]);
    assert.equal(r.code, EXIT.OK, r.stderr);
    assert.equal(r.json.images.length, 2);
  }
});

test("join takes a GIF's frames, not one picture of them, and its speed", async () => {
  const dir = tmp();
  save(dir, "s.png", sheetOf([0, 3, 6].map(x => box(16, 16, [x, 4, 6, 6]))), { cols: 3, rows: 1, frames: 3, fps: 20 });
  assert.equal((await run(dir, ["sprite", "gif", "s.png", "--out", "a.gif"])).code, EXIT.OK);
  const r = await run(dir, ["sprite", "join", "a.gif", "--cols", "3", "--out", "o"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.deepEqual(r.json.grid, { cols: 3, rows: 1, frames: 3, frame_width: 16, frame_height: 16, fps: 20 });
  assert.equal(readGrid(fs.readFileSync(path.resolve(dir, r.json.sheet))).frames, 3);
  save(dir, "end.png", box(16, 16, [9, 4, 6, 6]));
  assert.equal((await run(dir, ["sprite", "join", "a.gif", "end.png"])).json.grid.frames, 4);
});

test("palette of a set, reduced to n colours", async () => {
  const dir = tmp();
  save(dir, "a.png", box(8, 8, [0, 0, 8, 8], [255, 0, 0]));
  save(dir, "b.png", box(8, 8, [0, 0, 8, 4], [250, 4, 4]));
  save(dir, "c.png", box(8, 8, [0, 0, 8, 8], [0, 0, 255]));
  const all = await run(dir, ["image", "palette", "*.png"]);
  assert.deepEqual([all.json.count, all.json.images.length], [3, 3]);
  const two = await run(dir, ["image", "palette", "a.png", "b.png", "c.png", "--colors", "2", "--save", "p.hex"]);
  assert.equal(two.code, EXIT.OK, two.stderr);
  assert.deepEqual([two.json.count, two.json.reduced_from], [2, 3]);
  assert.deepEqual(two.json.colors.map(c => c.pixels), [96, 64]);
  assert.equal(fs.readFileSync(path.join(dir, "p.hex"), "utf8").trim().split("\n").length, 2);
});

test("pack --engine godot writes one SpriteFrames of every move; --pivot feet stands them on one point", async () => {
  const dir = tmp();
  // A body whose feet are left of the middle in one move and right in the other.
  const body = (x, lean) => {
    const img = box(48, 48, [x, 10, 10, 32]);
    const arm = box(48, 48, [lean, 16, 14, 12]);
    arm.rgba.forEach((v, i) => v && (img.rgba[i] = v));
    return img;
  };
  save(dir, "idle.png", sheetOf([body(20, 20), body(20, 20)]), { cols: 2, rows: 1, frames: 2, fps: 6 });
  save(dir, "punch.png", sheetOf([body(12, 20), body(12, 24)]), { cols: 2, rows: 1, frames: 2, fps: 12 });
  const r = await run(dir, ["sprite", "pack", "idle.png", "punch.png", "--name", "hero", "--engine", "godot", "--pivot", "feet", "--out", "o"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(r.json.warnings, undefined);
  const tres = fs.readFileSync(path.resolve(dir, r.json.godot.sprite_frames), "utf8");
  assert.deepEqual([...tres.matchAll(/"name": &"(\w+)",\n"speed": ([\d.]+)/g)].map(m => [m[1], m[2]]), [["idle", "6.0"], ["punch", "12.0"]]);
  assert.match(tres, /path="idle\.png" id="1_sheet"/);
  const { pivot, frame_width: w, frame_height: h } = r.json;
  assert.match(fs.readFileSync(path.resolve(dir, r.json.godot.scene), "utf8"), new RegExp(`offset = Vector2\\(${w / 2 - pivot.x}, ${h / 2 - pivot.y}\\)`));
  // Each sheet measures at the pack's pivot, and a re-run keeps every place.
  const m = await run(dir, ["sprite", "metrics", "o/hero/idle.png", "o/hero/punch.png"]);
  for (const x of m.json.results) assert.ok(Math.abs(x.pivot.x - pivot.x) <= 1 && Math.abs(x.pivot.y - pivot.y) <= 1, JSON.stringify(x.pivot));
  const again = await run(dir, ["sprite", "pack", "--manifest", "o/hero/pack.json", "--name", "again", "--engine", "godot", "--out", "o"]);
  assert.deepEqual(again.json.animations.map(a => [a.offset_x, a.ground]), r.json.animations.map(a => [a.offset_x, a.ground]));
  assert.deepEqual(again.json.pivot, pivot);
  assert.throws(() => spriteFramesSetTres([]), /no animations/);
  // A folder of sheets is those animations, not one animation with a sheet a frame.
  fs.mkdirSync(path.join(dir, "cast"));
  for (const f of ["idle.png", "punch.png"]) fs.copyFileSync(path.join(dir, f), path.join(dir, "cast", f));
  const folder = await run(dir, ["sprite", "pack", "cast", "--name", "folder", "--out", "o"]);
  assert.deepEqual(folder.json.animations.map(a => a.frames), [2, 2], JSON.stringify(folder.json));
});

test("a move that travels is stood where it starts, so its travel is kept", async () => {
  const dir = tmp();
  const at = x => box(96, 48, [x, 10, 10, 32]);
  save(dir, "idle.png", sheetOf([at(40), at(40), at(40)]), { cols: 3, rows: 1, frames: 3, fps: 6 });
  save(dir, "dash.png", sheetOf([at(20), at(45), at(70)]), { cols: 3, rows: 1, frames: 3, fps: 12 });
  const r = await run(dir, ["sprite", "pack", "idle.png", "dash.png", "--name", "hero", "--pivot", "feet", "--out", "o"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.equal(r.json.warnings, undefined);
  const first = f => {
    const img = read(dir, f);
    const w = r.json.frame_width;
    for (let x = 0; x < w; x++) for (let y = 0; y < img.height; y++) if (img.rgba[(y * img.width + x) * 4 + 3]) return x;
  };
  assert.equal(first("o/hero/dash.png"), first("o/hero/idle.png"));
});

test("JPEGs of every coding read as libjpeg reads them", () => {
  for (const f of fs.readdirSync(JPEGS).filter(f => f.endsWith(".jpg") && f !== "cmyk.jpg")) {
    const got = decodeJpeg(fs.readFileSync(path.join(JPEGS, f)));
    const want = decodePng(fs.readFileSync(path.join(JPEGS, f.replace(".jpg", ".png"))));
    assert.deepEqual([got.width, got.height], [want.width, want.height], f);
    let sum = 0;
    let max = 0;
    got.rgba.forEach((v, i) => {
      const d = Math.abs(v - want.rgba[i]);
      sum += d;
      max = Math.max(max, d);
    });
    // Full-size chroma is the same maths; a subsampled one is interpolated a little differently.
    const full = /444|grey/.test(f);
    assert.ok(sum / got.rgba.length < (full ? 0.5 : 1.2) && max <= (full ? 3 : 24), `${f}: mean ${(sum / got.rgba.length).toFixed(2)}, max ${max}`);
  }
});

test("from-video --frames spreads that many over the clip", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "no ffmpeg" }, async () => {
  const dir = tmp();
  spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=64x48:r=30:d=2", path.join(dir, "a.mp4")]);
  const grid = async (...args) => (await run(dir, ["sprite", "from-video", "a.mp4", ...args])).json.grid;
  const [few, part, all] = await Promise.all([grid("--frames", "6"), grid("--frames", "5", "--start", "1"), grid("--frames", "900")]);
  assert.deepEqual([few.frames, few.fps, part.frames, all.frames, all.fps], [6, 3, 5, 60, 30]);
  assert.equal((await run(dir, ["sprite", "from-video", "a.mp4", "--frames", "6", "--fps", "3"])).code, EXIT.USAGE);
});

test("a CMYK, broken or random JPEG is refused with a JpegError, never a crash or a hang", () => {
  assert.throws(() => decodeJpeg(fs.readFileSync(path.join(JPEGS, "cmyk.jpg"))), e => e instanceof JpegError && e.code === "UNSUPPORTED");
  assert.throws(() => decodeJpeg(fs.readFileSync(path.join(JPEGS, "base444.jpg")), { maxPixels: 100 }), e => e.code === "TOO_LARGE");
  let seed = 7;
  const rand = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (const f of ["base420.jpg", "prog420.jpg", "restart.jpg"]) {
    const good = fs.readFileSync(path.join(JPEGS, f));
    for (let k = 0; k < 300; k++) {
      const bad = Buffer.from(rand(4) ? good : good.subarray(0, 4 + rand(good.length - 4)));
      for (let i = 0; i <= rand(6); i++) bad[3 + rand(bad.length - 3)] = rand(256);
      try {
        decodeJpeg(bad, { maxPixels: 1e6 });
      } catch (err) {
        assert.ok(err instanceof JpegError, `${f} #${k}: ${err.stack}`);
      }
    }
  }
});

// A cube one unit a side whose +Z face is red and +X face is green, the rest blue.
function cube({ extra = {}, y = 1 } = {}) {
  const faces = [[[0, 0, 1], [1, 0, 0]], [[1, 0, 0], [0, 1, 0]], [[0, 0, -1], [0, 0, 1]], [[-1, 0, 0], [0, 0, 1]], [[0, 1, 0], [0, 0, 1]], [[0, -1, 0], [0, 0, 1]]];
  const pos = [];
  const col = [];
  const idx = [];
  faces.forEach(([n, c], f) => {
    const u = n[1] ? [1, 0, 0] : [0, 1, 0];
    const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = [0, 1, 2].map(k => (n[k] + a * u[k] + b * v[k]) / 2);
      pos.push(p[0], p[1] * y, p[2]);
      col.push(...c);
    }
    idx.push(...[0, 1, 2, 0, 2, 3].map(i => f * 4 + i));
  });
  const bin = Buffer.concat([Buffer.from(Float32Array.from(pos).buffer), Buffer.from(Float32Array.from(col).buffer), Buffer.from(Uint32Array.from(idx).buffer)]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, indices: 2, ...extra }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5125, count: 36, type: "SCALAR" }
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 288 }, { buffer: 0, byteOffset: 288, byteLength: 288 }, { buffer: 0, byteOffset: 576, byteLength: 144 }],
    buffers: [{ byteLength: bin.length }]
  };
  let text = JSON.stringify(json);
  text += " ".repeat((4 - (text.length % 4)) % 4);
  const head = Buffer.alloc(20);
  head.write("glTF", 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(28 + text.length + bin.length, 8);
  head.writeUInt32LE(text.length, 12);
  head.write("JSON", 16);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(bin.length, 0);
  chunk.write("BIN\0", 4);
  return Buffer.concat([head, Buffer.from(text), chunk, bin]);
}

test("model contact draws each side of a model, front at +Z and left at +X", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "cube.glb"), cube());
  const r = await run(dir, ["model", "contact", "cube.glb", "--views", "front,left,back", "--cell", "64", "--cols", "3", "--out", "o"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.deepEqual([r.json.models[0].triangles, r.json.models[0].size, r.json.models[0].cells], [12, [1, 1, 1], [1, 2, 3]]);
  const img = read(dir, r.json.image);
  const middle = k => {
    const o = (Math.round(img.height / 2 - 8) * img.width + 12 + k * 76 + 32) * 4;
    const px = [...img.rgba.subarray(o, o + 3)];
    return px.indexOf(Math.max(...px));
  };
  assert.deepEqual([0, 1, 2].map(middle), [0, 1, 2], "red front, green left, blue back");
});

test("several models are one picture; one that cannot be drawn is named, not the end of it", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.glb"), cube());
  fs.writeFileSync(path.join(dir, "b.glb"), cube({ y: 2 }));
  fs.writeFileSync(path.join(dir, "draco.glb"), cube({ extra: { extensions: { KHR_draco_mesh_compression: {} } } }));
  const r = await run(dir, ["model", "contact", "*.glb"]);
  assert.equal(r.code, EXIT.OK, r.stderr);
  assert.deepEqual([r.json.views, r.json.models.length, r.json.skipped.length], [["three-quarter"], 2, 1]);
  assert.match(r.json.skipped[0].error, /DRACO|draco/);
  const only = await run(dir, ["model", "contact", "draco.glb"]);
  assert.equal(only.code, EXIT.BAD_INPUT);
  assert.equal((await run(dir, ["model", "contact", "a.glb", "--views", "sideways"])).code, EXIT.USAGE);
  const info = await run(dir, ["model", "info", "a.glb", "b.glb"]);
  assert.deepEqual(info.json.results.map(x => x.triangles), [12, 12]);
});

test("a short list of names in one quoted argument is told apart from a missing file with spaces in its name", async () => {
  const dir = tmp();
  for (const [tool, word] of [[["sprite", "join"], "frame"], [["image", "contact"], "image"]]) {
    const list = await run(dir, [...tool, "a.png b.png"]);
    assert.equal(list.code, EXIT.USAGE);
    assert.match(list.stderr, new RegExp(`each ${word} as its own argument`));
    const one = await run(dir, [...tool, "my walk.png"]);
    assert.match(one.stderr, /File not found: my walk\.png/);
  }
});
