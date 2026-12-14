import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compositeLayers, encodePsd, packBits, PSD_MAX_SIDE, PsdError } from "../dist/toolbox/psd.js";
import { decomposeNamesOf } from "../dist/generate.js";
import { decodePng, encodePng } from "../dist/tty/png.js";
import { encodeWebp } from "../dist/tty/webp-encode.js";
import { EXIT } from "../dist/errors.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SPEC = JSON.parse(fs.readFileSync(new URL("../spec/openapi.json", import.meta.url), "utf8"));

function runCli(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DO_NOT_TRACK: "1", LUDO_NO_UPDATE: "1", ...env }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d));
    child.stderr.on("data", d => (stderr += d));
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

function hasCmd(cmd) {
  return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
}

function unpackBits(buf, expected) {
  const out = [];
  let i = 0;
  while (i < buf.length && out.length < expected) {
    const h = buf.readInt8(i++);
    if (h >= 0) {
      const count = h + 1;
      for (let k = 0; k < count; k++) out.push(buf[i++]);
    } else if (h !== -128) {
      const count = 1 - h;
      const val = buf[i++];
      for (let k = 0; k < count; k++) out.push(val);
    }
  }
  return Uint8Array.from(out);
}

function solidImage(width, height, r, g, b, a) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0; p < rgba.length; p += 4) {
    rgba[p] = r;
    rgba[p + 1] = g;
    rgba[p + 2] = b;
    rgba[p + 3] = a;
  }
  return { width, height, rgba };
}

function rectImage(width, height, x0, y0, x1, y1, r, g, b, a) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = a;
    }
  }
  return { width, height, rgba };
}

test("packBits round-trips runs, literals, mixed rows and long rows", () => {
  const cases = [
    Uint8Array.from([42]),
    Uint8Array.from([7, 7]),
    Uint8Array.from([9, 9, 9, 9, 9]),
    Uint8Array.from([1, 2, 3, 4, 5, 6, 7]),
    Uint8Array.from([1, 2, 5, 5, 5, 5, 6, 7, 8, 8, 8, 9]),
    Uint8Array.from({ length: 300 }, () => 0),
    Uint8Array.from({ length: 300 }, (_, i) => i & 0xff)
  ];
  for (const row of cases) {
    const packed = packBits(row);
    const decoded = unpackBits(packed, row.length);
    assert.deepEqual(decoded, row);
  }
  // A 300-byte zero run compresses dramatically (3 runs of <= 128 -> 6 bytes).
  assert.ok(packBits(Uint8Array.from({ length: 300 }, () => 0)).length <= 8);
});

test("compositeLayers blends front-to-back with straight alpha and skips hidden layers", () => {
  const top = solidImage(2, 2, 200, 0, 0, 128); // ~50% red
  const hidden = solidImage(2, 2, 0, 255, 0, 255);
  const bg = solidImage(2, 2, 0, 0, 200, 255); // opaque blue
  const merged = compositeLayers(
    [
      { name: "Top", image: top },
      { name: "Hidden", image: hidden, hidden: true },
      { name: "Bg", image: bg }
    ],
    2,
    2
  );
  assert.ok(Math.abs(merged[0] - 100) <= 1, `R=${merged[0]}`);
  assert.equal(merged[1], 0);
  assert.ok(Math.abs(merged[2] - 100) <= 1, `B=${merged[2]}`);
  assert.equal(merged[3], 255);
});

test("encodePsd refuses empty layers, mismatched sizes and oversized canvases", () => {
  assert.throws(() => encodePsd([]), err => err instanceof PsdError && err.code === "NO_LAYERS");
  assert.throws(
    () =>
      encodePsd([
        { name: "A", image: solidImage(4, 4, 255, 0, 0, 255) },
        { name: "B", image: solidImage(6, 4, 0, 255, 0, 255) }
      ]),
    err => err instanceof PsdError && err.code === "SIZE_MISMATCH"
  );
  assert.throws(
    () => encodePsd([{ name: "Huge", image: { width: PSD_MAX_SIDE + 1, height: 1, rgba: Buffer.alloc(0) } }]),
    err => err instanceof PsdError && err.code === "TOO_LARGE"
  );
});

