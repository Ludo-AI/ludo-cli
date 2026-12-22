import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Project tools against a fake Ludo API: .ludo.json, the spending guard, the
// asset log, init, batch, variations, and the version and notice headers.

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const SPEC = new URL("../spec/openapi.json", import.meta.url).pathname;
// The CLI's own version, so the tests survive a release bump.
const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(100, 7)]);

let server;
let base;
let seen = [];
const jobs = new Map();
let seq = 0;
// Per-test server behaviour.
const headers = { latest: undefined, min: undefined, notice: undefined };

function json(res, status, body) {
  const h = { "Content-Type": "application/json" };
  if (headers.latest) h["x-ludo-cli-latest"] = headers.latest;
  if (headers.min) h["x-ludo-cli-min"] = headers.min;
  if (headers.notice) h["x-ludo-notice"] = headers.notice;
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

const encodeNotice = n => Buffer.from(JSON.stringify(n)).toString("base64url");

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url, base);
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw; // an upload's bytes
    }
    seen.push({ method: req.method, path: url.pathname, body, headers: req.headers });

    if (headers.min && url.pathname.startsWith("/api/") && req.headers["x-ludo-cli-version"] === VERSION) {
      return json(res, 426, { message: "Update required", min_version: headers.min, latest_version: headers.latest });
    }
    if (req.method === "GET" && url.pathname === "/api/docs/search") {
      return json(res, 200, { query: url.searchParams.get("query"), n: url.searchParams.get("n"), results: [] });
    }
    if (req.method === "POST" && url.pathname === "/api/audio/sound-effect") {
      const id = `job-sfx-${++seq}`;
      const body = JSON.parse(raw);
      if (body.description === "broke") return json(res, 402, { message: "Error: Not enough credits" });
      if (body.description === "invalid") return json(res, 400, { message: "Error: description is not allowed" });
      jobs.set(id, body.description === "fail"
        ? { id, status: "failed", task_type: "createSoundEffect", error: { message: "could not make that", retriable: false } }
        : { id, status: "succeeded", task_type: "createSoundEffect", credits_charged: 2, result: { url: `${base}/files/${id}.mp3` } });
      return json(res, 202, { id, status: "queued", task_type: "createSoundEffect", poll_after_ms: 5 });
    }
    if (req.method === "POST" && url.pathname === "/api/assets/image/style") {
      const id = `job-img-${++seq}`;
      const n = JSON.parse(raw).n || 1;
      jobs.set(id, { id, status: "succeeded", task_type: "generateWithStyle", credits_charged: 0.5 * n, result: Array.from({ length: n }, (_, i) => ({ url: `${base}/files/${id}-${i}.png` })) });
      return json(res, 202, { id, status: "queued", task_type: "generateWithStyle", poll_after_ms: 5 });
    }
    if (req.method === "GET" && url.pathname === "/api/assets/jobs") {
      // The listing a batch polls: newest first.
      return json(res, 200, [...jobs.values()].reverse());
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/assets/jobs/")) {
      const job = jobs.get(decodeURIComponent(url.pathname.split("/").pop()));
      return job ? json(res, 200, job) : json(res, 404, { message: "no such job" });
    }
    if (req.method === "POST" && url.pathname === "/api/assets/uploads") {
      return json(res, 200, { upload_url: `${base}/upload/u1`, file_url: `${base}/files/uploaded.png` });
    }
    if (req.method === "PUT" && url.pathname === "/upload/u1") {
      res.writeHead(200);
      return res.end();
    }
    // Operations that answer at once, with files.
    if (req.method === "POST" && url.pathname === "/api/assets/image/pixel-art") {
      return json(res, 200, { url: `${base}/files/pixel-${++seq}.png`, pixel_size: 4, columns: 32, rows: 48 });
    }
    if (req.method === "POST" && url.pathname === "/api/assets/sprite/directional-accessories") {
      return json(res, 200, { model_url: `${base}/files/held-${++seq}.glb`, saved: false, items: [{ name: "sword", placement: { bone: "hand_r" } }] });
    }
    if (req.method === "POST" && url.pathname === "/api/assets/sprite/directional-accessory-fit") {
      const n = ++seq;
      const frames = d => [1, 2].map(f => ({ url: `${base}/files/fit-${n}-${d}-${f}.png` }));
      return json(res, 200, JSON.parse(raw).preview === false
        ? { kind: "weapon", bone: "hand_r", size: 1 }
        : { kind: "weapon", bone: "hand_r", size: 1, model_url: `${base}/files/fit-${n}.glb`, previews: [{ direction: "SW", frames: frames("SW") }, { direction: "SE", frames: frames("SE") }] });
    }
    if (req.method === "GET" && url.pathname === "/api/assets/account") {
      return json(res, 200, { credits: { available: 100 } });
    }
    if (req.method === "GET" && url.pathname.startsWith("/files/")) {
      res.writeHead(200);
      return res.end(url.pathname.endsWith(".mp3") ? MP3 : PNG);
    }
    json(res, 404, { message: "not found" });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const tmp = (name = "ludo-proj-") => fs.mkdtempSync(path.join(os.tmpdir(), name));

function run(args, { cwd = tmp(), env = {}, input, cli = CLI } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: {
        ...process.env,
        LUDO_SPEC: SPEC,
        LUDO_API_URL: base,
        LUDO_API_KEY: "test-key",
        LUDO_CONFIG_DIR: path.join(cwd, ".config"),
        LUDO_CACHE_DIR: path.join(cwd, ".cache"),
        LUDO_TELEMETRY: "0",
        LUDO_MAX_CREDITS: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d));
    child.stderr.on("data", d => (stderr += d));
    child.on("close", code => resolve({ code, stdout, stderr, cwd }));
    child.stdin.end(input);
  });
}

const posts = (from, p) => seen.slice(from).filter(s => s.method === "POST" && s.path === p);
const reset = () => Object.assign(headers, { latest: undefined, min: undefined, notice: undefined });

