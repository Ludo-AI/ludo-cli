import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Api, isQueueFull, uploadFile } from "./api.js";
import { appendAssets, logFile, readAssets, relativizeBody, updateAssets, type AssetEntry } from "./assets.js";
import { checkBudget, recordEstimate, recordFinal, totalOf } from "./budget.js";
import type { Globals, Parsed } from "./args.js";
import { resolveFlags } from "./args.js";
import { SAVED_ANSWERS, savesFiles, type Command } from "./commands.js";
import { resolveApiKey, resolveApiUrl } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import { collectUrls, downloadAll, extractInlineFiles, freePath, JobWatcher, sleep, TERMINAL, waitForJob, type Earlier, type SavedFile } from "./jobs.js";
import { accountSummary, isAgent } from "./login.js";
import { estimatePrice, formatCredits, type Price } from "./pricing.js";
import { defaultsFor, projectPath, type Project } from "./project.js";
import { AUDIO_EXT, copyText, IMAGE_EXT, openFile, playAudio } from "./tty/actions.js";
import { creditsBar, nextStep, spinner } from "./tty/flair.js";
import { ENGINE_FILE, writeEngineFile } from "./tty/engines.js";
import { convertToPng, loadImage } from "./tty/image.js";
import { encodePsd, type PsdLayer } from "./toolbox/psd.js";
import { isInlineFile } from "./inline.js";
import { exitNow } from "./shutdown.js";
import { noteJob } from "./telemetry.js";
import { canShowImages, gridFromResult, previewFile, previewSkipped, stampGrid } from "./tty/preview.js";
import { visuals, type Visuals } from "./tty/visuals.js";

// Running generations: one request, N variations of one request, or a batch
// of different requests. All three go through the same steps: resolve the
// request (flags over --input over .ludo.json defaults), price it, check the
// spending guard, upload local files, submit, wait, save the files, and
// record the spend and the asset log.

export const DEFAULT_OUT = "ludo-output";
const DEFAULT_TIMEOUT_S = 30 * 60;
// Asking before a big spend, and how long the question waits.
const CONFIRM_ABOVE = 50;
const PROMPT_TIMEOUT_MS = 20_000;

export interface Ctx {
  globals: Globals;
  api: Api;
  jsonOut: boolean;
  vis: Visuals;
  log: (msg: string) => void;
  project?: Project;
  outDir: string;
}

export function makeCtx(globals: Globals, project?: Project): Ctx {
  const jsonOut = globals.json || !process.stdout.isTTY;
  const log = (msg: string) => {
    if (!globals.quiet) process.stderr.write(msg + "\n");
  };
  const vis = visuals({ json: jsonOut, quiet: globals.quiet, plain: globals.plain });
  if (project?.config.engine && !globals.engine) globals.engine = project.config.engine;
  if (project?.config.image_format && !globals.format) globals.format = project.config.image_format;
  const outDir = path.resolve(globals.out || (project?.config.out ? projectPath(project, project.config.out, "out") : DEFAULT_OUT));
  return { globals, api: new Api(resolveApiUrl(globals.apiUrl), resolveApiKey(globals.apiKey)), jsonOut, vis, log, project, outDir };
}

// A toolbox command given several files runs its tool once per file and
// prints one JSON document: what each run prints is caught here meanwhile.
let caught: unknown[] | undefined;
export async function catchJson<T>(run: () => Promise<T>): Promise<{ result: T; printed: unknown[] }> {
  const before = caught;
  const printed: unknown[] = (caught = []);
  try {
    return { result: await run(), printed };
  } finally {
    caught = before;
  }
}

export function printJson(value: unknown, pretty: boolean) {
  if (caught) return void caught.push(value);
  process.stdout.write(JSON.stringify(value, null, pretty ? 2 : 0) + "\n");
}

const prettyJson = (ctx: Ctx) => !ctx.jsonOut || (!!ctx.globals.json && process.stdout.isTTY);

// A person at a terminal who can answer a question. Never an agent or a pipe.
export function canAsk(ctx: Ctx): boolean {
  return !!process.stdin.isTTY && !!process.stderr.isTTY && !!process.stdout.isTTY && !ctx.globals.json && !isAgent() && !process.env.CI;
}

export async function ask(question: string, fallback: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const answer = await new Promise<string>(resolve => {
    const timer = setTimeout(() => {
      process.stderr.write("\n");
      resolve(fallback);
    }, PROMPT_TIMEOUT_MS);
    rl.question(question, a => {
      clearTimeout(timer);
      resolve(a);
    });
  });
  rl.close();
  return answer.trim();
}

function isLocalPathish(value: string): boolean {
  return !/^(https?:|data:)/i.test(value);
}

// Once per run: an agent that inlines base64 puts the whole file in its own
// context on every call, and bypasses the upload cache a path would hit.
let base64Hinted = false;

// Local files in file-accepting fields are uploaded and replaced by their URL.
// `@path` forces a file even where the value would otherwise be ambiguous.
// Returns a new body; the original keeps its local paths for the asset log.
export async function uploadLocalFiles(ctx: Ctx, command: Command, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = { ...input };
  for (const field of command.fields.filter(f => f.isFile && f.in === "body")) {
    const value = body[field.name];
    const one = async (v: unknown): Promise<unknown> => {
      if (typeof v !== "string") return v;
      if (!base64Hinted && isInlineFile(v)) {
        base64Hinted = true;
        ctx.log("Tip: pass a file path instead of base64; the CLI uploads it once and reuses the upload.");
      }
      const explicit = v.startsWith("@");
      const candidate = explicit ? v.slice(1) : v;
      if (!isLocalPathish(candidate)) return v;
      if (explicit || fs.existsSync(candidate)) return uploadFile(ctx.api, candidate, field.name, ctx.log);
      // Neither URL nor existing file: a path typo is far likelier than raw base64.
      if (candidate.length < 512 && /[\/\\.]/.test(candidate)) {
        throw new CliError(`${field.flag}: file not found: ${candidate}`, EXIT.USAGE);
      }
      return v;
    };
    if (Array.isArray(value)) body[field.name] = await Promise.all(value.map(one));
    else if (value !== undefined) body[field.name] = await one(value);
  }
  return body;
}

function expandPath(template: string, params: Record<string, string>): string {
  return template.replace(/\{([^}]+)\}/g, (_, name) => encodeURIComponent(params[name] ?? ""));
}

// ─── Preparing a request ─────────────────────────────────────────────────────

export interface Prepared {
  command: Command;
  body: Record<string, unknown>; // local paths, as the person gave them
  query: Record<string, unknown>;
  path: Record<string, string>;
  price: Price;
  label: string;
  name?: string; // base name for the saved files (--name, or a batch job's "name")
}

export type DefaultsLayer = { values: Record<string, unknown>; source: string };


