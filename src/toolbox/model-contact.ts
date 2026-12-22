import path from "node:path";
import { because, CliError, EXIT } from "../errors.js";
import { printJson, type Ctx } from "../generate.js";
import type { Image } from "../tty/png.js";
import { textFlag, positiveInt } from "./flags.js";
import { expandFiles } from "./inputs.js";
import { baseOf, freeName, shown, writePng } from "./io.js";
import { ModelError, readGltf } from "./model.js";
import { basis, loadScene, reach, render, VIEWS } from "./model-render.js";
import { drawImageContact, MAX_SIDE } from "./preview.js";
import { readInput } from "./read-file.js";
import { noteInput } from "../telemetry.js";
import { hint, TOOLS, type ToolCall } from "./registry.js";

// `ludo toolbox model contact`: a picture of a 3D model, for an agent that
// can look at a PNG and not at a GLB.

const ONE = ["front", "three-quarter", "left", "back", "right", "top"];
const MANY = ["three-quarter"];
const SHORT: Record<string, string> = { "3/4": "three-quarter", quarter: "three-quarter", threequarter: "three-quarter", side: "left", rear: "back", iso: "three-quarter" };
const MAX_CELLS = 64;

const usage = (message: string, hintText?: string) => new CliError(message, EXIT.USAGE, hintText);

function viewsFlag(call: ToolCall): string[] | undefined {
  const raw = textFlag(call, "--views");
  if (raw === undefined) return undefined;
  if (raw.trim() === "all") return Object.keys(VIEWS);
  const views = raw.split(",").map(v => v.trim().toLowerCase()).filter(Boolean).map(v => SHORT[v] ?? v);
  const bad = views.find(v => !Object.hasOwn(VIEWS, v));
  if (!views.length || bad) throw usage(`--views takes ${Object.keys(VIEWS).join(", ")} or all, with commas between (got "${raw}")`);
  return [...new Set(views)];
}