test("where ludo can't update itself, an agent sees the update notice on every run, on stderr only, never with --quiet", async () => {
  // This checkout is not a global npm install, so it can't update itself.
  headers.latest = "9.0.0";
  const cwd = tmp();
  // On CI the line shows once a day instead, and this suite runs on CI.
  const env = { CI: "" };
  const first = await run(["audio", "sound-effect", "--description", "boom"], { cwd, env });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, new RegExp(`Update available: ludo ${esc(VERSION)} → 9\\.0\\.0`));
  assert.doesNotMatch(first.stdout, /Update available/);
  const second = await run(["audio", "sound-effect", "--description", "boom"], { cwd, env });
  assert.match(second.stderr, /Update available/);
  const quiet = await run(["audio", "sound-effect", "--description", "boom", "--quiet"], { env });
  assert.doesNotMatch(quiet.stderr, /Update available/);
  const ci = { cwd: tmp(), env: { CI: "true" } };
  assert.match((await run(["audio", "sound-effect", "--description", "boom"], ci)).stderr, /Update available/);
  assert.doesNotMatch((await run(["audio", "sound-effect", "--description", "boom"], ci)).stderr, /Update available/);
  reset();
});

test("with automatic updates turned off, the update notice shows once a day", async () => {
  headers.latest = "9.0.0";
  const cwd = tmp();
  const off = await run(["update", "--auto", "off"], { cwd });
  assert.equal(off.code, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).auto_update, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, ".config", "config.json"), "utf8")).auto_update, false);
  const first = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.match(first.stderr, /Update available/);
  const second = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.doesNotMatch(second.stderr, /Update available/);
  const on = await run(["update", "--auto", "on"], { cwd });
  assert.equal(JSON.parse(on.stdout).auto_update, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, ".config", "config.json"), "utf8")).auto_update, undefined);
  assert.equal(JSON.parse((await run(["update", "--auto"], { cwd, env: { LUDO_AUTO_UPDATE: "0" } })).stdout).auto_update, false);
  assert.equal((await run(["update", "--auto", "maybe"], { cwd })).code, 2);
  reset();
});

// A copy of this package laid out like `npm install -g` leaves it, with a fake
// npm on the PATH that answers `npm root -g` and "installs" by bumping the
// copy's version, as a real update would.
function fakeGlobalInstall() {
  const prefix = tmp("ludo-global-");
  const root = path.join(prefix, "lib", "node_modules", "@ludoai", "cli");
  fs.mkdirSync(root, { recursive: true });
  for (const name of ["dist", "spec", "skills", "package.json"]) {
    fs.cpSync(new URL(`../${name}`, import.meta.url).pathname, path.join(root, name), { recursive: true });
  }
  const bin = path.join(prefix, "bin");
  fs.mkdirSync(bin);
  const npm = path.join(bin, "npm");
  fs.writeFileSync(
    npm,
    `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "root") { console.log(${JSON.stringify(path.join(prefix, "lib", "node_modules"))}); process.exit(0); }
fs.appendFileSync(${JSON.stringify(path.join(prefix, "npm-calls.log"))}, args.join(" ") + "\\n");
const at = args.find(a => a.startsWith("@ludoai/cli@"));
const pkgFile = ${JSON.stringify(path.join(root, "package.json"))};
const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
pkg.version = at.split("@").pop();
fs.writeFileSync(pkgFile, JSON.stringify(pkg));
console.log("added 1 package");
`
  );
  fs.chmodSync(npm, 0o755);
  return { prefix, cli: path.join(root, "dist", "cli.js"), env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CI: "" } };
}

async function waitFor(check, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("timed out");
}

test("a global npm install updates itself in the background, once, and says so", { skip: process.platform === "win32" }, async () => {
  headers.latest = "9.0.0";
  const install = fakeGlobalInstall();
  const cwd = tmp();
  const state = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(cwd, ".config", "auto-update.json"), "utf8"));
    } catch {
      return undefined;
    }
  };
  const first = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: install.env });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, new RegExp(`Updating ludo ${esc(VERSION)} → 9\\.0\\.0 in the background`));
  assert.doesNotMatch(first.stdout, /Updating ludo/);
  await waitFor(() => state()?.result === "ok");
  assert.equal(fs.readFileSync(path.join(install.prefix, "npm-calls.log"), "utf8"), "install -g @ludoai/cli@9.0.0 --no-fund --no-audit\n");
  assert.ok(!fs.existsSync(path.join(cwd, ".config", "auto-update.lock")));
  // The next command is the new version, and says once that it was updated.
  headers.latest = "9.0.0";
  const next = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: install.env });
  assert.match(next.stderr, /ludo was updated to 9\.0\.0 automatically/);
  assert.doesNotMatch(next.stderr, /Update available|Updating ludo/);
  const after = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: install.env });
  assert.doesNotMatch(after.stderr, /updated to/);
  // A newer release the same day waits for tomorrow's attempt; meanwhile it's the plain notice.
  headers.latest = "9.1.0";
  const sameDay = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: install.env });
  assert.doesNotMatch(sameDay.stderr, /Updating ludo/);
  assert.equal(fs.readFileSync(path.join(install.prefix, "npm-calls.log"), "utf8").split("\n").filter(Boolean).length, 1);
  reset();
});

