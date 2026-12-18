import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { buildCommands } from "../dist/commands.js";
import { estimatePrice, modelLabels, parseModelRates } from "../dist/pricing.js";
import { compareVersions, decodeNotice, pendingLines } from "../dist/notices.js";
import { autoUpdateEnabled, globalNodeModules, updateDue } from "../dist/auto-update.js";
import { readSpend, recordEstimate, recordFinal, resetSpend, spendFile, totalOf } from "../dist/budget.js";
import { validateConfig } from "../dist/project.js";
import { upsertSection } from "../dist/workspace.js";
import { parsePick } from "../dist/generate.js";
import { extractInlineFiles, freePath } from "../dist/jobs.js";
import { fileBaseName } from "../dist/args.js";
import { topUpLines } from "../dist/pricing-guide.js";
import os from "node:os";
import path from "node:path";
import { appendAssets, readAssets, updateAssets } from "../dist/assets.js";

const spec = JSON.parse(fs.readFileSync(new URL("../spec/openapi.json", import.meta.url), "utf8"));
const byId = id => buildCommands(spec).find(c => c.operationId === id);

test("versions compare numerically, pre-releases before releases, garbage as equal", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("latest", "1.0.0"), 0);
});

test("notices decode from base64url JSON and lose control characters", () => {
  const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.deepEqual(decodeNotice(enc({ id: "a", level: "critical", message: "Down\u001b[2J", url: "https://x.y" })), {
    id: "a",
    level: "critical",
    message: "Down [2J",
    url: "https://x.y"
  });
  assert.equal(decodeNotice(enc({ id: "b", message: "hi", url: "javascript:alert(1)" })).url, undefined);
  assert.equal(decodeNotice(enc({ id: "c", level: "loud", message: "hi" })).level, "info");
  assert.equal(decodeNotice("%%%"), undefined);
  assert.equal(decodeNotice(enc({ id: "d" })), undefined);
});

test("notices repeat every six hours, critical ones every run, updates once a day", () => {
  const now = 1_000_000_000_000;
  const found = { latest: "9.9.9", notices: [{ id: "w", level: "warning", message: "slow" }, { id: "c", level: "critical", message: "down" }] };
  const first = pendingLines({}, now, false, found);
  assert.equal(first.lines.length, 3);
  const soon = pendingLines(first.state, now + 60_000, false, found);
  assert.deepEqual(soon.lines, ["⚠ Ludo: down"]);
  const later = pendingLines(first.state, now + 7 * 3600_000, false, found);
  assert.equal(later.lines.length, 2);
  assert.deepEqual(pendingLines({}, now, true, found).lines, ["⚠ Ludo: down"]);
});

test("update lines: a background update says so, agents get the notice every run, a failure says why", () => {
  const now = 1_000_000_000_000;
  const at = (update, state = {}) => pendingLines(state, now, false, { latest: "9.9.9", notices: [], update }).lines;
  assert.match(at({ started: true })[0], /^Updating ludo .* → 9\.9\.9 in the background; .*ludo update --auto off$/);
  const shown = { update_notice_at: now - 60_000 };
  assert.deepEqual(at({}, shown), []);
  assert.match(at({ everyRun: true }, shown)[0], /^Update available: /);
  assert.match(at({ everyRun: true, failed: "npm install exited with 1" }, shown)[0], /The automatic update failed \(npm install exited with 1\); update with: npm install -g @ludoai\/cli@latest/);
  assert.deepEqual(pendingLines({}, now, false, { notices: [], update: { updated: "9.9.9" } }).lines, ["ludo was updated to 9.9.9 automatically."]);
  assert.deepEqual(pendingLines({}, now, true, { latest: "9.9.9", notices: [], update: { started: true, updated: "1.0.0" } }).lines, []);
});

test("automatic updates: on unless turned off, the env var wins, once a day per attempt", () => {
  assert.equal(autoUpdateEnabled({}, {}), true);
  assert.equal(autoUpdateEnabled({}, { auto_update: false }), false);
  assert.equal(autoUpdateEnabled({ LUDO_AUTO_UPDATE: "0" }, {}), false);
  assert.equal(autoUpdateEnabled({ LUDO_AUTO_UPDATE: "off" }, {}), false);
  assert.equal(autoUpdateEnabled({ LUDO_AUTO_UPDATE: "1" }, { auto_update: false }), true);
  const now = 1_000_000_000_000;
  assert.equal(updateDue({}, "1.2.4", "1.2.3", now), true);
  assert.equal(updateDue({}, "1.2.3", "1.2.3", now), false);
  assert.equal(updateDue({}, "1.2.2", "1.2.3", now), false);
  assert.equal(updateDue({}, "1.3.0-beta.1", "1.2.3", now), false);
  assert.equal(updateDue({}, undefined, "1.2.3", now), false);
  assert.equal(updateDue({ attempted_at: now - 3600_000 }, "1.2.4", "1.2.3", now), false);
  assert.equal(updateDue({ attempted_at: now - 25 * 3600_000 }, "1.2.4", "1.2.3", now), true);
});