export function prepare(ctx: Ctx, command: Command, parsed: Parsed, positionals: string[], extra: DefaultsLayer[] = []): Prepared {
  const layers: DefaultsLayer[] = [];
  const p = ctx.project;
  if (p?.config.style_image && command.fields.some(f => f.name === "style_image" && f.in === "body")) {
    layers.push({ values: { style_image: projectPath(p, p.config.style_image, "style_image") }, source: `style_image in ${p.file}` });
  }
  const fromConfig = defaultsFor(p, command.group, command.name, command.operationId);
  if (p && Object.keys(fromConfig).length) {
    // File fields in defaults are relative to .ludo.json and stay inside the project.
    for (const [key, value] of Object.entries(fromConfig)) {
      const field = command.fields.find(f => f.name === key.replace(/^--/, "").replace(/-/g, "_"));
      if (!field?.isFile) continue;
      const fix = (v: unknown) => (typeof v === "string" ? projectPath(p, v, `defaults.${key}`) : v);
      fromConfig[key] = Array.isArray(value) ? value.map(fix) : fix(value);
    }
    layers.push({ values: fromConfig, source: `defaults in ${p.file}` });
  }
  layers.push(...extra);
  const resolved = resolveFlags(command, parsed, positionals, layers);
  if (resolved.extraWords.length) {
    throw new CliError(`Unexpected argument: ${resolved.extraWords[0]}`, EXIT.USAGE, `Run \`ludo ${command.group} ${command.name} --help\`.`);
  }
  // --n is the variations flag for generations. An operation with its own n
  // (docs search's result count, an image job's n) gets the value directly.
  const nField = command.fields.find(f => f.name === "n" && f.in !== "path");
  if (ctx.globals.n !== undefined) {
    if (!command.isJob && !nField) throw new CliError("--n applies to generations only", EXIT.USAGE);
    if (nField) (nField.in === "query" ? resolved.query : resolved.body).n = ctx.globals.n;
  }
  if (ctx.globals.name && !savesFiles(command)) throw new CliError("--name applies only to commands that save files", EXIT.USAGE);
  return {
    command,
    body: resolved.body,
    query: resolved.query,
    path: resolved.path,
    price: command.isJob ? estimatePrice(command, resolved.body) : { credits: 0, exact: true },
    label: `${command.group} ${command.name}`,
    ...(ctx.globals.name ? { name: ctx.globals.name } : {})
  };
}

function priceText(price: Price): string {
  if (price.credits === undefined) return `unknown (${price.note || "see --help"})`;
  return `${price.exact ? "" : "up to "}${formatCredits(price.credits)}`;
}

function dryRun(ctx: Ctx, label: string, total: Price, parts: { label: string; count: number; price: Price }[]): number {
  if (ctx.jsonOut) {
    printJson({ dry_run: true, command: label, credits: total.credits ?? null, exact: total.exact, note: total.note, items: parts.map(p => ({ command: p.label, count: p.count, credits: p.price.credits ?? null, exact: p.price.exact })) }, prettyJson(ctx));
  } else {
    for (const p of parts) process.stdout.write(`${p.label}${p.count > 1 ? ` × ${p.count}` : ""}: ${priceText(p.price)}${p.count > 1 ? " each" : ""}\n`);
    if (parts.length > 1 || parts[0]?.count > 1) process.stdout.write(`Total: ${priceText(total)}\n`);
    process.stdout.write("Dry run: nothing was submitted.\n");
  }
  return EXIT.OK;
}

// The guard, then (for people) a question before a big multi-job spend.
async function guard(ctx: Ctx, total: Price, multi: boolean) {
  checkBudget(ctx.project, total, { maxCredits: ctx.globals.maxCredits, force: ctx.globals.force });
  if (!multi || ctx.globals.yes || total.credits === undefined || total.credits <= CONFIRM_ABOVE || !canAsk(ctx)) return;
  const answer = await ask(`This will spend ${priceText(total)}. Continue? [y/N] `, "n");
  if (!/^y(es)?$/i.test(answer)) throw new CliError("Canceled; nothing was submitted.", EXIT.USAGE);
}

// ─── Saving a finished job ───────────────────────────────────────────────────

export interface Naming {
  prefix?: string;
  suffix?: (i: number, count: number) => string;
  // Which variation a result URL (by index) or an inline file belongs to.
  variationOf?: (i: number) => number | undefined;
}

// normal_map: the file (or URL) is the normal map of another one in the same
// result, saved beside it as <its name>_n, not a result of its own.
type ResultFile = SavedFile & { variation?: number; normal_map?: boolean };

export interface SavedResult {
  record: any;
  sheet?: string;
  files: ResultFile[]; // paths relative to cwd
  // The result URLs, when --no-download left them unsaved.
  urls: { url: string; variation?: number; normal_map?: boolean }[];
}

// save_normals answers a normal_map_url beside the URL it was made from (an
// image's url, a sheet's spritesheet_url), in the same result item. Each map
// URL, mapped to that URL. A map with no such sibling stays an ordinary result.
export function normalMapsOf(result: unknown, found = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(result)) result.forEach(v => normalMapsOf(v, found));
  else if (result && typeof result === "object") {
    const item = result as Record<string, unknown>;
    const map = item.normal_map_url;
    const owner = [item.spritesheet_url, item.url, item.image_url].find(u => typeof u === "string" && u && u !== map);
    if (typeof map === "string" && map && typeof owner === "string") found.set(map, owner);
    Object.values(item).forEach(v => normalMapsOf(v, found));
  }
  return found;
}