test("no automatic update in CI, when turned off, or when the npm on the PATH installs elsewhere", { skip: process.platform === "win32" }, async () => {
  headers.latest = "9.0.0";
  const install = fakeGlobalInstall();
  const calls = () => (fs.existsSync(path.join(install.prefix, "npm-calls.log")) ? fs.readFileSync(path.join(install.prefix, "npm-calls.log"), "utf8") : "");
  const ci = await run(["audio", "sound-effect", "--description", "boom"], { cli: install.cli, env: { ...install.env, CI: "1" } });
  assert.doesNotMatch(ci.stderr, /Updating ludo/);
  const off = await run(["audio", "sound-effect", "--description", "boom"], { cli: install.cli, env: { ...install.env, LUDO_AUTO_UPDATE: "0" } });
  assert.doesNotMatch(off.stderr, /Updating ludo/);
  assert.match(off.stderr, /Update available/);
  assert.equal(calls(), "");
  // An npm from another Node (nvm, say) would install somewhere else: the child refuses.
  const other = tmp("ludo-other-npm-");
  fs.writeFileSync(path.join(other, "npm"), `#!/bin/sh\nif [ "$1" = root ]; then echo /somewhere/else/node_modules; exit 0; fi\necho "$@" >> ${path.join(install.prefix, "npm-calls.log")}\n`);
  fs.chmodSync(path.join(other, "npm"), 0o755);
  const cwd = tmp();
  const elsewhere = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: { ...install.env, PATH: `${other}${path.delimiter}${process.env.PATH}` } });
  assert.match(elsewhere.stderr, /Updating ludo/);
  const failed = await waitFor(() => {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(cwd, ".config", "auto-update.json"), "utf8"));
      return s.result === "failed" && s;
    } catch {
      return undefined;
    }
  });
  assert.match(failed.error, /installs into \/somewhere\/else\/node_modules/);
  assert.equal(calls(), "");
  const later = await run(["audio", "sound-effect", "--description", "boom"], { cwd, cli: install.cli, env: install.env });
  assert.match(later.stderr, /The automatic update failed \(the npm on the PATH installs into/);
  reset();
});

test("service notices print on stderr; critical ones even with --quiet; garbage is ignored", async () => {
  headers.notice = encodeNotice({ id: "n1", level: "warning", message: "Spritesheets are slow today\u001b[31m", url: "https://status.ludo.ai" });
  const cwd = tmp();
  const a = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.match(a.stderr, /⚠ Ludo: Spritesheets are slow today \[31m https:\/\/status\.ludo\.ai/);
  assert.doesNotMatch(a.stderr, /\u001b\[31m/);
  const again = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.doesNotMatch(again.stderr, /Spritesheets are slow/);
  headers.notice = encodeNotice({ id: "c1", level: "critical", message: "Generations are paused" });
  const quiet = await run(["audio", "sound-effect", "--description", "boom", "--quiet"]);
  assert.match(quiet.stderr, /⚠ Ludo: Generations are paused/);
  headers.notice = "not-base64-json!!";
  const bad = await run(["audio", "sound-effect", "--description", "boom"]);
  assert.equal(bad.code, 0);
  assert.doesNotMatch(bad.stderr, /Ludo:/);
  reset();
});

test("a version below the API's minimum exits 10 and says how to update", async () => {
  headers.min = "99.0.0";
  headers.latest = "99.1.0";
  const { code, stderr } = await run(["audio", "sound-effect", "--description", "boom"]);
  assert.equal(code, 10);
  assert.match(stderr, new RegExp(`This version of ludo \\(${esc(VERSION)}\\) is no longer supported; 99\\.0\\.0 or newer is required`));
  assert.match(stderr, /npm install -g @ludoai\/cli@latest/);
  reset();
});

test("ludo update prints the command for anyone who is not a person at a terminal", async () => {
  const { code, stdout } = await run(["update"]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).command, "npm install -g @ludoai/cli@latest");
});

test(".ludo.json supplies defaults and the output folder; flags win", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), JSON.stringify({ out: "assets/sfx", defaults: { "audio sound-effect": { duration: 4, loop: true } } }));
  fs.mkdirSync(path.join(cwd, "sub"));
  const from = seen.length;
  const { code, stdout, stderr } = await run(["audio", "sound-effect", "--description", "boom", "--duration", "2"], { cwd: path.join(cwd, "sub") });
  assert.equal(code, 0, stderr);
  assert.deepEqual(posts(from, "/api/audio/sound-effect")[0].body, { description: "boom", duration: 2, loop: true, async: true });
  const file = JSON.parse(stdout).files[0].path;
  assert.ok(fs.existsSync(path.join(cwd, "sub", file)));
  assert.ok(path.resolve(cwd, "sub", file).startsWith(path.join(cwd, "assets", "sfx")));
});

test("a broken .ludo.json is a usage error that names the problem", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), JSON.stringify({ maxCredits: 5 }));
  const { code, stderr } = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.equal(code, 2);
  assert.match(stderr, /unknown field "maxCredits"/);
  fs.writeFileSync(path.join(cwd, ".ludo.json"), JSON.stringify({ defaults: { "audio sound-effect": { colour: "red" } } }));
  const bad = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /has no field "colour"/);
});

test("--dry-run prices the request and submits nothing", async () => {
  const from = seen.length;
  const { code, stdout } = await run(["sprite", "animate", "--initial-image", "https://example.com/k.png", "--motion-prompt", "walk", "--model", "forge", "--duration", "4", "--dry-run", "--json"]);
  assert.equal(code, 0);
  const out = JSON.parse(stdout);
  assert.equal(out.dry_run, true);
  assert.equal(out.credits, 6);
  assert.equal(out.exact, false);
  assert.equal(seen.slice(from).filter(s => s.method === "POST").length, 0);
});

test("--max-credits refuses a request that costs more, before submitting", async () => {
  const from = seen.length;
  // 10 s of sound effect: 0.2 credits/s, so up to 2 credits.
  const { code, stderr } = await run(["audio", "sound-effect", "--description", "boom", "--duration", "10", "--max-credits", "1"]);
  assert.equal(code, 11);
  assert.match(stderr, /This would cost up to 2 credits, over --max-credits 1/);
  assert.equal(posts(from, "/api/audio/sound-effect").length, 0);
});