test("automatic updates only for a writable global npm install", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-layout-"));
  const make = (...parts) => {
    const dir = path.join(base, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const global = make("prefix", "lib", "node_modules", "@ludoai", "cli");
  assert.equal(globalNodeModules(global), path.join(base, "prefix", "lib", "node_modules"));
  // A project's dependency: package.json beside node_modules.
  const project = make("game", "node_modules", "@ludoai", "cli");
  fs.writeFileSync(path.join(base, "game", "package.json"), "{}");
  assert.equal(globalNodeModules(project), undefined);
  // npx's cache.
  assert.equal(globalNodeModules(make("npm-cache", "_npx", "abc123", "node_modules", "@ludoai", "cli")), undefined);
  // A git checkout or any other layout.
  assert.equal(globalNodeModules(make("src", "ludo-cli")), undefined);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = make("system", "lib", "node_modules", "@ludoai", "cli");
    fs.chmodSync(path.join(base, "system", "lib", "node_modules"), 0o555);
    assert.equal(globalNodeModules(locked), undefined);
    fs.chmodSync(path.join(base, "system", "lib", "node_modules"), 0o755);
  }
});

test("model price tables parse into rates, minimums and durations", () => {
  const rates = parseModelRates(byId("animateSprite").creditDetail);
  const hydra = rates.find(r => r.id === "hydra");
  assert.deepEqual(hydra, { id: "hydra", rate: 3, minimum: 9, shortest: 3, longest: 5 });
  // Current models bill rate x seconds; only legacy ones keep a minimum.
  assert.equal(rates.find(r => r.id === "forge").minimum, 0);
  assert.equal(rates.find(r => r.id === "eagle").minimum, 4);
  assert.ok(rates.some(r => r.id === "eagle-audio"));
});

test("model labels map to their ids, and a flat-priced model costs its flat price", () => {
  const animate = byId("animateSprite");
  const labels = modelLabels(animate.fields.find(f => f.name === "model").description);
  assert.equal(labels.get("Griffin"), "griffin-hd");
  assert.equal(labels.get("Hydra+"), "hydra-plus");
  const rates = parseModelRates(animate.creditDetail, labels);
  assert.deepEqual(rates.find(r => r.id === "griffin-hd"), { id: "griffin-hd", rate: 0, minimum: 0, shortest: 0, longest: 0, flat: 10 });
  assert.equal(rates.find(r => r.id === "hydra-plus").rate, 4);
  for (const id of ["animateSprite", "animateSpriteKeyframes"]) {
    assert.deepEqual(estimatePrice(byId(id), { model: "griffin-hd", duration: 5 }), { credits: 10, exact: true }, id);
  }
  // Griffin edits cost 1.5x its generations (Dec 2026).
  assert.deepEqual(estimatePrice(byId("editSpritesheet"), { model: "griffin-hd", duration: 5 }), { credits: 15, exact: true });
  assert.equal(estimatePrice(animate, { model: "hydra-plus", duration: 5 }).credits, 20);
  // An unlisted model still falls back to the dearest, flat prices included.
  assert.equal(estimatePrice(animate, { model: "titan", duration: 3 }).credits, 12);
});