// `before`: files an earlier run saved for this job (absolute, in log order).
// The ones still on disk are kept as they are rather than downloaded again.
export async function saveResult(ctx: Ctx, job: any, label: string, naming: Naming = {}, before: string[] = []): Promise<SavedResult> {
  const { globals } = ctx;
  const record: any = {
    job_id: job.id,
    status: job.status,
    task_type: job.task_type,
    credits_charged: job.credits_charged,
    result: job.result,
    error: job.error
  };
  let sheet: string | undefined;
  let files: SavedResult["files"] = [];
  let resultUrls: SavedResult["urls"] = [];
  if (job.status === "succeeded") {
    const dir = ctx.outDir;
    const prefix = naming.prefix || `${job.task_type || label}-${String(job.id).slice(0, 8)}`;
    const earlier = before.length ? earlierFiles(before, dir) : undefined;
    const inline = extractInlineFiles(job.result, globals.download ? { dir, prefix, earlier } : null, ctx.log);
    record.result = inline.result;
    // Normal maps are not results of their own: they stay out of the
    // numbering (an image's map is not the next variation) and are saved
    // beside the file they belong to, as <its name>_n.
    const all = collectUrls(record.result);
    const mapsOf = normalMapsOf(record.result);
    const maps = all.filter(u => mapsOf.has(u) && all.includes(mapsOf.get(u)!));
    const urls = all.filter(u => !maps.includes(u));
    // Files of a per-direction result are named after their direction
    // (-SW, -N); decomposeLayers results get descriptive suffixes (-preview,
    // -layers.zip, -spine.zip, -layer-00-<id>); variations keep -v1, -v2.
    const directions = directionsOf(record.result);
    const decomposeNames = decomposeNamesOf(record.result);
    const suffix =
      naming.suffix ||
      (directions.size
        ? (i: number) => (directions.has(urls[i]) ? `-${directions.get(urls[i])}` : "")
        : decomposeNames.size
        ? (i: number) => decomposeNames.get(urls[i]) ?? (urls.length > 1 ? `-${i + 1}` : "")
        : undefined);
    const downloaded: SavedResult["files"] = globals.download && urls.length ? await downloadAll(urls, dir, prefix, ctx.log, suffix, earlier) : [];
    downloaded.forEach((f, i) => (f.variation = naming.variationOf?.(i)));
    for (const map of globals.download ? maps : []) {
      const owner = downloaded.find(f => f.url === mapsOf.get(map));
      if (!owner) continue;
      const base = path.basename(owner.path, path.extname(owner.path));
      const [saved] = await downloadAll([map], path.dirname(owner.path), base, ctx.log, () => "_n", earlier);
      downloaded.push({ ...saved, variation: owner.variation, normal_map: true });
    }
    if (!globals.download) {
      const variationOf = (url: string) => naming.variationOf?.(urls.indexOf(url));
      resultUrls = [
        ...urls.map(url => ({ url, variation: variationOf(url) })),
        ...maps.map(url => ({ url, variation: variationOf(mapsOf.get(url)!), normal_map: true }))
      ];
    }
    // WebP results also get a PNG copy side by side: engines and tools take
    // PNG everywhere, and the PNG is what carries a spritesheet's grid.
    // `--image-format webp` keeps the WebP alone, so no copy is made.
    const pngOf = new Map<string, string>();
    for (const f of globals.format === "webp" ? [] : [...downloaded]) {
      if (!/\.webp$/i.test(f.path)) continue;
      const png = f.path.replace(/\.webp$/i, ".png");
      const twin = { url: f.url, path: png, variation: f.variation, ...(f.normal_map ? { normal_map: true } : {}) };
      if (before.includes(png) && fs.existsSync(png)) {
        pngOf.set(f.path, png);
        downloaded.push({ ...twin, reused: true });
      } else if (!fs.existsSync(png) && convertToPng(f.path, png)) {
        pngOf.set(f.path, png);
        downloaded.push(twin);
      }
    }
    // A spritesheet remembers its grid inside the PNG, for `ludo preview`
    // and engine exports. Directional Sprites answer one sheet per direction.
    const sheetResults: any[] = Array.isArray(job.result?.sheets) ? job.result.sheets : [job.result];
    const stamped: { file: SavedFile & { variation?: number }; png: string; grid: ReturnType<typeof gridFromResult> }[] = [];
    for (const result of sheetResults) {
      const grid = gridFromResult(result);
      const sheetFile = downloaded.find(f => f.url === result?.spritesheet_url);
      const sheetPng = sheetFile && (pngOf.get(sheetFile.path) || (/\.png$/i.test(sheetFile.path) ? sheetFile.path : undefined));
      if (grid && sheetFile && sheetPng) {
        stampGrid(sheetPng, grid);
        stamped.push({ file: sheetFile, png: sheetPng, grid });
        // The sheet's normal map has the sheet's layout, so it gets the grid too.
        const mapFile = downloaded.find(f => f.normal_map && f.url === result?.normal_map_url && !/\.png$/i.test(f.path));
        const mapPng = mapFile && pngOf.get(mapFile.path);
        if (mapPng) stampGrid(mapPng, grid);
      }
    }
    sheet = stamped[0]?.png;
    const sheetFile = stamped[0]?.file;
    // A WebP sheet that saved but would not convert is a sheet all the same:
    // "no spritesheet" sent agents filing API bugs over a local decode.
    const unconverted = downloaded.find(f => /\.webp$/i.test(f.path) && !pngOf.has(f.path) && sheetResults.some(r => r?.spritesheet_url === f.url));
    const noPng = unconverted && (globals.format === "webp"
      ? "--image-format webp keeps no PNG of the spritesheet, and engine files are made from the PNG. Use --image-format png, or leave --image-format out."
      : `could not convert the WebP spritesheet ${path.relative(process.cwd(), unconverted.path)} to PNG, so there is nothing to export.`);
    const engineFiles = !globals.engine
      ? []
      : stamped.length
      ? (await Promise.all(stamped.map(s => engineExport(ctx, s.png, s.grid)))).flat()
      : await engineExport(ctx, undefined, undefined, noPng);
    // `--image-format png` keeps the PNG alone: a WebP this run downloaded goes once
    // its copy is made. One that would not convert stays (it is the only copy
    // of the result), and so does one an earlier run saved.
    if (globals.format === "png") {
      for (const f of downloaded.filter(f => pngOf.has(f.path) && !f.reused)) {
        try {
          fs.unlinkSync(f.path);
        } catch {
          continue;
        }
        downloaded.splice(downloaded.indexOf(f), 1);
      }
    }
    const psdFile = globals.download ? buildDecomposePsd(ctx, record.result, downloaded, dir, prefix, earlier) : undefined;
    const constant = naming.variationOf?.(-1);
    const rel = (p: string) => path.relative(process.cwd(), p) || p;
    files = [
      ...downloaded,
      ...(psdFile ? [{ ...psdFile, variation: constant }] : []),
      ...inline.files.map(f => ({ ...f, variation: constant })),
      ...engineFiles.map(f => ({ ...f, variation: sheetFile?.variation ?? constant, ...(before.includes(path.resolve(f.path)) ? { reused: true } : {}) }))
    ].map(f => ({ ...f, path: rel(f.path) }));
    // path is relative to the working directory; absolute_path saves a wrapper
    // running ludo elsewhere from resolving it against the wrong folder.
    record.files = files.map(f => ({
      url: f.url,
      path: f.path,
      absolute_path: path.resolve(f.path),
      ...(f.variation === undefined ? {} : { variation: f.variation }),
      ...(f.normal_map ? { normal_map: true } : {})
    }));
    // Inline files were replaced by their absolute path; show it relative too.
    for (const f of inline.files) record.result = replaceString(record.result, f.path, rel(f.path));
    if (sheet) sheet = rel(sheet);
  }
  return { record, sheet, files, urls: resultUrls };
}

// The earlier file standing for <base><ext>: one an earlier run saved under
// that name, or under <base>-2<ext>... when the name was taken then (older
// CLIs saved a re-run's copy that way too). One still on disk first, so a
// copy that is gone does not hide one that is there. Each is used once.
function earlierFiles(before: string[], dir: string): Earlier {
  const used = new Set<string>();
  const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (base, ext) => {
    const name = new RegExp(`^${escape(base)}(-\\d+)?${escape(ext)}$`);
    const mine = before.filter(p => !used.has(p) && path.dirname(p) === dir && name.test(path.basename(p)));
    const pick = mine.find(p => fs.existsSync(p)) || mine[0];
    if (!pick) return undefined;
    used.add(pick);
    return { path: pick, exists: fs.existsSync(pick) };
  };
}

// The files the asset log holds for a job (absolute paths, in log order).
function savedBefore(ctx: Ctx, jobId: unknown): string[] {
  if (typeof jobId !== "string") return [];
  try {
    const log = logFile(ctx.project, ctx.outDir);
    const logDir = path.dirname(log);
    return readAssets(log)
      .filter(e => e.job_id === jobId && !e.discarded && typeof e.file === "string")
      .map(e => path.resolve(logDir, e.file));
  } catch {
    return [];
  }
}

// Directional Sprites results hold one item per direction (`sheets`,
// `images`, a preview's `previews`), each naming its `direction`: the URL of
// every file in an item, mapped to that direction.
export function directionsOf(result: any): Map<string, string> {
  const found = new Map<string, string>();
  const items = [result?.sheets, result?.images, result?.previews].filter(Array.isArray).flat();
  for (const item of items) {
    if (!item || typeof item.direction !== "string") continue;
    for (const url of collectUrls(item)) if (!found.has(url)) found.set(url, item.direction);
  }
  return found;
}

const layerSlug = (value: unknown, fallback: string) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || fallback;

function isDecomposeResult(result: any): result is { url?: string; preview_url?: string; zip_url?: string; spine_json_url?: string; spine_zip_url?: string; layers: any[] } {
  return (
    !!result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    Array.isArray(result.layers) &&
    result.layers.length > 0 &&
    result.layers.every((l: any) => l && typeof l === "object" && typeof l.url === "string")
  );
}