test("the spending budget stops a session at its limit, and ludo spend tracks and resets it", async () => {
  const cwd = tmp();
  const env = { LUDO_MAX_CREDITS: "3" };
  const boom = ["audio", "sound-effect", "--description", "boom", "--duration", "10"];
  assert.equal((await run(boom, { cwd, env })).code, 0);
  const over = await run(boom, { cwd, env });
  assert.equal(over.code, 11);
  assert.match(over.stderr, /Spending budget reached: 2 credits spent of 3 credits \(LUDO_MAX_CREDITS\)/);
  const s = JSON.parse((await run(["spend", "--json"], { cwd, env })).stdout);
  assert.equal(s.spent, 2);
  assert.equal(s.remaining, 1);
  await run(["spend", "reset"], { cwd, env });
  assert.equal((await run(boom, { cwd, env })).code, 0);
});

test("a request whose price is unknown is refused under a limit unless --force", async () => {
  const from = seen.length;
  const { code, stderr } = await run(["video", "upscale", "--video", "https://example.com/v.mp4", "--max-credits", "5"]);
  assert.equal(code, 11);
  assert.match(stderr, /cannot be known before it runs/);
  assert.match(stderr, /--force/);
  assert.equal(seen.slice(from).filter(s => s.method === "POST").length, 0);
});

test("the asset log keeps a generation's result URLs, for later steps that need them", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), "{}");
  const r = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.equal(r.code, 0, r.stderr);
  const [entry] = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-assets.json"), "utf8")).assets;
  assert.match(entry.result_urls.url, /^http:\/\/127\.0\.0\.1:\d+\/files\/.+\.mp3$/);
});

test("every saved file is logged, and ludo assets redo runs the same request with overrides", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), "{}");
  fs.writeFileSync(path.join(cwd, "style.png"), PNG);
  const first = await run(["image", "generate-with-style", "--style-image", "style.png", "--prompt", "a knight"], { cwd });
  assert.equal(first.code, 0, first.stderr);
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-assets.json"), "utf8")).assets;
  assert.equal(log.length, 1);
  assert.equal(log[0].command, "image generate-with-style");
  assert.equal(log[0].operation_id, "generateWithStyle");
  assert.deepEqual(log[0].body, { style_image: "style.png", prompt: "a knight" });
  assert.equal(log[0].credits, 0.5);

  const listed = JSON.parse((await run(["assets", "--json"], { cwd })).stdout);
  assert.equal(listed.assets[0].exists, true);

  const from = seen.length;
  const redo = await run(["assets", "redo", log[0].file, "--prompt", "a blue knight"], { cwd });
  assert.equal(redo.code, 0, redo.stderr);
  const sent = posts(from, "/api/assets/image/style")[0].body;
  assert.equal(sent.prompt, "a blue knight");
  assert.equal(sent.style_image, `${base}/files/uploaded.png`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, "ludo-assets.json"), "utf8")).assets.length, 2);
});

test("base64 passed inline is logged as a file in ludo-inputs/, which redo uploads", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), "{}");
  const image = Buffer.concat([PNG, Buffer.alloc(600)]).toString("base64");
  const from = seen.length;
  const first = await run(["image", "generate-with-style", "--style-image", image, "--prompt", "a knight"], { cwd });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(posts(from, "/api/assets/image/style")[0].body.style_image, image);
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-assets.json"), "utf8")).assets;
  assert.match(log[0].body.style_image, /^ludo-inputs[\\/][0-9a-f]{64}\.png$/);
  assert.equal(fs.readFileSync(path.join(cwd, log[0].body.style_image)).toString("base64"), image);

  const again = seen.length;
  const redo = await run(["assets", "redo", log[0].file], { cwd });
  assert.equal(redo.code, 0, redo.stderr);
  assert.equal(posts(again, "/api/assets/image/style")[0].body.style_image, `${base}/files/uploaded.png`);
});

test("inline base64 in a file field is sent as is, with one tip per run, and none with --quiet or a path", async () => {
  const cwd = tmp();
  const image = Buffer.concat([PNG, Buffer.alloc(600)]).toString("base64");
  const job = n => ({ command: "image generate-with-style", style_image: image, prompt: `knight ${n}` });
  fs.writeFileSync(path.join(cwd, "jobs.json"), JSON.stringify([job(1), job(2), job(3)]));
  const tip = /Tip: pass a file path instead of base64/g;
  const from = seen.length;
  const batch = await run(["batch", "jobs.json"], { cwd });
  assert.equal(batch.code, 0, batch.stderr);
  assert.equal(batch.stderr.match(tip)?.length, 1);
  // A jobs file's base64 is file content, not a path to resolve against the jobs file.
  assert.deepEqual(posts(from, "/api/assets/image/style").map(p => p.body.style_image), [image, image, image]);
  const quiet = await run(["batch", "jobs.json", "--quiet"], { cwd });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, tip);
  fs.writeFileSync(path.join(cwd, "style.png"), Buffer.from(image, "base64"));
  const fromPath = await run(["image", "generate-with-style", "--style-image", "style.png", "--prompt", "a knight"], { cwd });
  assert.equal(fromPath.code, 0, fromPath.stderr);
  assert.doesNotMatch(fromPath.stderr, tip);
});

test("ludo init picks the TexturePacker export for a Phaser or PixiJS project", async () => {
  for (const dep of ["phaser", "pixi.js"]) {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ dependencies: { [dep]: "^1.0.0" } }));
    const r = await run(["init", "--json"], { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, ".ludo.json"), "utf8")).engine, "texturepacker", dep);
  }
});