test("encodePsd writes a real multi-layer RGBA PSD verified by ImageMagick, Pillow and sips", () => {
  const w = 16;
  const h = 12;
  // Front to back: Sword (top), Body (middle), Background (bottom)
  const sword = rectImage(w, h, 8, 2, 14, 10, 240, 200, 40, 255);
  const body = rectImage(w, h, 2, 2, 10, 10, 40, 160, 220, 180);
  const bg = solidImage(w, h, 20, 30, 50, 255);

  const psd = encodePsd([
    { name: "Épée 剣", image: sword },
    { name: "Body", image: body },
    { name: "Background", image: bg }
  ]);
  assert.equal(psd.subarray(0, 4).toString("ascii"), "8BPS");
  assert.equal(psd.readUInt16BE(4), 1);
  assert.equal(psd.readUInt16BE(12), 4);
  assert.equal(psd.readUInt32BE(14), h);
  assert.equal(psd.readUInt32BE(18), w);

  // Verify the Unicode `luni` block carries the exact UTF-16BE string "Épée 剣".
  const luniTag = Buffer.from("8BIMluni", "ascii");
  const luniIdx = psd.lastIndexOf(luniTag);
  assert.ok(luniIdx > 0, "missing 8BIMluni block");
  const uCount = psd.readUInt32BE(luniIdx + 12);
  let decodedName = "";
  for (let i = 0; i < uCount; i++) decodedName += String.fromCharCode(psd.readUInt16BE(luniIdx + 16 + i * 2));
  assert.equal(decodedName, "Épée 剣");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-psd-test-"));
  const psdPath = path.join(dir, "hero.psd");
  fs.writeFileSync(psdPath, psd);

  if (hasCmd("magick")) {
    // Scene 0 = merged composite, then layers in PSD bottom-to-top order: Background, Body, Épée 剣
    const info = execFileSync("magick", ["identify", "-format", "%[scene]|%[label]|%wx%h\n", psdPath], { encoding: "utf8" })
      .trim()
      .split("\n");
    assert.equal(info.length, 4, `expected composite + 3 layers, got:\n${info.join("\n")}`);
    assert.equal(info[1], `1|Background|${w}x${h}`);
    assert.equal(info[2], `2|Body|${w}x${h}`);
    assert.match(info[3], new RegExp(`^3\\|.+\\|${w}x${h}$`));

    // Extract every layer via ImageMagick and verify pixel-exact RGBA match.
    const expected = [bg, body, sword];
    for (let i = 0; i < expected.length; i++) {
      const outPng = path.join(dir, `layer-${i + 1}.png`);
      execFileSync("magick", [`${psdPath}[${i + 1}]`, `PNG32:${outPng}`]);
      const decoded = decodePng(fs.readFileSync(outPng));
      assert.equal(decoded.width, w);
      assert.equal(decoded.height, h);
      assert.ok(Buffer.from(decoded.rgba).equals(expected[i].rgba), `layer ${i + 1} pixels differ`);
    }

    // Verify merged composite matches compositeLayers pixel-for-pixel.
    const compPng = path.join(dir, "composite.png");
    execFileSync("magick", [`${psdPath}[0]`, `PNG32:${compPng}`]);
    const comp = decodePng(fs.readFileSync(compPng));
    const expectedComp = compositeLayers(
      [
        { name: "Épée 剣", image: sword },
        { name: "Body", image: body },
        { name: "Background", image: bg }
      ],
      w,
      h
    );
    assert.ok(Buffer.from(comp.rgba).equals(Buffer.from(expectedComp)), "merged composite pixels differ");
  }

  if (hasCmd("sips")) {
    const out = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", psdPath], { encoding: "utf8" });
    assert.match(out, new RegExp(`pixelWidth:\\s*${w}`));
    assert.match(out, new RegExp(`pixelHeight:\\s*${h}`));
  }

  if (hasCmd("python3")) {
    const py = spawnSync(
      "python3",
      ["-c", "from PIL import Image; im = Image.open(__import__('sys').argv[1]); print(im.size, im.mode)", psdPath],
      { encoding: "utf8" }
    );
    if (py.status === 0) assert.match(py.stdout, new RegExp(`\\(${w}, ${h}\\)`));
  }
});