// decomposeLayers returns a composite url, an annotated preview, a PNG zip,
// optional Spine JSON + zip, and one WebP per layer. Naming each by its role
// keeps the layers zip and Spine zip distinguishable and puts layers in z-order.
export function decomposeNamesOf(result: any): Map<string, string> {
  const found = new Map<string, string>();
  if (!isDecomposeResult(result)) return found;
  if (typeof result.url === "string") found.set(result.url, "");
  if (typeof result.preview_url === "string") found.set(result.preview_url, "-preview");
  if (typeof result.zip_url === "string") found.set(result.zip_url, "-layers");
  if (typeof result.spine_json_url === "string") found.set(result.spine_json_url, "-spine");
  if (typeof result.spine_zip_url === "string") found.set(result.spine_zip_url, "-spine");
  const used = new Set<string>();
  const sorted = [...result.layers].sort((a, b) => (Number(a.z_index) || 0) - (Number(b.z_index) || 0));
  sorted.forEach((layer, i) => {
    const z = Number.isInteger(layer.z_index) ? layer.z_index : i;
    const base = `-layer-${String(z).padStart(2, "0")}-${layerSlug(layer.id || layer.name, String(i + 1))}`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
    used.add(name);
    if (!found.has(layer.url)) found.set(layer.url, name);
  });
  return found;
}

// Assembles a layered Photoshop PSD locally from downloaded decomposeLayers
// layer images (front to back by z_index), so CLI users get the PSD alongside
// the PNG zip and Spine zip without an extra server upload or download.
function buildDecomposePsd(
  ctx: Ctx,
  result: any,
  downloaded: SavedFile[],
  dir: string,
  prefix: string,
  earlier?: Earlier
): SavedFile | undefined {
  if (!isDecomposeResult(result)) return undefined;
  const before = earlier?.(prefix, ".psd");
  if (before?.exists) {
    ctx.log(`Already saved ${before.path}`);
    return { url: "(psd)", path: before.path, reused: true };
  }
  const sorted = [...result.layers].sort((a, b) => (Number(a.z_index) || 0) - (Number(b.z_index) || 0));
  const psdLayers: PsdLayer[] = [];
  for (const [i, layer] of sorted.entries()) {
    // Prefer a PNG twin if present, otherwise the WebP (loadImage reads both).
    const file =
      downloaded.find(f => f.url === layer.url && /\.png$/i.test(f.path)) ||
      downloaded.find(f => f.url === layer.url);
    if (!file) return undefined;
    const img = loadImage(file.path);
    if (!img) {
      ctx.log(`Could not assemble PSD: could not decode layer ${file.path}`);
      return undefined;
    }
    psdLayers.push({ name: String(layer.name || layer.id || `Layer ${i + 1}`), image: img });
  }
  if (!psdLayers.length) return undefined;
  try {
    const psd = encodePsd(psdLayers);
    const target = before ? before.path : freePath(dir, prefix, ".psd");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, psd);
    ctx.log(`Saved ${target}`);
    return { url: "(psd)", path: target };
  } catch (err) {
    ctx.log(`Could not assemble PSD: ${(err as Error).message}`);
    return undefined;
  }
}

// A result's own URL fields (spritesheet_url, video_url...), for the asset log.
// Only a single result's top-level fields: a list of directions or variations
// is not one sheet's.
export function resultUrls(result: unknown): Record<string, string> | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(result)) if (/(^|_)url$/.test(k) && typeof v === "string" && /^https?:\/\//.test(v) && v.length < 2048) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

// The model that made a saved file and the prompt it received, read from the
// result item the file came from: image results report both (with
// augment_prompt on, the prompt is the rewritten one). In a list, the item
// holding the file's URL; otherwise the result itself.
export function madeBy(result: unknown, url: string): { model?: string; prompt?: string } {
  const item: any = Array.isArray(result) ? result.find(i => i && typeof i === "object" && Object.values(i).includes(url)) : result;
  return {
    ...(typeof item?.model === "string" ? { model: item.model } : {}),
    ...(typeof item?.prompt === "string" ? { prompt: item.prompt } : {})
  };
}

// Records what a finished job spent and the files it saved.
function bookkeep(ctx: Ctx, job: any, saved: SavedResult, prep?: Prepared, variationSet?: string) {
  noteJob(job.id, job.credits_charged);
  try {
    recordFinal(ctx.project, job);
  } catch (err) {
    ctx.log(`Could not update the spend ledger: ${(err as Error).message}`);
  }
  logSaved(ctx, job, saved, prep, variationSet);
}

// Records the files a result saved in the asset log. `job` is the job, or for
// an operation that answers at once, its answer as a job with no id.
function logSaved(ctx: Ctx, job: any, saved: SavedResult, prep?: Prepared, variationSet?: string) {
  // Files an earlier run saved and logged keep their entries as they are.
  const fresh = saved.files.filter(f => !f.reused);
  if (!fresh.length) return;
  try {
    const log = logFile(ctx.project, ctx.outDir);
    const logDir = path.dirname(log);
    const fileFields = prep ? prep.command.fields.filter(f => f.isFile && f.in === "body").map(f => f.name) : [];
    const created = new Date().toISOString();
    const urls = resultUrls(job.result);
    const entries: AssetEntry[] = fresh.map(f => ({
      file: path.relative(logDir, path.resolve(f.path)),
      command: prep?.label || job.task_type || "job",
      operation_id: prep?.command.operationId || job.task_type || "",
      body: prep ? relativizeBody(prep.body, fileFields, logDir) : {},
      // `ludo jobs wait` knows the job but not the request that made it.
      ...(prep ? {} : { redo: false }),
      ...(job.id ? { job_id: job.id } : {}),
      credits: typeof job.credits_charged === "number" ? job.credits_charged : undefined,
      created_at: created,
      ...madeBy(job.result, f.url),
      ...(urls ? { result_urls: urls } : {}),
      ...(variationSet ? { variation_set: variationSet, variation: f.variation } : {})
    }));
    appendAssets(log, entries);
  } catch (err) {
    ctx.log(`Could not update the asset log: ${(err as Error).message}`);
  }
}

async function finishJob(ctx: Ctx, job: any, label: string, prep?: Prepared): Promise<number> {
  const { globals } = ctx;
  // `ludo jobs wait <id> --name x` has no prepared request, only the flag.
  const name = prep ? prep.name : ctx.globals.name;
  const saved = await saveResult(ctx, job, label, name ? { prefix: name } : {});
  bookkeep(ctx, job, saved, prep);
  const { record, files, sheet } = saved;
  if (ctx.jsonOut) {
    printJson(record, !!ctx.globals.json && process.stdout.isTTY);
  } else {
    if (job.status === "succeeded") {
      const cost = await costLine(ctx, job.credits_charged);
      process.stdout.write(`✓ ${label} succeeded${cost ? ` (${cost})` : ""}\n`);
      for (const f of files) process.stdout.write(`  ${f.path}\n`);
      if (!files.length) printJson(job.result, true);
      if (ctx.vis.enabled) {
        const still = sheet || files.find(f => IMAGE_EXT.test(f.path))?.path;
        if (still && (await previewFile(still, ctx.vis)) === "unsupported") {
          process.stderr.write(`${previewSkipped()}\n`);
        }
      }
      const hint = !globals.quiet && nextStep(job.task_type, files, prep?.body);
      if (hint) process.stderr.write(`${hint}\n`);
    } else {
      process.stdout.write(`✗ ${label} ${job.status}${job.error?.message ? `: ${job.error.message}` : ""}\n`);
      // A failure a retry will not fix is worth hearing about.
      if (job.status === "failed" && job.error?.retriable === false && !globals.quiet) {
        process.stderr.write(`Blocked by this? Tell us: ludo feedback "<what you needed>" --category limitation --job ${job.id}\n`);
      }
    }
  }
  if (job.status === "succeeded" && files.length) handOff(ctx, files, sheet);
  if (job.status === "failed") return EXIT.JOB_FAILED;
  if (job.status === "canceled") return EXIT.JOB_CANCELED;
  return EXIT.OK;
}

// "9 credits · 1,831 left", for people only (one extra request).
async function costLine(ctx: Ctx, charged: unknown): Promise<string | undefined> {
  const spent = typeof charged === "number" && charged > 0 ? `${charged.toLocaleString("en-US")} credits` : undefined;
  const res = await ctx.api.request("GET", "/assets/account", { timeoutMs: 5_000 }).catch(() => undefined);
  const left = res?.status === 200 ? res.body?.credits?.available : undefined;
  const leftText = typeof left === "number" ? `${left.toLocaleString("en-US", { maximumFractionDigits: 2 })} left` : undefined;
  return [spent, leftText].filter(Boolean).join(" · ") || undefined;
}

// --open, --play, --copy: explicit requests, so they run for agents too.
function handOff(ctx: Ctx, files: { path: string }[], sheet?: string) {
  const { globals } = ctx;
  if (globals.copy) {
    const ok = copyText(files.map(f => path.resolve(f.path)).join("\n"));
    ctx.log(ok ? "Copied the file paths to the clipboard." : "Could not reach a clipboard tool (pbcopy, wl-copy, xclip, xsel or clip).");
  }
  if (globals.open) {
    const target = sheet || files.find(f => IMAGE_EXT.test(f.path))?.path || files[0].path;
    openFile(path.resolve(target));
  }
  if (globals.play) {
    const audio = files.find(f => AUDIO_EXT.test(f.path));
    if (audio) playAudio(path.resolve(audio.path));
    else ctx.log("--play: this result has no audio.");
  }
}

async function engineExport(ctx: Ctx, sheet: string | undefined, grid: ReturnType<typeof gridFromResult>, missing?: string): Promise<{ url: string; path: string }[]> {
  const engine = ctx.globals.engine!;
  if (!sheet || !grid) {
    ctx.log(`--engine ${engine}: ${missing || "this result has no spritesheet, so there is nothing to export."}`);
    return [];
  }
  try {
    const img = loadImage(sheet);
    if (!img) throw new Error("could not read the spritesheet");
    const files = writeEngineFile(engine, sheet, img.width, img.height, grid);
    return files.map(file => ({ url: `(${ENGINE_FILE[engine]})`, path: file }));
  } catch (err) {
    ctx.log(`--engine ${engine}: ${(err as Error).message}`);
    return [];
  }
}

function replaceString(value: unknown, from: string, to: string): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map(v => replaceString(v, from, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceString(v, from, to)]));
  return value;
}