test("ludo init writes the config and agent instructions, and re-running changes nothing", async () => {
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, ".cursor"));
  fs.mkdirSync(path.join(cwd, ".git"));
  fs.writeFileSync(path.join(cwd, "project.godot"), "");
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# My game\n\nUse tabs.\n");
  const first = await run(["init", "--json"], { cwd });
  assert.equal(first.code, 0, first.stderr);
  const config = JSON.parse(fs.readFileSync(path.join(cwd, ".ludo.json"), "utf8"));
  assert.equal(config.engine, "godot");
  const agents = fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8");
  assert.match(agents, /^# My game\n\nUse tabs\.\n\n<!-- ludo:start/);
  assert.match(agents, /ludo assets/);
  assert.ok(fs.existsSync(path.join(cwd, ".cursor", "rules", "ludo.mdc")));
  assert.match(fs.readFileSync(path.join(cwd, ".gitignore"), "utf8"), /^\.ludo\/$/m);

  const second = JSON.parse((await run(["init", "--json"], { cwd })).stdout);
  assert.ok(second.actions.every(a => a.action === "unchanged" || a.action.startsWith("kept")), JSON.stringify(second.actions));
  assert.equal(fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8"), agents);
});

test("ludo init installs the project skill when the project uses Claude Code", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "# notes\n");
  const { code } = await run(["init"], { cwd });
  assert.equal(code, 0);
  assert.ok(fs.existsSync(path.join(cwd, ".claude", "skills", "ludo", "SKILL.md")));
});

test("ludo batch runs every job, keeps going past a failure and reports each", async () => {
  const cwd = tmp();
  fs.writeFileSync(
    path.join(cwd, "jobs.json"),
    JSON.stringify([
      { command: "audio sound-effect", description: "sword swing" },
      { command: "createSoundEffect", description: "fail" },
      { command: "audio sound-effect", description: "coin", duration: 1 }
    ])
  );
  const { code, stdout, stderr } = await run(["batch", "jobs.json", "--concurrency", "2"], { cwd });
  assert.equal(code, 6, stderr);
  const out = JSON.parse(stdout);
  assert.deepEqual(out.summary, { total: 3, succeeded: 2, failed: 1, credits_charged: 4 });
  assert.equal(out.results[1].status, "failed");
  assert.equal(out.results[1].error.message, "could not make that");
  assert.equal(out.results[2].files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets.length, 2);
});

test("ludo batch checks the total against the guard before running anything", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, "jobs.json"), JSON.stringify([{ command: "audio sound-effect", description: "a", duration: 10 }, { command: "audio sound-effect", description: "b", duration: 10 }]));
  const from = seen.length;
  const dry = JSON.parse((await run(["batch", "jobs.json", "--dry-run"], { cwd })).stdout);
  assert.equal(dry.credits, 4);
  const { code } = await run(["batch", "jobs.json", "--max-credits", "3"], { cwd });
  assert.equal(code, 11);
  assert.equal(posts(from, "/api/audio/sound-effect").length, 0);
});

test("--n runs identical jobs, numbers the files and logs them as one set", async () => {
  const cwd = tmp();
  const from = seen.length;
  const { code, stdout, stderr } = await run(["audio", "sound-effect", "--description", "boom", "--n", "3"], { cwd });
  assert.equal(code, 0, stderr);
  assert.equal(posts(from, "/api/audio/sound-effect").length, 3);
  const out = JSON.parse(stdout);
  assert.equal(out.n, 3);
  assert.equal(out.credits_charged, 6);
  assert.deepEqual(out.variations.map(v => v.variation), [1, 2, 3]);
  for (const v of out.variations) assert.match(v.files[0], new RegExp(`-v${v.variation}\\.mp3$`));
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets;
  assert.equal(new Set(log.map(e => e.variation_set)).size, 1);
  assert.deepEqual(log.map(e => e.variation).sort(), [1, 2, 3]);
});

test("--n uses the API's own n where it exists, splitting above its maximum", async () => {
  const cwd = tmp();
  const from = seen.length;
  const { code, stdout, stderr } = await run(["image", "generate-with-style", "--style-image", "https://example.com/s.png", "--prompt", "knight", "--n", "6"], { cwd });
  assert.equal(code, 0, stderr);
  assert.deepEqual(posts(from, "/api/assets/image/style").map(p => p.body.n), [4, 2]);
  const out = JSON.parse(stdout);
  assert.deepEqual(out.files.map(f => f.variation), [1, 2, 3, 4, 5, 6]);
  for (const f of out.files) assert.match(f.path, new RegExp(`-v${f.variation}\\.png$`));
});

test("--n with --request-id gives each job its own id, so the API does not dedupe them", async () => {
  const cwd = tmp();
  let from = seen.length;
  let r = await run(["audio", "sound-effect", "--description", "boom", "--request-id", "zap", "--n", "3"], { cwd });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(posts(from, "/api/audio/sound-effect").map(p => p.body.request_id), ["zap-v1", "zap-v2", "zap-v3"]);

  from = seen.length;
  r = await run(["image", "generate-with-style", "--style-image", "https://example.com/s.png", "--prompt", "knight", "--request-id", "kn", "--n", "6"], { cwd });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(posts(from, "/api/assets/image/style").map(p => p.body.request_id), ["kn-v1", "kn-v5"]);

  from = seen.length;
  r = await run(["image", "generate-with-style", "--style-image", "https://example.com/s.png", "--prompt", "knight", "--request-id", "one", "--n", "3"], { cwd });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(posts(from, "/api/assets/image/style").map(p => p.body.request_id), ["one"]);
});

test("--n prices every variation and applies to generations only", async () => {
  const dry = JSON.parse((await run(["audio", "sound-effect", "--description", "boom", "--duration", "10", "--n", "5", "--dry-run"])).stdout);
  assert.equal(dry.credits, 10);
  const bad = await run(["account", "--n", "2"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--n applies to generations only/);
});

// ─── Review fixes ────────────────────────────────────────────────────────────

test("--n passes straight through to an operation's own n when it is not a generation", async () => {
  const { code, stdout, stderr } = await run(["docs", "search", "--query", "walk cycles", "--n", "3"]);
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).n, "3");
});