test("estimates follow the published prices", () => {
  assert.deepEqual(estimatePrice(byId("createImage"), { n: 3 }), { credits: 1.5, exact: true });
  const editImage = { fields: [], creditDetail: "This endpoint consumes 0.5 credits per result; 1 credit per result with a mask" };
  assert.equal(estimatePrice(editImage, { n: 2 }).credits, 1);
  assert.equal(estimatePrice(editImage, { n: 2, mask: "./mask.png" }).credits, 2);
  assert.equal(estimatePrice(byId("createMusic"), { duration: 120 }).credits, 2); // 1 credit per minute
  assert.equal(estimatePrice(byId("createMusic"), {}).credits, 5); // automatic: the 300 s limit
  // create3DModel: per model, plus the rig credit as an upper bound.
  const create3D = byId("create3DModel");
  assert.deepEqual(estimatePrice(create3D, {}), { credits: 4, exact: true });
  assert.deepEqual(estimatePrice(create3D, { model: "hero" }), { credits: 15, exact: true });
  const heroRig = estimatePrice(create3D, { model: "hero", rig: true });
  assert.equal(heroRig.credits, 16);
  assert.equal(heroRig.exact, false);
  assert.equal(estimatePrice(create3D, { rig: true }).credits, 5);
  assert.equal(estimatePrice(create3D, { model: "titan" }).credits, 15); // unlisted: dearest
  // Directional renders: per direction, default one (["SW"]). They returned
  // credits null in a dry run before (triage 6af1c05c).
  assert.deepEqual(estimatePrice(byId("createDirectionalStills"), {}), { credits: 0.5, exact: true });
  assert.equal(estimatePrice(byId("createDirectionalStills"), { directions: ["S", "SW", "W", "NW", "N", "NE", "E", "SE"] }).credits, 4);
  assert.equal(estimatePrice(byId("createDirectionalSprites"), { directions: ["S", "N"] }).credits, 2);
  assert.equal(estimatePrice(byId("animateSprite"), { model: "forge", duration: 4 }).credits, 6);
  assert.equal(estimatePrice(byId("animateSprite"), { model: "forge", duration: 1 }).credits, 1.5);
  assert.equal(estimatePrice(byId("animateSprite"), { model: "eagle", duration: 1 }).credits, 4); // legacy minimum charge
  assert.equal(estimatePrice(byId("createVideo"), { model: "griffin-hd", duration: 2 }).credits, 10); // shortest duration
  // Fixes bill the source sheet's length, whatever duration is asked for.
  assert.deepEqual(estimatePrice(byId("editSpritesheet"), { edit_mode: "outpaint", duration: 3 }), { credits: 5, exact: false, note: "at most, for the source's length" });
  // Improve is flat too, not hydra's 3/s, and the model sent is ignored.
  assert.equal(estimatePrice(byId("editSpritesheet"), { edit_mode: "improve", model: "forge" }).credits, 5);
  assert.equal(estimatePrice(byId("editSpritesheet"), { edit_mode: "prompt", model: "hydra", duration: 4 }).credits, 12);
  assert.equal(estimatePrice(byId("upscaleVideo"), {}).credits, undefined);
});

// Audio priced per second or per character (Dec 2026), as the server's
// regenerated spec words it (prometheus-server public-swagger-audio-pricing).
test("audio is estimated from its rate, held for its duration, text or limit", () => {
  const audio = (operationId, detail) => ({ operationId, fields: [], creditDetail: detail });
  const sfx = audio("createSoundEffect", "This endpoint consumes 4 credits per call at most, for the 20-second limit: 0.2 credits per second of audio generated, at least 1 credit, rounded to 0.1 credits. A call is held for its duration, or for the limit when duration is 0 (automatic). What is not generated is refunded when the call finishes.");
  const music = audio("createMusic", "This endpoint consumes 5 credits per call at most, for the 300-second limit: 1 credit per minute of audio generated, at least 1 credit, rounded to 0.1 credits. A call is held for its duration, or for the limit when duration is 0 (automatic). What is not generated is refunded when the call finishes.");
  const remix = audio("createAudioTransform", "This endpoint consumes 5 credits per call at most, for the 300-second limit: 1 credit per minute of audio generated, at least 1 credit, rounded to 0.1 credits. A remix is as long as its sample: it is held for the sample's length when the sample is one of your generations, else for the limit. What is not generated is refunded when the call finishes.");
  const extend = audio("createAudioExtend", "This endpoint consumes 5 credits per call at most, for the 300-second limit: 1 credit per minute of audio generated, at least 1 credit, rounded to 0.1 credits. Only the part added to the sample is charged: duration is the total length, the sample included, so a call is held for that total (the limit when duration is 0) minus the sample's length when the sample is one of your generations. What is not generated is refunded when the call finishes.");
  const speech = audio("createSpeech", "This endpoint consumes 10 credits per call at most, for the 1,000-character limit: 10 credits per 1,000 characters of text, at least 0.5 credits, rounded to 0.1 credits. A call is held for the length of its text. What is not generated is refunded when the call finishes.");

  assert.equal(estimatePrice(sfx, { duration: 7.5 }).credits, 1.5);
  assert.equal(estimatePrice(sfx, { duration: 2 }).credits, 1); // the minimum
  assert.equal(estimatePrice(sfx, { duration: 0 }).credits, 4); // auto: the limit
  assert.equal(estimatePrice(sfx, {}).credits, 4);
  assert.equal(estimatePrice(sfx, { duration: 60 }).credits, 4); // capped at the limit
  assert.equal(estimatePrice(music, { duration: 150 }).credits, 2.5);
  assert.equal(estimatePrice(music, {}).credits, 5);
  assert.equal(estimatePrice(remix, { duration: 30 }).credits, 5); // as long as the sample
  assert.equal(estimatePrice(extend, { duration: 90 }).credits, 1.5);
  assert.match(estimatePrice(extend, { duration: 90 }).note, /part added/);
  assert.equal(estimatePrice(speech, { text: "x".repeat(120) }).credits, 1.2);
  assert.equal(estimatePrice(speech, { text: "Hi" }).credits, 0.5);
  assert.equal(estimatePrice(speech, {}).credits, 10);
  for (const command of [sfx, music, remix, extend, speech]) {
    assert.equal(estimatePrice(command, {}).exact, false, command.operationId);
  }
  // A budget can hold every audio call: none is unknown.
  assert.equal(totalOf([estimatePrice(sfx, {}), estimatePrice(speech, { text: "Hi" })]).credits, 4.5);
  // The flat prices of the specs before stay as they were.
  assert.deepEqual(estimatePrice(audio("createMusic", "This endpoint consumes 2 credits per call"), {}), { credits: 2, exact: true });
});