// A one-line spinner for a person at a terminal; otherwise one plain line
// per status change, as logs and agents expect.
function progressReporter(ctx: Ctx, label: string) {
  if (ctx.vis.enabled) {
    const s = spinner(label, ctx.vis);
    return { report: (job: any, elapsed: number) => s.update(job.status, elapsed), stop: () => s.stop() };
  }
  let last = "";
  return {
    report: (job: any, elapsed: number) => {
      const line = `${label}: ${job.status} (${Math.round(elapsed)}s)`;
      if (line !== last && !ctx.globals.quiet) {
        process.stderr.write(line + "\n");
        last = line;
      }
    },
    stop: () => {}
  };
}

export async function runJobWait(ctx: Ctx, id: string, label: string, prep?: Prepared): Promise<number> {
  ctx.api.requireKey();
  const progress = progressReporter(ctx, label);
  const stopHint = () => {
    progress.stop();
    process.stderr.write(`\nStopped waiting. The job keeps running; resume with: ludo jobs wait ${id}\n`);
    exitNow(EXIT.INTERRUPTED);
  };
  process.once("SIGINT", stopHint);
  let job;
  try {
    job = await waitForJob(ctx.api, id, {
      timeoutS: ctx.globals.timeout || DEFAULT_TIMEOUT_S,
      progress: progress.report
    });
  } finally {
    progress.stop();
    process.removeListener("SIGINT", stopHint);
  }
  return finishJob(ctx, job, label, prep);
}

// ─── One request ─────────────────────────────────────────────────────────────

export async function runCommand(ctx: Ctx, command: Command, parsed: Parsed, positionals: string[], extra: DefaultsLayer[] = []): Promise<number> {
  const { globals } = ctx;
  const prep = prepare(ctx, command, parsed, positionals, extra);
  if (command.isJob && globals.n !== undefined && globals.n > 1) {
    // Variations, unless --no-wait asks for the one job the API's own n makes.
    const native = command.fields.find(f => f.name === "n" && f.in === "body");
    const oneJob = !!native && globals.n <= (native.maximum || 1);
    if (globals.wait) return runVariations(ctx, prep, globals.n);
    if (!oneJob) throw new CliError("--n with more jobs than one waits for them to pick between them; drop --no-wait", EXIT.USAGE);
  }
  if (globals.dryRun) return dryRun(ctx, prep.label, prep.price, [{ label: prep.label, count: 1, price: prep.price }]);
  if (command.isJob) await guard(ctx, prep.price, false);

  ctx.api.requireKey();
  const uploaded = await uploadLocalFiles(ctx, command, prep.body);
  const hasBody = command.method !== "GET" && command.method !== "DELETE";
  const body = hasBody ? { ...uploaded, ...(command.isJob ? { async: true } : {}) } : undefined;
  if (command.isJob) ctx.log(`Submitting ${prep.label}`);
  const { body: response } = await ctx.api.call(command.method, expandPath(command.path, prep.path), { query: prep.query, body });
  // Counted from submission, so a job left running still counts.
  if (command.isJob) {
    recordEstimate(ctx.project, response?.id, prep.price.credits);
    noteJob(response?.id);
  }

  if (command.isJob && response && response.id && response.status) {
    if (!globals.wait) {
      printJson(response, !ctx.jsonOut || !!globals.json);
      return EXIT.OK;
    }
    if (["succeeded", "failed", "canceled"].includes(response.status)) return finishJob(ctx, response, prep.label, prep);
    return runJobWait(ctx, response.id, prep.label, prep);
  }
  if (command.operationId === "previewDirectionalSprites") return finishPreview(ctx, response, prep);
  if (command.operationId === "fitDirectionalAccessory") return finishFit(ctx, response, prep);
  if (SAVED_ANSWERS[command.operationId] === "log") return finishAnswer(ctx, response, prep);
  if (command.operationId === "getAccount" && !ctx.jsonOut) {
    const c = response?.credits || {};
    if (ctx.vis.enabled && typeof c.available === "number") process.stderr.write(`  ${creditsBar(c.available, (c.plan_credits || 0) + (c.extra || 0))}\n`);
    process.stdout.write(accountSummary(response) + "\n");
    return EXIT.OK;
  }
  // Some operations answer 200 with no body (validate-api-key).
  printJson(response === null || response === "" ? { ok: true } : response, prettyJson(ctx));
  return EXIT.OK;
}

// A Directional Sprites preview is not a job, but its answer is files: each
// direction's frames as images. They are saved like a job's (named
// <name>-<direction>-f1..), so an agent can look at them. An empty answer
// (204) means a newer preview of the same account replaced this one.
async function finishPreview(ctx: Ctx, response: any, prep: Prepared): Promise<number> {
  if (!response || !Array.isArray(response.previews)) {
    const message = "Preview replaced by a newer one: an account runs one preview at a time.";
    if (ctx.jsonOut) printJson({ status: "canceled", message }, prettyJson(ctx));
    else process.stdout.write(`✗ ${message}\n`);
    return EXIT.JOB_CANCELED;
  }
  const files = await savePreviews(ctx, collectUrls(response), directionsOf(response), prep.name || "directional-preview");
  if (ctx.jsonOut) {
    printJson({ status: "succeeded", result: response, files }, prettyJson(ctx));
    return EXIT.OK;
  }
  process.stdout.write(`✓ preview: ${response.previews.length} direction${response.previews.length === 1 ? "" : "s"} (free)\n`);
  return showPreviews(ctx, files, response);
}