test("ludo toolbox image psd stacks files front-to-back, supports --bottom-up and layers.json folders", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-toolbox-psd-"));
  const out = path.join(dir, "out");
  const headPath = path.join(dir, "00_head.png");
  const torsoPath = path.join(dir, "01_torso.webp");
  fs.writeFileSync(headPath, encodePng(rectImage(8, 8, 2, 0, 6, 4, 255, 100, 100, 255)));
  fs.writeFileSync(torsoPath, encodeWebp(rectImage(8, 8, 1, 4, 7, 8, 100, 100, 255, 255)));

  // 1. Positional files (front to back)
  const r1 = await runCli(["toolbox", "image", "psd", headPath, torsoPath, "--name", "hero", "--out", out, "--json"]);
  assert.equal(r1.code, EXIT.OK, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.width, 8);
  assert.equal(j1.height, 8);
  assert.deepEqual(
    j1.layers.map(l => l.name),
    ["00_head", "01_torso"]
  );
  assert.ok(fs.existsSync(path.join(out, "hero.psd")));

  // 2. --bottom-up reverses order
  const r2 = await runCli(["toolbox", "image", "psd", torsoPath, headPath, "--bottom-up", "--name", "hero-rev", "--out", out, "--json"]);
  assert.equal(r2.code, EXIT.OK, r2.stderr);
  assert.deepEqual(
    JSON.parse(r2.stdout).layers.map(l => l.name),
    ["00_head", "01_torso"]
  );

  // 3. Directory containing layers.json (unsorted in JSON, sorted by z_index)
  const layersDir = path.join(dir, "knight-layers");
  fs.mkdirSync(layersDir);
  fs.copyFileSync(headPath, path.join(layersDir, "00_head.png"));
  fs.copyFileSync(torsoPath, path.join(layersDir, "01_torso.webp"));
  fs.writeFileSync(
    path.join(layersDir, "layers.json"),
    JSON.stringify({
      width: 8,
      height: 8,
      layers: [
        { id: "torso", file: "01_torso.webp", name: "Knight Torso", z_index: 1 },
        { id: "head", file: "00_head.png", name: "Knight Head", z_index: 0 }
      ]
    })
  );
  const r3 = await runCli(["toolbox", "image", "psd", layersDir, "--out", out, "--json"]);
  assert.equal(r3.code, EXIT.OK, r3.stderr);
  const j3 = JSON.parse(r3.stdout);
  assert.deepEqual(
    j3.layers.map(l => l.name),
    ["Knight Head", "Knight Torso"]
  );
  if (hasCmd("magick")) {
    const labels = execFileSync("magick", ["identify", "-format", "%[scene]|%[label]\n", path.join(out, "knight-layers.psd")], { encoding: "utf8" })
      .trim()
      .split("\n")
      .slice(1)
      .map(line => line.split("|")[1]);
    // Bottom-to-top after composite: Knight Torso, then Knight Head on top
    assert.deepEqual(labels, ["Knight Torso", "Knight Head"]);
  }

  // 4. Path traversal inside layers.json is refused
  const badDir = path.join(dir, "evil-layers");
  fs.mkdirSync(badDir);
  fs.writeFileSync(path.join(badDir, "layers.json"), JSON.stringify({ layers: [{ file: "../00_head.png", z_index: 0 }] }));
  const r4 = await runCli(["toolbox", "image", "psd", badDir, "--out", out]);
  assert.equal(r4.code, EXIT.BAD_INPUT, r4.stderr);
  assert.match(r4.stderr, /escapes/i);
});

test("decomposeNamesOf names composite, preview, zips, Spine JSON and z-ordered layers", () => {
  const result = {
    url: "https://cdn.example/comp.webp",
    preview_url: "https://cdn.example/prev.webp",
    zip_url: "https://cdn.example/layers.zip",
    spine_json_url: "https://cdn.example/skeleton.json",
    spine_zip_url: "https://cdn.example/spine.zip",
    layers: [
      { id: "torso", name: "Torso", z_index: 1, url: "https://cdn.example/l1.webp" },
      { id: "head", name: "Head", z_index: 0, url: "https://cdn.example/l0.webp" }
    ]
  };
  const names = decomposeNamesOf(result);
  assert.equal(names.get(result.url), "");
  assert.equal(names.get(result.preview_url), "-preview");
  assert.equal(names.get(result.zip_url), "-layers");
  assert.equal(names.get(result.spine_json_url), "-spine");
  assert.equal(names.get(result.spine_zip_url), "-spine");
  assert.equal(names.get(result.layers[1].url), "-layer-00-head");
  assert.equal(names.get(result.layers[0].url), "-layer-01-torso");
});