test("a total is unknown when any part is", () => {
  assert.deepEqual(totalOf([{ credits: 2, exact: true }, { credits: 1.5, exact: true }]), { credits: 3.5, exact: true, note: undefined });
  assert.equal(totalOf([{ credits: 2, exact: true }, { exact: false, note: "?" }]).credits, undefined);
});

test("an unwritable spend ledger warns once instead of failing the command", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-ro-"));
  fs.chmodSync(root, 0o500);
  t.after(() => {
    fs.chmodSync(root, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const project = { root, file: path.join(root, ".ludo.json"), config: {} };
  const written = [];
  t.mock.method(process.stderr, "write", msg => written.push(String(msg)) || true);
  assert.doesNotThrow(() => recordEstimate(project, "job-1", 2));
  assert.doesNotThrow(() => recordFinal(project, { id: "job-1", status: "succeeded", credits_charged: 1.5 }));
  assert.equal(written.filter(m => m.includes("could not record spending")).length, 1);
});

// LUDO-CLI-M: `ludo spend` created the state folder just to read the ledger,
// and crashed with ENOENT when it could not (Windows, 0.4.4).
test("reading the spend ledger creates nothing and needs no folder", () => {
  const root = path.join(os.tmpdir(), `ludo-missing-${process.pid}-${Date.now()}`, "nested");
  const project = { root, file: path.join(root, ".ludo.json"), config: {} };
  assert.equal(readSpend(project).spent, 0);
  assert.ok(spendFile(project).endsWith("spend.jsonl"));
  assert.equal(fs.existsSync(root), false);
});

test("a spend reset that cannot write is a CLI error naming the file", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-ro-"));
  fs.chmodSync(root, 0o500);
  t.after(() => {
    fs.chmodSync(root, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const project = { root, file: path.join(root, ".ludo.json"), config: {} };
  assert.throws(() => resetSpend(project), err => err.exitCode === 1 && /Could not reset the spending tally/.test(err.message));
});

test("config validation names unknown fields and bad values", () => {
  assert.throws(() => validateConfig({ output: "x" }, ".ludo.json"), /unknown field "output"/);
  assert.throws(() => validateConfig({ engine: "gamemaker" }, ".ludo.json"), /"engine" supports: godot, texturepacker, unity/);
  assert.throws(() => validateConfig({ image_format: "jpg" }, ".ludo.json"), /"image_format" takes: png, webp, both/);
  assert.equal(validateConfig({ image_format: "png" }, ".ludo.json").image_format, "png");
  assert.throws(() => validateConfig({ max_credits: -1 }, ".ludo.json"), /max_credits/);
  assert.throws(() => validateConfig({ defaults: { "image create": 3 } }, ".ludo.json"), /must be an object/);
  assert.deepEqual(validateConfig({ out: "a", max_credits: 0 }, ".ludo.json"), { out: "a", max_credits: 0 });
});

test("the managed AGENTS.md section is appended once and replaced in place", () => {
  const once = upsertSection("# Game\n", "v1");
  assert.match(once, /^# Game\n\n<!-- ludo:start[^\n]*-->\nv1\n<!-- ludo:end -->\n$/);
  const twice = upsertSection(once + "\nMore notes\n", "v2");
  assert.match(twice, /\nv2\n<!-- ludo:end -->\n\nMore notes\n$/);
  assert.doesNotMatch(twice, /v1/);
});

test("variation picks accept numbers, lists, ranges and all", () => {
  assert.deepEqual(parsePick("2", [1, 2, 3]), [2]);
  assert.deepEqual(parsePick("v1, 3", [1, 2, 3]), [1, 3]);
  assert.deepEqual(parsePick("1-2", [1, 2, 3]), [1, 2]);
  assert.deepEqual(parsePick("", [1, 2, 3]), [1, 2, 3]);
  assert.deepEqual(parsePick("all", [1, 3]), [1, 3]);
  assert.equal(parsePick("best", [1, 2]), undefined);
});

test("the asset log replaces an entry for the same job and file, and takes over a stale lock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-log-"));
  const log = path.join(dir, "ludo-assets.json");
  const entry = (credits, file = "a.png") => ({ file, command: "c", operation_id: "o", body: {}, job_id: "j1", credits, created_at: "t" });
  appendAssets(log, [entry(1), entry(1, "b.png")]);
  fs.writeFileSync(`${log}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${log}.lock`, old, old);
  appendAssets(log, [entry(2)]);
  const entries = readAssets(log);
  assert.deepEqual(entries.map(e => [e.file, e.credits]), [["b.png", 1], ["a.png", 2]]);
  assert.ok(!fs.existsSync(`${log}.lock`));
});

test("the asset log keeps top-level keys of its own through appends and updates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-log-"));
  const log = path.join(dir, "ludo-assets.json");
  const entry = file => ({ file, command: "c", operation_id: "o", body: {}, job_id: file, created_at: "t" });
  const failed = [{ job_id: "abc", reason: "timeout" }];
  fs.writeFileSync(log, JSON.stringify({ project: "demo", assets: [entry("a.png")], failed_jobs: failed }));
  appendAssets(log, [entry("b.png")]);
  updateAssets(log, entries => entries.map(e => (e.file === "a.png" ? { ...e, discarded: true } : e)));
  const stored = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.deepEqual(Object.keys(stored), ["project", "assets", "failed_jobs"]);
  assert.equal(stored.project, "demo");
  assert.deepEqual(stored.failed_jobs, failed);
  assert.deepEqual(stored.assets.map(e => [e.file, !!e.discarded]), [["a.png", true], ["b.png", false]]);
});