// An accessory fit answers previews of the model holding the item (unless
// preview is false), saved as <name>-<direction>-f1.. like a preview's, and
// added to the answer as `files`. The model it answers is a step towards
// attachDirectionalAccessories, so it is not saved.
async function finishFit(ctx: Ctx, response: any, prep: Prepared): Promise<number> {
  const previews = Array.isArray(response?.previews) ? response.previews : [];
  const files = await savePreviews(ctx, collectUrls(previews), directionsOf({ previews }), prep.name || "accessory-fit");
  if (ctx.jsonOut) {
    printJson({ ...response, files }, prettyJson(ctx));
    return EXIT.OK;
  }
  const where = [response?.kind, response?.bone && `on ${response.bone}`].filter(Boolean).join(" ");
  process.stdout.write(`✓ accessory fit${where ? `: ${where}` : ""} (free)\n`);
  if (response?.preview_error) process.stdout.write(`  no previews: ${response.preview_error}\n`);
  return showPreviews(ctx, files, response);
}

async function savePreviews(ctx: Ctx, urls: string[], directions: Map<string, string>, prefix: string) {
  const frameNo = new Map<string, number>();
  const suffix = (i: number) => {
    const direction = directions.get(urls[i]) || "frame";
    const n = (frameNo.get(direction) || 0) + 1;
    frameNo.set(direction, n);
    return `-${direction}-f${n}`;
  };
  const downloaded = ctx.globals.download && urls.length ? await downloadAll(urls, ctx.outDir, prefix, ctx.log, suffix) : [];
  const rel = (p: string) => path.relative(process.cwd(), p) || p;
  return downloaded.map(f => ({ url: f.url, path: rel(f.path), absolute_path: path.resolve(f.path) }));
}

async function showPreviews(ctx: Ctx, files: { path: string }[], response: any): Promise<number> {
  for (const f of files) process.stdout.write(`  ${f.path}\n`);
  if (!files.length) printJson(response, true);
  if (ctx.vis.enabled && files[0] && (await previewFile(files[0].path, ctx.vis)) === "unsupported") {
    process.stderr.write(`${previewSkipped()}\n`);
  }
  return EXIT.OK;
}

// Pixel art and a model holding its accessories come back in the answer, not
// as a job: their files are saved and logged like a job's (named
// <operation>-<8 hex>, or --name), and the answer gets them as `files`.
async function finishAnswer(ctx: Ctx, response: any, prep: Prepared): Promise<number> {
  const answer = { status: "succeeded", task_type: prep.command.operationId, result: response };
  const prefix = prep.name || `${prep.command.operationId}-${crypto.randomBytes(4).toString("hex")}`;
  const saved = await saveResult(ctx, answer, prep.label, { prefix });
  logSaved(ctx, answer, saved, prep);
  const { record, files, sheet } = saved;
  if (ctx.jsonOut) {
    printJson(files.length ? { ...record.result, files: record.files } : record.result, prettyJson(ctx));
  } else {
    process.stdout.write(`✓ ${prep.label} (free)\n`);
    for (const f of files) process.stdout.write(`  ${f.path}\n`);
    printJson(record.result, true);
    const still = sheet || files.find(f => IMAGE_EXT.test(f.path))?.path;
    if (ctx.vis.enabled && still && (await previewFile(still, ctx.vis)) === "unsupported") {
      process.stderr.write(`${previewSkipped()}\n`);
    }
  }
  if (files.length) handOff(ctx, files, sheet);
  return EXIT.OK;
}

// ─── Several jobs at once ────────────────────────────────────────────────────

interface Unit {
  prep: Prepared;
  body: Record<string, unknown>; // uploaded, ready to send
  naming?: Naming;
}

export interface UnitOutcome {
  index: number;
  label: string;
  status: string; // succeeded | failed | canceled | error
  job_id?: string;
  credits_charged?: number;
  files: SavedResult["files"];
  urls: SavedResult["urls"];
  sheet?: string;
  error?: { message: string; exit_code: number };
  // Every file was saved by an earlier run of the same job, and kept.
  already_saved?: boolean;
}

