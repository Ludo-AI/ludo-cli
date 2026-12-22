// CI's windows-shells job: `make <dir>` writes the files its shells work on,
// `check <dir> <shell>...` reads what each shell's five commands printed.
// Not named .test.mjs: it needs those shells in between.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { encodePng } from "../dist/tty/png.js";

const [action, dir, ...shells] = process.argv.slice(2);

if (action === "make") {
  for (const d of ["art", "sfx"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const png = (file, width, height) => {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) if (i % width % 16 > 3) rgba.set([200, 40 + (i % 100), 60, 255], i * 4);
    fs.writeFileSync(path.join(dir, file), encodePng({ width, height, rgba }));
  };
  png("walk.png", 64, 16);
  png("big hero.png", 32, 32);
  for (const n of ["a", "b", "c d"]) png(`art/${n}.png`, 16, 16);
  const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd: dir });
  for (const n of ["hit", "jump one"]) ffmpeg("-f", "lavfi", "-i", "sine=duration=0.5", `sfx/${n}.wav`);
  ffmpeg("-f", "lavfi", "-i", "testsrc=duration=2:size=64x48:rate=12", "-pix_fmt", "yuv420p", "clip.mp4");
} else {
  for (const shell of shells) {
    const read = n => JSON.parse(fs.readFileSync(path.join(dir, `${shell}-${n}.json`), "utf8").replace(/^\uFEFF/, ""));
    const all = (n, count) => {
      const r = read(n);
      assert.deepEqual([r.count, r.failed ?? 0], [count, 0], `${shell} command ${n}: ${JSON.stringify(r)}`);
    };
    all(1, 2);
    all(2, 3);
    all(3, 2);
    assert.equal(read(4).grid?.frames, 4, `${shell} from-video: ${JSON.stringify(read(4))}`);
    read(5);
    const saved = fs.readdirSync(path.join(dir, `${shell}-out`));
    assert.ok(saved.some(f => f.endsWith(".webm")) && saved.some(f => f.endsWith(".png")), `${shell}: ${saved}`);
    console.log(`${shell}: all five commands right`);
  }
}