test("the asset log is written as before when it holds only its entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-log-"));
  const log = path.join(dir, "ludo-assets.json");
  const entry = file => ({ file, command: "c", operation_id: "o", body: {}, job_id: file, created_at: "t" });
  appendAssets(log, [entry("a.png")]);
  appendAssets(log, [entry("b.png")]);
  assert.equal(fs.readFileSync(log, "utf8"), JSON.stringify({ assets: [entry("a.png"), entry("b.png")] }, null, 2) + "\n");
});

test("the asset log refuses to overwrite a file of another shape, and reads it as empty", () => {
  const entry = { file: "a.png", command: "c", operation_id: "o", body: {}, job_id: "j", created_at: "t" };
  for (const text of ["[]", "null", "3", '"x"', '{"assets": {}}', '{"assets": "a.png"}']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-log-"));
    const log = path.join(dir, "ludo-assets.json");
    fs.writeFileSync(log, text);
    assert.deepEqual(readAssets(log), [], text);
    assert.throws(() => appendAssets(log, [entry]), /must be a JSON object whose "assets" is a list/, text);
    assert.throws(() => updateAssets(log, e => e), /must be a JSON object/, text);
    assert.equal(fs.readFileSync(log, "utf8"), text, text);
    assert.ok(!fs.existsSync(`${log}.lock`), text);
  }
});