TOOLS.push({
  group: "model",
  name: "contact",
  files: "model",
  args: "<models...>",
  summary: "One PNG of a 3D model from several sides, or of several models, to look at them",
  details: [
    "For an agent, which can look at a PNG and not at a GLB: is it the right thing, whole, the right way",
    "up, textured? One model is drawn from the front, three-quarter, left, back, right and top; several",
    "(or a folder, or a pattern) from three-quarter, one cell each. --views picks the sides.",
    "Front is glTF's: the side facing +Z. Left and right are the model's own. A model that shows its",
    "back under \"front\" was made facing the other way (`ludo toolbox model info` says so for a rig).",
    "Every side of a model is drawn at one scale, in its rest pose, with its textures and colours under a",
    "plain light: how it looks in a game depends on the game's. Reads .glb and .gltf; a mesh compressed",
    "with meshopt or Draco is not drawn."
  ],
  flags: [
    { flag: "--views", value: "sides", description: "front, three-quarter, left, back, right, top, bottom or all, like front,back", aliases: ["--view", "--angles", "--sides"] },
    { flag: "--cell", value: "px", description: "Each picture's side, 64 to 1024 (default 320)", aliases: ["--size", "--cell-size"] },
    { flag: "--cols", value: "n", description: "Pictures per row (default: whatever shows them largest)", aliases: ["--columns"] }
  ],
  async run(ctx: Ctx, call: ToolCall) {
    const { files } = expandFiles(call.args, "model");
    if (!files.length) throw usage("Usage: ludo toolbox model contact <model.glb...> [--views front,back]");
    const views = viewsFlag(call) ?? (files.length === 1 ? ONE : MANY);
    const cells = files.length * views.length;
    if (cells > MAX_CELLS) throw usage(`${files.length} models from ${views.length} side${views.length === 1 ? "" : "s"} is ${cells} pictures; the limit is ${MAX_CELLS}`, "Pass fewer models, or one side with --views front.");
    const cell = Math.min(1024, Math.max(64, positiveInt(call, "--cell") ?? 320));
    const cols = positiveInt(call, "--cols");

    const items: { name: string; image: Image; size: string }[] = [];
    const models: { file: string; triangles: number; size: number[]; notes: string[]; first: number; rigged: boolean }[] = [];
    const skipped: { file: string; error: string }[] = [];
    let reason: string | undefined;
    for (const file of files) {
      const buf = readInput(file, "a model");
      noteInput(path.extname(file).slice(1) || "other", false);
      try {
        const model = readGltf(buf, file);
        const scene = loadScene(model);
        const half = reach(scene, views);
        const size = scene.min.map((v, k) => +(scene.max[k] - v).toPrecision(4));
        models.push({ file, triangles: scene.triangles, size, notes: scene.notes, first: items.length + 1, rigged: !!model.json.skins?.length });
        for (const view of views) {
          const { right, up } = basis(view);
          const across = (a: number[]) => +a.reduce((sum, v, k) => sum + Math.abs(v) * (scene.max[k] - scene.min[k]), 0).toPrecision(3);
          items.push({
            name: files.length === 1 ? view : views.length === 1 ? path.basename(file) : `${view} ${path.basename(file)}`,
            image: render(scene, view, cell, half),
            size: view === "three-quarter" ? `${scene.triangles} triangles` : `${across(right)} x ${across(up)} units`
          });
        }
      } catch (err) {
        if (!(err instanceof ModelError || err instanceof TypeError || err instanceof RangeError)) throw err;
        reason = "unreadable";
        skipped.push({ file: shown(file), error: err instanceof ModelError ? err.message : "its data is broken" });
      }
    }
    if (!items.length) {
      const why = skipped.length === 1 ? `Cannot draw ${skipped[0].file}: ${skipped[0].error}` : `None of the ${skipped.length} models could be drawn: ${skipped.map(s => `${s.file}: ${s.error}`).join("; ")}`;
      throw because(reason!, new CliError(why, EXIT.BAD_INPUT, /compressed/.test(why) ? "Draw the file from before it was compressed." : /no mesh/.test(why) ? "An animation file holds a skeleton only; draw the rigged model it was made for." : undefined));
    }
    const title = files.length === 1 ? path.basename(files[0]) : `${models.length} models${skipped.length ? ` (${skipped.length} not drawn)` : ""}`;
    const sheet = drawImageContact(items, { maxSide: Math.max(MAX_SIDE, cell + 64), cell, cols: cols === undefined ? undefined : Math.min(cols, items.length), title });
    const out = freeName(ctx.outDir, ctx.globals.name || (files.length === 1 ? `${baseOf(files[0])}-contact` : "models-contact"), ".png");
    writePng(out, sheet.image);

    const next = models[0].rigged
      ? hint("Animate it with Ludo", `ludo model animate --model ${shown(models[0].file)} --prompt "<what it does>"`)
      : hint("Rig it with Ludo, so it can be animated", `ludo model rig --model ${shown(models[0].file)}`);
    if (ctx.jsonOut) {
      printJson(
        {
          image: shown(out),
          width: sheet.layout.width,
          height: sheet.layout.height,
          views,
          models: models.map(m => ({ model: shown(m.file), triangles: m.triangles, size: m.size, cells: views.map((_, k) => m.first + k), ...(m.notes.length ? { notes: m.notes } : {}) })),
          ...(skipped.length ? { skipped } : {}),
          ...(ctx.globals.quiet ? {} : { hint: next })
        },
        false
      );
    } else {
      for (const m of models) {
        process.stdout.write(`${shown(m.file)}: ${m.triangles} triangles, ${m.size.join(" x ")} (x, y, z)\n`);
        for (const n of m.notes) process.stderr.write(`Note: ${n}\n`);
      }
      for (const s of skipped) process.stdout.write(`Not drawn: ${s.file}: ${s.error}\n`);
      process.stdout.write(`Saved ${shown(out)} (${sheet.layout.width}x${sheet.layout.height})\n`);
      if (!ctx.globals.quiet) process.stderr.write(`Next: ${next.text}: ${next.command}\n`);
    }
    return EXIT.OK;
  }
});