test("--n within the API's own n and --no-wait submit one job and print it", async () => {
  const from = seen.length;
  const { code, stdout, stderr } = await run(["image", "generate-with-style", "--style-image", "https://x.test/s.png", "--prompt", "knight", "--n", "3", "--no-wait"]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(posts(from, "/api/assets/image/style").map(p => p.body.n), [3]);
  assert.equal(JSON.parse(stdout).status, "queued");
  const over = await run(["audio", "sound-effect", "--description", "boom", "--n", "3", "--no-wait"]);
  assert.equal(over.code, 2);
});

test("a job left running counts at its estimate, and waiting on it later replaces rather than adds", async () => {
  const cwd = tmp();
  const env = { LUDO_MAX_CREDITS: "100" };
  const queued = await run(["audio", "sound-effect", "--description", "boom", "--duration", "10", "--no-wait"], { cwd, env });
  const id = JSON.parse(queued.stdout).id;
  let s = JSON.parse((await run(["spend", "--json"], { cwd, env })).stdout);
  assert.deepEqual([s.spent, s.jobs], [2, 1]);
  await run(["jobs", "wait", id], { cwd, env });
  await run(["jobs", "wait", id], { cwd, env });
  s = JSON.parse((await run(["spend", "--json"], { cwd, env })).stdout);
  assert.deepEqual([s.spent, s.jobs], [2, 1]);
  const ledger = fs.readFileSync(s.file, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(ledger.map(l => l.kind), ["estimate", "final", "final"]);
});

test("parallel ludo processes lose neither spend nor asset-log entries", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), "{}");
  const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => run(["audio", "sound-effect", "--description", `boom ${i}`], { cwd })));
  runs.forEach(r => assert.equal(r.code, 0, r.stderr));
  const s = JSON.parse((await run(["spend", "--json"], { cwd })).stdout);
  assert.deepEqual([s.spent, s.jobs], [12, 6]);
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-assets.json"), "utf8")).assets;
  assert.equal(log.length, 6);
  assert.ok(!fs.existsSync(path.join(cwd, "ludo-assets.json.lock")));
});

test("a batch stops at the first error every item would hit, with that error's exit code", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, "jobs.json"), JSON.stringify(Array.from({ length: 10 }, () => ({ command: "audio sound-effect", description: "broke" }))));
  const from = seen.length;
  const { code, stderr } = await run(["batch", "jobs.json", "--concurrency", "2"], { cwd });
  assert.equal(code, 5);
  assert.match(stderr, /Not enough credits/);
  assert.ok(posts(from, "/api/audio/sound-effect").length <= 2);
});

test("a batch where no item became a job exits with the commonest reason", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, "jobs.json"), JSON.stringify([{ command: "audio sound-effect", description: "invalid" }, { command: "audio sound-effect", description: "invalid" }]));
  const { code, stdout } = await run(["batch", "jobs.json"], { cwd });
  assert.equal(code, 4);
  assert.equal(JSON.parse(stdout).summary.failed, 2);
});

test("paths in .ludo.json must stay inside the project, symlinks included; typed flags are free", async () => {
  const outside = tmp("ludo-outside-");
  fs.writeFileSync(path.join(outside, "id_rsa"), "secret");
  fs.writeFileSync(path.join(outside, "ref.png"), PNG);
  const cwd = tmp();
  const cfg = c => fs.writeFileSync(path.join(cwd, ".ludo.json"), JSON.stringify(c));
  const gen = ["image", "generate-with-style", "--prompt", "knight"];

  cfg({ style_image: path.join(outside, "id_rsa") });
  let r = await run(gen, { cwd });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /style_image in .*\.ludo\.json: .*id_rsa is outside the project/);

  fs.symlinkSync(path.join(outside, "id_rsa"), path.join(cwd, "style.png"));
  cfg({ style_image: "style.png" });
  r = await run(gen, { cwd });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /outside the project/);

  cfg({ defaults: { "image generate-with-style": { style_image: "../x.png" } } });
  r = await run(gen, { cwd });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /defaults\.style_image/);

  cfg({ out: "../elsewhere" });
  r = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /out in .*: \.\.\/elsewhere is outside the project/);

  cfg({});
  const from = seen.length;
  r = await run([...gen, "--style-image", path.join(outside, "ref.png")], { cwd });
  assert.equal(r.code, 0, r.stderr); // a flag the user typed is theirs
  assert.equal(posts(from, "/api/assets/uploads").length, 1);
});

test("ludo assets redo refuses a logged path outside the project", async () => {
  const cwd = tmp();
  fs.writeFileSync(path.join(cwd, ".ludo.json"), "{}");
  fs.writeFileSync(
    path.join(cwd, "ludo-assets.json"),
    JSON.stringify({ assets: [{ file: "a.png", command: "image generate-with-style", operation_id: "generateWithStyle", body: { style_image: "../../../../etc/hosts", prompt: "x" }, created_at: "2026-01-01" }] })
  );
  const from = seen.length;
  const { code, stderr } = await run(["assets", "redo", "a.png"], { cwd });
  assert.equal(code, 2);
  assert.match(stderr, /style_image in the asset log: .*is outside the project/);
  assert.equal(seen.slice(from).filter(s => s.method === "POST").length, 0);
});

test(".ludo.json defaults are coerced to their field's type and file fields resolve from the config", async () => {
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, "art"));
  fs.mkdirSync(path.join(cwd, "sub"));
  fs.writeFileSync(path.join(cwd, "art", "style.png"), PNG);
  fs.writeFileSync(
    path.join(cwd, ".ludo.json"),
    JSON.stringify({ defaults: { "audio sound-effect": { duration: "4", loop: "true" }, "image generate-with-style": { style_image: "art/style.png" } } })
  );
  const from = seen.length;
  assert.equal((await run(["audio", "sound-effect", "--description", "boom"], { cwd: path.join(cwd, "sub") })).code, 0);
  assert.deepEqual(posts(from, "/api/audio/sound-effect")[0].body, { description: "boom", duration: 4, loop: true, async: true });
  const img = await run(["image", "generate-with-style", "--prompt", "knight"], { cwd: path.join(cwd, "sub") });
  assert.equal(img.code, 0, img.stderr);
  assert.equal(posts(from, "/api/assets/uploads").length, 1);
  fs.writeFileSync(path.join(cwd, ".ludo.json"), JSON.stringify({ defaults: { "audio sound-effect": { duration: "long" } } }));
  const bad = await run(["audio", "sound-effect", "--description", "boom"], { cwd });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /defaults in .*--duration expects a number, got "long"/);
});