test("the asset log keeps inline base64 once in ludo-inputs/, also for entries an older CLI wrote", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-log-"));
  const log = path.join(dir, "ludo-assets.json");
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(600, 7)]);
  const webp = Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"), Buffer.alloc(600, 9)]);
  const dataUri = `data:image/png;base64,${png.toString("base64")}`;
  const text = "A".repeat(800); // base64 alphabet, but no file type in its bytes
  const entry = (file, body) => ({ file, command: "c", operation_id: "o", body, job_id: file, created_at: "t" });
  // An older CLI's log: the same image inlined in every entry.
  fs.writeFileSync(log, JSON.stringify({ assets: [entry("old-1.png", { initial_image: dataUri }), entry("old-2.png", { initial_image: dataUri })] }));
  appendAssets(log, [
    entry("new.png", { initial_image: png.toString("base64"), references: [webp.toString("base64"), "ref.png"], motion_prompt: "walk", note: text })
  ]);
  const entries = readAssets(log);
  const hash = b => crypto.createHash("sha256").update(b).digest("hex");
  const pngPath = path.join("ludo-inputs", `${hash(png)}.png`);
  const webpPath = path.join("ludo-inputs", `${hash(webp)}.webp`);
  assert.deepEqual(entries.map(e => e.body.initial_image), [pngPath, pngPath, pngPath]);
  assert.deepEqual(entries[2].body.references, [webpPath, "ref.png"]);
  assert.equal(entries[2].body.motion_prompt, "walk");
  assert.equal(entries[2].body.note, text);
  assert.deepEqual(fs.readFileSync(path.join(dir, pngPath)), png);
  assert.deepEqual(fs.readFileSync(path.join(dir, webpPath)), webp);
  assert.deepEqual(fs.readdirSync(path.join(dir, "ludo-inputs")).sort(), [".gitignore", `${hash(png)}.png`, `${hash(webp)}.webp`].sort());
  assert.equal(fs.readFileSync(path.join(dir, "ludo-inputs", ".gitignore"), "utf8"), "*\n");
  assert.ok(fs.statSync(log).size < 2000);
});

test("saved files never overwrite: taken names get -2, -3; a WebP needs its PNG twin free", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-free-"));
  assert.equal(freePath(dir, "sfx", ".mp3"), path.join(dir, "sfx.mp3"));
  fs.writeFileSync(path.join(dir, "sfx.mp3"), "");
  fs.writeFileSync(path.join(dir, "sfx-2.mp3"), "");
  assert.equal(freePath(dir, "sfx", ".mp3"), path.join(dir, "sfx-3.mp3"));
  fs.writeFileSync(path.join(dir, "hero.png"), "");
  assert.equal(freePath(dir, "hero", ".webp"), path.join(dir, "hero-2.webp"));
  // Inline (base64) results follow the same rule.
  fs.writeFileSync(path.join(dir, "boom-audio.mp3"), "old");
  const { files } = extractInlineFiles({ audio_b64: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(80, 1)]).toString("base64") }, { dir, prefix: "boom" });
  assert.equal(files[0].path, path.join(dir, "boom-audio-2.mp3"));
  assert.equal(fs.readFileSync(path.join(dir, "boom-audio.mp3"), "utf8"), "old");
});

test("fileBaseName drops a media extension and refuses folders", () => {
  assert.equal(fileBaseName("sfx_pump.mp3", "--name"), "sfx_pump");
  assert.equal(fileBaseName("hero.PNG", "--name"), "hero");
  assert.equal(fileBaseName("knight.walk", "--name"), "knight.walk");
  for (const bad of ["a/b", "a\\b", "..", "../x", "", "  ", ".webp"]) assert.throws(() => fileBaseName(bad, "--name"), /plain file name/, bad);
});

test("pricing lists what extra credits cost on each plan", () => {
  const top = {
    min_credits: 250,
    max_credits: 17000,
    eligible: "any active paid plan",
    brackets: [{ credits: 250, cents: 1500 }, { credits: 1000, cents: 6000 }],
    tiers: [
      { name: "Indie", cents_per_credit: 6, brackets: [{ credits: 250, cents: 1500 }, { credits: 1000, cents: 6000 }] },
      { name: "Pro", cents_per_credit: 3.5, brackets: [{ credits: 250, cents: 875 }, { credits: 1000, cents: 3500 }] }
    ]
  };
  assert.deepEqual(topUpLines(top, "usd"), [
    "Extra credits (any active paid plan): 250 to 17,000 at a time, priced by plan:",
    "  Indie (from 6¢ a credit): 250 for $15, 1,000 for $60",
    "  Pro (from 3.5¢ a credit): 250 for $8.75, 1,000 for $35",
    ""
  ]);
  // A server from before per-plan prices sends one table.
  const { tiers, ...old } = top;
  assert.deepEqual(topUpLines(old, "usd"), ["Extra credits (any active paid plan): 250 to 17,000 at a time; 250 for $15, 1,000 for $60.", ""]);
  assert.deepEqual(topUpLines(undefined, "usd"), []);
});