test("ludo image decompose-layers names deliverables cleanly and auto-builds a layered PSD", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-decompose-e2e-"));
  const out = path.join(dir, "out");
  const headWebp = encodeWebp(rectImage(8, 8, 2, 0, 6, 4, 240, 80, 60, 255));
  const torsoWebp = encodeWebp(rectImage(8, 8, 1, 4, 7, 8, 60, 140, 240, 255));
  const compWebp = encodeWebp(solidImage(8, 8, 120, 120, 120, 255));
  const inputPng = path.join(dir, "input.png");
  fs.writeFileSync(inputPng, encodePng(solidImage(8, 8, 200, 200, 200, 255)));

  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/api-documentation/openapi.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(SPEC));
    }
    if (req.url === "/api/assets/uploads" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ upload_url: `${base}/uploads/input.png`, url: `${base}/files/input.png`, file_url: `${base}/files/input.png` }));
    }
    if (req.url === "/uploads/input.png" && req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200);
        res.end();
      });
      return;
    }
    if (req.url === "/api/assets/image/layers" && req.method === "POST") {
      res.writeHead(202, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "job-layers-1", status: "queued", task_type: "decomposeLayers", poll_after_ms: 10 }));
    }
    if (req.url?.startsWith("/api/assets/jobs/job-layers-1")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          id: "job-layers-1",
          status: "succeeded",
          task_type: "decomposeLayers",
          credits_charged: 1,
          result: {
            url: `${base}/files/comp.webp`,
            preview_url: `${base}/files/prev.webp`,
            zip_url: `${base}/files/layers.zip`,
            spine_json_url: `${base}/files/skeleton.json`,
            spine_zip_url: `${base}/files/spine.zip`,
            layers: [
              { id: "head", name: "Head", z_index: 0, url: `${base}/files/head.webp` },
              { id: "torso", name: "Torso", z_index: 1, url: `${base}/files/torso.webp` }
            ]
          }
        })
      );
    }
    if (req.url === "/files/comp.webp" || req.url === "/files/prev.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      return res.end(compWebp);
    }
    if (req.url === "/files/head.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      return res.end(headWebp);
    }
    if (req.url === "/files/torso.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      return res.end(torsoWebp);
    }
    if (req.url === "/files/layers.zip" || req.url === "/files/spine.zip") {
      res.writeHead(200, { "content-type": "application/zip" });
      return res.end(Buffer.from("PK\x05\x06" + "\x00".repeat(18), "binary"));
    }
    if (req.url === "/files/skeleton.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ skeleton: { spine: "4.2.00" } }));
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const apiUrl = `http://127.0.0.1:${server.address().port}`;
    const env = { LUDO_API_URL: apiUrl, LUDO_API_KEY: "test-key", LUDO_CACHE_DIR: path.join(dir, "cache") };

    // 1. Dry-run estimates 1 credit
    const dry = await runCli(["image", "decompose-layers", "--image", inputPng, "--mode", "rigging", "--dry-run", "--json"], env);
    assert.equal(dry.code, EXIT.OK, dry.stderr);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.credits, 1);
    assert.equal(dryJson.exact, true);

    // 2. Full run downloads cleanly named files + builds knight.psd
    const res = await runCli(
      ["image", "decompose-layers", "--image", inputPng, "--mode", "rigging", "--name", "knight", "--out", out, "--image-format", "png", "--json"],
      env
    );
    assert.equal(res.code, EXIT.OK, res.stderr);
    const files = fs.readdirSync(out).sort();
    for (const expected of [
      "knight.png",
      "knight-preview.png",
      "knight-layers.zip",
      "knight-spine.json",
      "knight-spine.zip",
      "knight-layer-00-head.png",
      "knight-layer-01-torso.png",
      "knight.psd"
    ]) {
      assert.ok(files.includes(expected), `missing ${expected} in ${files.join(", ")}`);
    }
    if (hasCmd("magick")) {
      const labels = execFileSync("magick", ["identify", "-format", "%[scene]|%[label]\n", path.join(out, "knight.psd")], { encoding: "utf8" })
        .trim()
        .split("\n")
        .slice(1)
        .map(line => line.split("|")[1]);
      assert.deepEqual(labels, ["Torso", "Head"]);
    }
  } finally {
    server.close();
  }
});