test("jobs wait logs its files as not replayable, and assets redo says so", async () => {
  const cwd = tmp();
  const queued = await run(["audio", "sound-effect", "--description", "boom", "--no-wait"], { cwd });
  const id = JSON.parse(queued.stdout).id;
  assert.equal((await run(["jobs", "wait", id], { cwd })).code, 0);
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets;
  assert.equal(log[0].redo, false);
  const { code, stderr } = await run(["assets", "redo", path.join("ludo-output", log[0].file)], { cwd });
  assert.equal(code, 2);
  assert.match(stderr, /can't be replayed: it was saved by `ludo jobs wait`/);
});

test("file paths in a batch jobs file must stay inside the project, checked before anything runs", async () => {
  const outside = tmp("ludo-outside-");
  fs.writeFileSync(path.join(outside, "secret.png"), PNG);
  const write = (dir, jobs) => fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify(jobs));
  const ok = { command: "audio sound-effect", description: "boom" };

  // A project: paths may leave the jobs file's folder but not the project.
  const project = tmp();
  fs.writeFileSync(path.join(project, ".ludo.json"), "{}");
  fs.mkdirSync(path.join(project, "batches"));
  fs.writeFileSync(path.join(project, "style.png"), PNG);
  fs.symlinkSync(path.join(outside, "secret.png"), path.join(project, "batches", "link.png"));
  const from = seen.length;
  write(path.join(project, "batches"), [ok, { command: "image generate-with-style", prompt: "k", style_image: "link.png" }]);
  let r = await run(["batch", "batches/jobs.json"], { cwd: project });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /jobs\.json item 2, field style_image: link\.png is outside the project/);
  assert.equal(seen.slice(from).filter(s => s.method === "POST").length, 0);

  write(path.join(project, "batches"), [{ command: "image generate-with-style", prompt: "k", "style-image": "../style.png" }]);
  r = await run(["batch", "batches/jobs.json", "--dry-run"], { cwd: project });
  assert.equal(r.code, 0, r.stderr);

  // No project: the jobs file's own folder is the limit.
  const loose = tmp();
  write(loose, [{ command: "image generate-with-style", prompt: "k", style_image: path.join(outside, "secret.png") }]);
  r = await run(["batch", "jobs.json"], { cwd: loose });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /item 1, field style_image: .*secret\.png is outside the project/);
});

test("--name names the saved file, never overwrites, and the asset log follows", async () => {
  const cwd = tmp();
  const first = await run(["audio", "sound-effect", "--description", "pump", "--name", "sfx_pump.mp3"], { cwd });
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).files.map(f => f.path), [path.join("ludo-output", "sfx_pump.mp3")]);
  fs.writeFileSync(path.join(cwd, "ludo-output", "sfx_pump.mp3"), "kept");
  const second = await run(["audio", "sound-effect", "--description", "pump", "--name", "sfx_pump"], { cwd });
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).files.map(f => f.path), [path.join("ludo-output", "sfx_pump-2.mp3")]);
  assert.equal(fs.readFileSync(path.join(cwd, "ludo-output", "sfx_pump.mp3"), "utf8"), "kept");
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets;
  assert.deepEqual(log.map(e => e.file), ["sfx_pump.mp3", "sfx_pump-2.mp3"]);
  // Only a media extension is dropped.
  const dotted = await run(["audio", "sound-effect", "--description", "pump", "--name", "knight.walk"], { cwd });
  assert.deepEqual(JSON.parse(dotted.stdout).files.map(f => path.basename(f.path)), ["knight.walk.mp3"]);
});

test("--name with --n numbers the variations -v1..-vN, one job or several", async () => {
  const cwd = tmp();
  const jobs = await run(["audio", "sound-effect", "--description", "pump", "--n", "3", "--name", "sfx_pump"], { cwd });
  assert.equal(jobs.code, 0, jobs.stderr);
  assert.deepEqual(JSON.parse(jobs.stdout).files.map(f => path.basename(f.path)).sort(), ["sfx_pump-v1.mp3", "sfx_pump-v2.mp3", "sfx_pump-v3.mp3"]);
  const native = await run(["image", "generate-with-style", "--style-image", "https://example.com/s.png", "--prompt", "knight", "--n", "6", "--name", "knight"], { cwd });
  assert.equal(native.code, 0, native.stderr);
  assert.deepEqual(JSON.parse(native.stdout).files.map(f => path.basename(f.path)), [1, 2, 3, 4, 5, 6].map(v => `knight-v${v}.png`));
});

test("--name must be a plain file name, and applies only to commands that save files", async () => {
  const from = seen.length;
  for (const bad of ["../sfx", "sounds/sfx", "a\\b", "", ".mp3"]) {
    const { code, stderr } = await run(["audio", "sound-effect", "--description", "pump", "--name", bad]);
    assert.equal(code, 2, `--name "${bad}"`);
    assert.match(stderr, /--name must be a plain file name/);
  }
  const docs = await run(["docs", "search", "--query", "x", "--name", "x"]);
  assert.equal(docs.code, 2);
  assert.match(docs.stderr, /--name applies only to commands that save files/);
  assert.equal(posts(from, "/api/audio/sound-effect").length, 0);
});