// LUDO_QUEUE_RETRY_MS exists for the tests.
const QUEUE_RETRY_MS = process.env.LUDO_QUEUE_RETRY_MS ? Number(process.env.LUDO_QUEUE_RETRY_MS) : 5_000;
const QUEUE_RETRY_MAX_MS = QUEUE_RETRY_MS * 12;

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s}s` : `${Math.round(s / 60)} min`;
}

// Submissions of one run while the account's queue is full (429
// PENDING_JOBS_LIMIT: 50 generations queued or running, counting other
// sessions'): wait and try again, on the server's Retry-After or a backoff
// from 5s to 60s, rather than give up on the jobs not submitted yet. The
// workers share one schedule, since they wait on the same queue. Once nothing
// got through for `timeoutS`, it gives up: that submission and every later
// one fail with that error (not retried), and the run reports them.
class QueueGate {
  private until = 0;
  private delay = 0;
  private since?: number;
  private gaveUp?: CliError;

  constructor(private timeoutS: number, private note: (msg: string) => void) {}

  get waiting(): boolean {
    return !this.gaveUp && Date.now() < this.until;
  }

  async submit<T>(send: () => Promise<T>, toSubmit: () => number): Promise<T> {
    for (;;) {
      while (this.waiting) await sleep(this.until - Date.now());
      try {
        const res = await send();
        this.since = undefined;
        this.delay = 0;
        return res;
      } catch (err) {
        if (!isQueueFull(err)) throw err;
        if (this.gaveUp) throw this.gaveUp;
        const e = err as CliError;
        const now = Date.now();
        if (this.since === undefined) this.since = now;
        const waited = now - this.since;
        const limit = this.timeoutS * 1000;
        if (waited >= limit) {
          this.gaveUp = new CliError(
            `The account's queue stayed full for ${duration(waited)}: ${e.message}`,
            EXIT.RATE_LIMITED,
            "Jobs from another session (or batch) hold all 50 places. Run the batch again once they finish (`ludo jobs list`); give each job a request_id and a re-run picks up the jobs that already ran instead of paying for them again.",
            e.details
          );
          throw this.gaveUp;
        }
        // The first worker to hit the full queue sets the next try for all.
        if (now >= this.until) {
          const step = e.retryAfterS !== undefined ? Math.max(e.retryAfterS * 1000, QUEUE_RETRY_MS) : Math.min(QUEUE_RETRY_MAX_MS, this.delay ? this.delay * 2 : QUEUE_RETRY_MS);
          this.delay = step;
          this.until = now + Math.min(step, Math.max(0, limit - waited));
          const n = toSubmit();
          this.note(
            `Queue full (50 generations queued or running on this account): ${n} job${n === 1 ? "" : "s"} still to submit; trying again in ${duration(this.until - now)} (waited ${duration(waited)}, gives up after ${duration(limit)}).`
          );
        }
      }
    }
  }
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>, stopped = () => false): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stopped()) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Submits every unit (at most `limit` in flight), waits for each, saves its
// files and books it. A failure is recorded, never thrown: the others go on.
// One watcher polls for all the run's jobs (see JobWatcher). With `reuse`, a
// job an earlier run saved (the same request_id brings the same job back)
// keeps the files still on disk instead of downloading them again.
async function runUnits(ctx: Ctx, units: Unit[], label: string, limit: number, variationSet?: string, opts: { reuse?: boolean } = {}): Promise<UnitOutcome[]> {
  ctx.api.requireKey();
  const quietCtx: Ctx = { ...ctx, log: () => {} };
  let done = 0;
  let failed = 0;
  let tried = 0; // submissions answered, either way
  const started = Date.now();
  const timeoutS = ctx.globals.timeout || DEFAULT_TIMEOUT_S;
  const s = ctx.vis.enabled ? spinner(label, ctx.vis) : undefined;
  // A line above the spinner, or a plain line for logs and agents.
  const note = (msg: string) => {
    if (!ctx.globals.quiet) process.stderr.write(`${s ? "\r\x1b[K" : ""}${msg}\n`);
  };
  const gate = new QueueGate(timeoutS, note);
  // An error every other unit would hit too (bad key, no credits, an outdated
  // CLI, rate limits) stops the pool and is raised as itself.
  let fatal: CliError | undefined;
  const watcher = new JobWatcher(ctx.api, { timeoutS, note, moreComing: () => tried < units.length && !fatal });
  const status = () => `${done}/${units.length} done${failed ? `, ${failed} failed` : ""}${gate.waiting ? ", queue full: waiting to submit" : ""}`;
  s?.update(status(), 0);
  const ticker = s ? setInterval(() => s.update(status(), (Date.now() - started) / 1000), 1000) : undefined;
  ticker?.unref();
  try {
    const outcomes = await pool(units, limit, async (unit, index) => {
      const outcome: UnitOutcome = { index, label: unit.prep.label, status: "error", files: [], urls: [] };
      try {
        const { command } = unit.prep;
        let response: any;
        try {
          ({ body: response } = await gate.submit(
            () => ctx.api.call(command.method, expandPath(command.path, unit.prep.path), { query: unit.prep.query, body: { ...unit.body, async: true } }),
            () => units.length - tried
          ));
        } finally {
          tried++;
        }
        outcome.job_id = response?.id;
        recordEstimate(ctx.project, response?.id, unit.prep.price.credits);
        noteJob(response?.id);
        const job = TERMINAL.includes(response?.status) ? response : await watcher.wait(String(response?.id));
        const before = opts.reuse && job.status === "succeeded" && ctx.globals.download ? savedBefore(ctx, job.id) : [];
        const saved = await saveResult(quietCtx, job, unit.prep.label, unit.naming, before);
        bookkeep(ctx, job, saved, unit.prep, variationSet);
        Object.assign(outcome, {
          status: job.status,
          job_id: job.id,
          credits_charged: job.credits_charged,
          files: saved.files,
          urls: saved.urls,
          sheet: saved.sheet,
          ...(saved.files.length && saved.files.every(f => f.reused) ? { already_saved: true } : {}),
          error: job.status === "succeeded" ? undefined : { message: job.error?.message || job.status, exit_code: job.status === "canceled" ? EXIT.JOB_CANCELED : EXIT.JOB_FAILED }
        });
      } catch (err) {
        const e = err instanceof CliError ? err : new CliError(String((err as Error)?.message || err));
        outcome.error = { message: e.message, exit_code: e.exitCode };
        // A full queue that would not clear fails the rest one by one (the
        // gate gives up on them at once), so the run still reports each.
        if (FATAL.includes(e.exitCode) && !isQueueFull(e)) fatal = fatal || e;
      }
      done++;
      if (outcome.status !== "succeeded") failed++;
      if (!s && !ctx.globals.quiet) {
        const mark = outcome.status === "succeeded" ? "✓" : "✗";
        const tail = outcome.error ? `: ${outcome.error.message}` : outcome.already_saved ? ": already saved" : "";
        process.stderr.write(`[${done}/${units.length}] ${mark} ${outcome.label}${outcome.job_id ? ` (${outcome.job_id})` : ""}${tail}\n`);
      }
      return outcome;
    }, () => !!fatal);
    if (fatal) throw fatal;
    return outcomes;
  } finally {
    if (ticker) clearInterval(ticker);
    s?.stop();
  }
}

const FATAL: number[] = [EXIT.AUTH, EXIT.CREDITS, EXIT.UPGRADE_REQUIRED, EXIT.RATE_LIMITED];

// The exit code for a multi-job run where some failed: a job failure when any
// job ran, otherwise the commonest reason nothing ran.
function failureCode(outcomes: UnitOutcome[]): number {
  if (outcomes.some(o => o.job_id)) return EXIT.JOB_FAILED;
  const counts = new Map<number, number>();
  for (const o of outcomes) if (o.error) counts.set(o.error.exit_code, (counts.get(o.error.exit_code) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? EXIT.ERROR;
}

const sumCharged = (outcomes: UnitOutcome[]) =>
  Math.round(outcomes.reduce((sum, o) => sum + (typeof o.credits_charged === "number" ? o.credits_charged : 0), 0) * 100) / 100;

// ─── Variations: --n ─────────────────────────────────────────────────────────

// N of the same request. Where the API takes `n` (images) one job makes up to
// its maximum; beyond that, and everywhere else, N jobs run side by side.
// Files are numbered -v1..-vN and logged as one variation set. A person then
// picks which to keep; the rest move to <out>/.discarded.
export async function runVariations(ctx: Ctx, prep: Prepared, n: number): Promise<number> {
  const { command } = prep;
  const native = command.fields.find(f => f.name === "n" && f.in === "body" && (f.type === "integer" || f.type === "number"));
  const nativeMax = native ? Math.max(1, native.maximum || 1) : 1;
  const chunks: { offset: number; count: number }[] = [];
  for (let offset = 0; offset < n; offset += nativeMax) chunks.push({ offset, count: Math.min(nativeMax, n - offset) });
  const set = crypto.randomBytes(4).toString("hex");
  const preps = chunks.map(c => {
    const body = native ? { ...prep.body, n: c.count } : { ...prep.body };
    delete (body as any).async;
    return { ...prep, body, price: estimatePrice(command, body) };
  });
  const total = totalOf(preps.map(p => p.price));
  const label = `${prep.label} ×${n}`;
  if (ctx.globals.dryRun) {
    return dryRun(ctx, label, total, [{ label: prep.label, count: n, price: estimatePrice(command, native ? { ...prep.body, n: 1 } : prep.body) }]);
  }
  await guard(ctx, total, true);
  ctx.api.requireKey();
  // Upload local files once; every job reuses the URLs.
  const uploaded = await uploadLocalFiles(ctx, command, prep.body);
  // The API dedupes by request_id, so jobs sharing the caller's id would all
  // come back as the first one. Each job gets <id>-v<its first variation>;
  // a single job keeps the id as given.
  const requestId = typeof uploaded.request_id === "string" && uploaded.request_id ? uploaded.request_id : undefined;
  const units: Unit[] = preps.map((p, i) => {
    const { offset, count } = chunks[i];
    const base = prep.name || `${command.operationId}-${set}`;
    const body: Record<string, unknown> = native ? { ...uploaded, n: count } : { ...uploaded };
    if (requestId && preps.length > 1) body.request_id = `${requestId}-v${offset + 1}`;
    return {
      prep: p,
      body,
      naming: native
        ? { prefix: base, suffix: (j: number) => (j < count ? `-v${offset + j + 1}` : `-x${j + 1}`), variationOf: (j: number) => (j >= 0 && j < count ? offset + j + 1 : undefined) }
        : { prefix: `${base}-v${offset + 1}`, variationOf: () => offset + 1 }
    };
  });
  ctx.log(`Submitting ${label}`);
  const outcomes = await runUnits(ctx, units, label, Math.min(4, units.length), set);
  const files = outcomes.flatMap(o => o.files);
  const urls = outcomes.flatMap(o => o.urls);
  const ok = outcomes.filter(o => o.status === "succeeded");
  // Variation v was made by the job of the chunk holding it. It counts as made
  // when that job returned it, saved as a file or (--no-download) as a URL.
  const variations = Array.from({ length: n }, (_, i) => i + 1).map(v => {
    const o = outcomes[chunks.findIndex(c => v > c.offset && v <= c.offset + c.count)];
    const vUrls = urls.filter(u => u.variation === v && !u.normal_map).map(u => u.url);
    const mapUrls = urls.filter(u => u.variation === v && u.normal_map).map(u => u.url);
    const vFiles = files.filter(f => f.variation === v && !f.normal_map).map(f => f.path);
    const maps = files.filter(f => f.variation === v && f.normal_map).map(f => f.path);
    const made = o?.status === "succeeded" && (vFiles.length > 0 || vUrls.length > 0);
    return {
      variation: v,
      job_id: o?.job_id,
      status: made ? "succeeded" : o?.status === "succeeded" ? "failed" : o?.status || "failed",
      files: vFiles,
      ...(maps.length ? { normal_maps: maps } : {}),
      ...(vUrls.length ? { urls: vUrls } : {}),
      ...(mapUrls.length ? { normal_map_urls: mapUrls } : {}),
      error: made ? undefined : o?.error
    };
  });

  let kept: number[] | undefined;
  if (!ctx.jsonOut) {
    const made = variations.filter(v => v.status === "succeeded").length;
    process.stdout.write(`${ok.length ? "✓" : "✗"} ${label}: ${made} of ${n} variations ${ctx.globals.download ? "saved" : "made"} (${formatCredits(sumCharged(outcomes))})\n`);
    for (const v of variations) {
      const got = v.files.length ? [...v.files, ...(v.normal_maps || [])] : [...(v.urls || []), ...(v.normal_map_urls || [])];
      process.stdout.write(`  v${v.variation}: ${got.length ? got.join(", ") : `failed${v.error ? `: ${v.error.message}` : ""}`}\n`);
    }
    if (ctx.vis.enabled && !canShowImages()) {
      if (variations.some(v => v.files.some(p => IMAGE_EXT.test(p)))) process.stderr.write(`${previewSkipped()}\n`);
    } else if (ctx.vis.enabled) {
      // Numbered, one after another; a spritesheet plays.
      const sheets = new Set(outcomes.map(o => o.sheet).filter(Boolean));
      for (const v of variations) {
        const still = v.files.find(p => sheets.has(p)) || v.files.find(p => IMAGE_EXT.test(p));
        if (!still) continue;
        process.stderr.write(`v${v.variation}\n`);
        await previewFile(still, ctx.vis);
      }
    }
    const saved = variations.filter(v => v.files.length);
    if (saved.length > 1 && canAsk(ctx)) kept = await pickVariations(ctx, saved.map(v => v.variation), n, set);
  } else {
    printJson(
      {
        variation_set: set,
        n,
        credits_charged: sumCharged(outcomes),
        variations,
        files: files.map(f => ({ path: f.path, absolute_path: path.resolve(f.path), variation: f.variation, ...(f.normal_map ? { normal_map: true } : {}) })),
        ...(urls.length ? { urls } : {})
      },
      prettyJson(ctx)
    );
  }
  if (kept) ctx.log(`Kept ${kept.map(v => `v${v}`).join(", ")}.`);
  return ok.length ? EXIT.OK : failureCode(outcomes);
}

export function parsePick(answer: string, available: number[]): number[] | undefined {
  const a = answer.trim().toLowerCase();
  if (!a || a === "all" || a === "a") return available;
  const picked = new Set<number>();
  for (const part of a.split(/[\s,]+/).filter(Boolean)) {
    const range = /^v?(\d+)(?:-v?(\d+))?$/.exec(part);
    if (!range) return undefined;
    const from = Number(range[1]);
    const to = Number(range[2] || range[1]);
    for (let v = Math.min(from, to); v <= Math.max(from, to); v++) if (available.includes(v)) picked.add(v);
  }
  return picked.size ? [...picked].sort((x, y) => x - y) : undefined;
}

async function pickVariations(ctx: Ctx, available: number[], n: number, set: string): Promise<number[]> {
  const answer = await ask(`Keep which? [1-${n}, all] `, "all");
  const keep = parsePick(answer, available) || available;
  const drop = available.filter(v => !keep.includes(v));
  if (drop.length) discardVariations(ctx, set, drop);
  return keep;
}

// Moves the variations not kept to <out>/.discarded and notes it in the log.
export function discardVariations(ctx: Ctx, set: string, variations: number[]) {
  const log = logFile(ctx.project, ctx.outDir);
  const logDir = path.dirname(log);
  const bin = path.join(ctx.outDir, ".discarded");
  fs.mkdirSync(bin, { recursive: true });
  updateAssets(log, entries => {
    for (const e of entries) {
      if (e.variation_set !== set || e.variation === undefined || !variations.includes(e.variation)) continue;
      const from = path.resolve(logDir, e.file);
      if (!fs.existsSync(from)) continue;
      const to = path.join(bin, path.basename(from));
      fs.renameSync(from, to);
      e.file = path.relative(logDir, to);
      e.discarded = true;
    }
    return entries;
  });
  ctx.log(`Moved ${variations.map(v => `v${v}`).join(", ")} to ${path.relative(process.cwd(), bin) || bin}`);
}

// ─── Batch ───────────────────────────────────────────────────────────────────

export async function runBatch(ctx: Ctx, preps: Prepared[], limit: number): Promise<number> {
  const total = totalOf(preps.map(p => p.price));
  const label = `batch of ${preps.length}`;
  if (ctx.globals.dryRun) {
    return dryRun(ctx, label, total, preps.map(p => ({ label: p.label, count: 1, price: p.price })));
  }
  await guard(ctx, total, true);
  ctx.api.requireKey();
  const units: Unit[] = [];
  for (const p of preps) units.push({ prep: p, body: await uploadLocalFiles(ctx, p.command, p.body), ...(p.name ? { naming: { prefix: p.name } } : {}) });
  ctx.log(`Submitting ${label} (${limit} at a time)`);
  const outcomes = await runUnits(ctx, units, label, limit, undefined, { reuse: true });
  const ok = outcomes.filter(o => o.status === "succeeded").length;
  const summary = { total: outcomes.length, succeeded: ok, failed: outcomes.length - ok, credits_charged: sumCharged(outcomes) };
  if (ctx.jsonOut) {
    printJson(
      {
        results: outcomes.map(o => ({
          index: o.index,
          command: o.label,
          status: o.status,
          job_id: o.job_id,
          credits_charged: o.credits_charged,
          files: o.files.map(f => f.path),
          ...(o.urls.length ? { urls: o.urls.map(u => u.url) } : {}),
          ...(o.already_saved ? { already_saved: true } : {}),
          error: o.error
        })),
        summary
      },
      prettyJson(ctx)
    );
  } else {
    for (const o of outcomes) {
      process.stdout.write(`${o.status === "succeeded" ? "✓" : "✗"} [${o.index + 1}] ${o.label}${o.error ? `: ${o.error.message}` : o.already_saved ? " (already saved)" : ""}\n`);
      for (const f of o.files) process.stdout.write(`    ${f.path}\n`);
      for (const u of o.urls) process.stdout.write(`    ${u.url}\n`);
    }
    process.stdout.write(`${summary.succeeded} of ${summary.total} succeeded (${formatCredits(summary.credits_charged)})\n`);
  }
  return summary.failed ? failureCode(outcomes) : EXIT.OK;
}