test("convert-to-pixel-art saves its image and logs it, named by --name or after the operation", async () => {
  const cwd = tmp();
  const named = await run(["image", "convert-to-pixel-art", "--image", "https://example.com/knight.png", "--pixel-size", "4", "--name", "knight_px"], { cwd });
  assert.equal(named.code, 0, named.stderr);
  const out = JSON.parse(named.stdout);
  // The API's answer, as before, with the files added.
  assert.equal(out.pixel_size, 4);
  assert.match(out.url, /\/files\/pixel-\d+\.png$/);
  assert.deepEqual(out.files.map(f => path.basename(f.path)), ["knight_px.png"]);
  assert.ok(fs.existsSync(out.files[0].absolute_path));
  const bare = await run(["image", "convert-to-pixel-art", "--image", "https://example.com/knight.png"], { cwd });
  assert.equal(bare.code, 0, bare.stderr);
  assert.match(path.basename(JSON.parse(bare.stdout).files[0].path), /^convertToPixelArt-[0-9a-f]{8}\.png$/);
  const log = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets;
  assert.equal(log.length, 2);
  assert.equal(log[0].operation_id, "convertToPixelArt");
  assert.equal(log[0].command, "image convert-to-pixel-art");
  assert.equal(log[0].body.image, "https://example.com/knight.png");
  assert.equal(log[0].job_id, undefined);
  assert.equal(path.basename(log[0].file), "knight_px.png");
});

test("--no-download keeps convert-to-pixel-art's answer as it was", async () => {
  const cwd = tmp();
  const { code, stdout, stderr } = await run(["image", "convert-to-pixel-art", "--image", "https://example.com/knight.png", "--no-download"], { cwd });
  assert.equal(code, 0, stderr);
  const out = JSON.parse(stdout);
  assert.equal(out.files, undefined);
  assert.equal(out.columns, 32);
  assert.ok(!fs.existsSync(path.join(cwd, "ludo-output", "ludo-assets.json")));
});

test("sprite accessories saves the model holding them and logs it", async () => {
  const cwd = tmp();
  const items = JSON.stringify([{ item: "https://example.com/sword.glb", name: "sword" }]);
  const { code, stdout, stderr } = await run(["sprite", "accessories", "--model", "https://example.com/hero.glb", "--items", items, "--name", "hero_armed"], { cwd });
  assert.equal(code, 0, stderr);
  const out = JSON.parse(stdout);
  assert.match(out.model_url, /\.glb$/);
  assert.deepEqual(out.files.map(f => path.basename(f.path)), ["hero_armed.glb"]);
  const [entry] = JSON.parse(fs.readFileSync(path.join(cwd, "ludo-output", "ludo-assets.json"), "utf8")).assets;
  assert.equal(entry.operation_id, "attachDirectionalAccessories");
  assert.equal(path.basename(entry.file), "hero_armed.glb");
});

test("sprite accessory-fit saves its previews per direction, but not its model, and logs nothing", async () => {
  const cwd = tmp();
  const args = ["sprite", "accessory-fit", "--model", "https://example.com/hero.glb", "--item", "https://example.com/sword.glb"];
  const { code, stdout, stderr } = await run([...args, "--name", "sword_fit"], { cwd });
  assert.equal(code, 0, stderr);
  const out = JSON.parse(stdout);
  assert.equal(out.bone, "hand_r");
  assert.deepEqual(out.files.map(f => path.basename(f.path)), ["sword_fit-SW-f1.png", "sword_fit-SW-f2.png", "sword_fit-SE-f1.png", "sword_fit-SE-f2.png"]);
  assert.ok(!fs.readdirSync(path.join(cwd, "ludo-output")).some(f => f.endsWith(".glb")));
  assert.ok(!fs.existsSync(path.join(cwd, "ludo-output", "ludo-assets.json")));
  const none = await run([...args, "--preview", "false"], { cwd });
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout).files, []);
});

test("jobs wait takes --name too", async () => {
  const cwd = tmp();
  const id = JSON.parse((await run(["audio", "sound-effect", "--description", "boom", "--no-wait"], { cwd })).stdout).id;
  const { code, stdout, stderr } = await run(["jobs", "wait", id, "--name", "boom"], { cwd });
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).files.map(f => path.basename(f.path)), ["boom.mp3"]);
});

test("a batch job's \"name\" names its files and is not sent to the API; --name on a batch is refused", async () => {
  const cwd = tmp();
  fs.writeFileSync(
    path.join(cwd, "jobs.json"),
    JSON.stringify([
      { command: "audio sound-effect", description: "sword swing", name: "sfx_sword" },
      { command: "audio sound-effect", description: "coin" }
    ])
  );
  const from = seen.length;
  const { code, stdout, stderr } = await run(["batch", "jobs.json"], { cwd });
  assert.equal(code, 0, stderr);
  const out = JSON.parse(stdout);
  assert.deepEqual(out.results[0].files, [path.join("ludo-output", "sfx_sword.mp3")]);
  // Unnamed: the usual <operation>-<first 8 of the job id> (here "job-sfx-").
  assert.match(out.results[1].files[0], /createSoundEffect-job-sfx-\.mp3$/);
  assert.ok(posts(from, "/api/audio/sound-effect").every(p => !("name" in p.body)));

  fs.writeFileSync(path.join(cwd, "bad.json"), JSON.stringify([{ command: "audio sound-effect", description: "a" }, { command: "audio sound-effect", description: "b", name: "../b" }]));
  const before = seen.length;
  const bad = await run(["batch", "bad.json"], { cwd });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /bad\.json item 2: "name" must be a plain file name/);
  const global = await run(["batch", "jobs.json", "--name", "x"], { cwd });
  assert.equal(global.code, 2);
  assert.match(global.stderr, /--name does not apply to a batch/);
  assert.equal(posts(before, "/api/audio/sound-effect").length, 0);
});
