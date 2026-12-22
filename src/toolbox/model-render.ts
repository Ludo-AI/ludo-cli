import type { Image } from "../tty/png.js";
import { decodePng, isPng, MAX_TOOLBOX_PIXELS } from "../tty/png.js";
import { decodeJpeg, isJpeg } from "../tty/jpeg.js";
import { decodeWebp, isWebp } from "../tty/webp.js";
import { apply, bufferBytes, Compressed, ModelError, multiply, readAccessor, sceneGraph, worldMatrices, type Loaded, type Mat } from "./model.js";

// A small software renderer for `ludo toolbox model contact`: the scene a
// glTF draws, in its rest pose, from one side at a time. Orthographic, a
// depth buffer, base colour (texture, factor and vertex colours), emission,
// and one light over the viewer's shoulder. It is for seeing what a model is
// and whether something is wrong with it, not for how a game will light it.

interface Material {
  factor: number[]; // linear RGBA
  emissive: number[];
  texture?: Texture;
  glow?: Texture;
  mode: "OPAQUE" | "MASK" | "BLEND";
  cutoff: number;
}

interface Texture {
  image: Image;
  set: number; // which TEXCOORD
  wrap: [number, number];
  transform?: { offset: number[]; scale: number[]; rotation: number };
}

interface Mesh {
  positions: Float32Array; // world space, 3 a vertex
  normals?: Float32Array;
  uvs: (Float32Array | undefined)[];
  colours?: Float32Array; // 4 a vertex, linear
  triangles: Uint32Array;
  material: Material;
}

export interface Scene {
  meshes: Mesh[];
  min: number[];
  max: number[];
  triangles: number;
  notes: string[];
}

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
const toSrgb = (v: number) => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)));

type Json = Record<string, any>;

// Textures drawn far smaller than they are sparkle: averaged down first.
const TEXTURE_SIDE = 1024;
function shrink(img: Image): Image {
  const n = Math.ceil(Math.max(img.width, img.height) / TEXTURE_SIDE);
  if (n < 2) return img;
  const [w, h] = [Math.max(1, Math.floor(img.width / n)), Math.max(1, Math.floor(img.height / n))];
  const [nx, ny] = [Math.min(n, img.width), Math.min(n, img.height)];
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0, 0];
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) for (let c = 0; c < 4; c++) sum[c] += img.rgba[((y * n + j) * img.width + x * n + i) * 4 + c];
      for (let c = 0; c < 4; c++) rgba[(y * w + x) * 4 + c] = Math.round(sum[c] / (nx * ny));
    }
  }
  return { width: w, height: h, rgba };
}

function decode(bytes: Uint8Array): Image {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isPng(buf)) {
    const png = decodePng(buf);
    if (!png) throw new Error("its PNG is broken");
    return png;
  }
  if (isJpeg(buf)) return decodeJpeg(buf, { maxPixels: MAX_TOOLBOX_PIXELS });
  if (isWebp(buf)) return decodeWebp(buf, { maxPixels: MAX_TOOLBOX_PIXELS }).frames[0];
  throw new Error("a texture format it does not read");
}

export function loadScene(m: Loaded): Scene {
  const j = m.json as Json;
  const notes = new Set<string>();
  const images = new Map<number, Image | undefined>();
  const imageOf = (index: number): Image | undefined => {
    if (!images.has(index)) {
      let out: Image | undefined;
      try {
        const i = j.images?.[index];
        let bytes: Uint8Array | undefined;
        if (i?.bufferView !== undefined) {
          const v = j.bufferViews[i.bufferView];
          bytes = bufferBytes(m, v.buffer)?.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
        } else if (i?.uri) bytes = bufferBytes({ ...m, json: { buffers: [{ uri: i.uri, byteLength: 0 }] } }, 0);
        if (!bytes) throw new Error("its file is missing");
        out = shrink(decode(bytes));
      } catch (err) {
        notes.add(`texture ${index} is not drawn: ${(err as Error).message}`);
      }
      images.set(index, out);
    }
    return images.get(index);
  };
  const textureOf = (ref: Json | undefined): Texture | undefined => {
    const t = ref && j.textures?.[ref.index];
    if (!t) return undefined;
    const source = t.extensions?.EXT_texture_webp?.source ?? t.source;
    if (source === undefined) {
      notes.add("a texture is in a format it does not read (KTX2), so it is not drawn");
      return undefined;
    }
    const image = imageOf(source);
    if (!image) return undefined;
    const s = j.samplers?.[t.sampler] ?? {};
    const tr = ref.extensions?.KHR_texture_transform;
    return { image, set: tr?.texCoord ?? ref.texCoord ?? 0, wrap: [s.wrapS ?? 10497, s.wrapT ?? 10497], transform: tr && { offset: tr.offset ?? [0, 0], scale: tr.scale ?? [1, 1], rotation: tr.rotation ?? 0 } };
  };
  const materials = new Map<number, Material>();
  const materialOf = (index: number | undefined): Material => {
    const key = index ?? -1;
    let out = materials.get(key);
    if (!out) {
      const mat: Json = (index !== undefined && j.materials?.[index]) || {};
      const pbr = mat.pbrMetallicRoughness ?? {};
      const strength = mat.extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1;
      out = {
        factor: pbr.baseColorFactor ?? [1, 1, 1, 1],
        emissive: (mat.emissiveFactor ?? [0, 0, 0]).map((v: number) => v * Math.min(1, strength)),
        texture: textureOf(pbr.baseColorTexture),
        glow: textureOf(mat.emissiveTexture),
        mode: mat.alphaMode ?? "OPAQUE",
        cutoff: mat.alphaCutoff ?? 0.5
      };
      materials.set(key, out);
    }
    return out;
  };

  const graph = sceneGraph(m.json);
  const world = worldMatrices(m.json, graph);
  const scene: Scene = { meshes: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], triangles: 0, notes: [] };
  let compressed: Error | undefined;
  for (const n of graph.order) {
    const node = j.nodes[n];
    if (node.mesh === undefined) continue;
    const skin = node.skin === undefined ? undefined : j.skins?.[node.skin];
    let joints: Mat[] | undefined;
    for (const prim of j.meshes?.[node.mesh]?.primitives ?? []) {
      const mode = prim.mode ?? 4;
      if (mode < 4 || prim.attributes?.POSITION === undefined) continue; // points and lines
      if (prim.extensions?.KHR_draco_mesh_compression) {
        compressed ??= new Compressed("its mesh is compressed (KHR_draco_mesh_compression)");
        continue;
      }
      try {
        const get = (name: string) => (prim.attributes[name] === undefined ? undefined : readAccessor(m, prim.attributes[name]));
        const pos = get("POSITION")!;
        const count = pos.count;
        const [jointIds, weights] = [skin && get("JOINTS_0"), skin && get("WEIGHTS_0")];
        if (skin && jointIds && weights && !joints) {
          const inverse = skin.inverseBindMatrices === undefined ? undefined : readAccessor(m, skin.inverseBindMatrices).values;
          joints = skin.joints.map((node: number, k: number) => {
            const w = world[node] ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
            return inverse ? multiply(w, Array.from(inverse.subarray(k * 16, k * 16 + 16))) : w;
          });
        }
        const nrm = get("NORMAL");
        const positions = new Float32Array(count * 3);
        const normals = nrm && new Float32Array(count * 3);
        for (let v = 0; v < count; v++) {
          let mat = world[n];
          if (joints && jointIds && weights) {
            // A skinned vertex goes where its joints take it; the mesh's own node does not count.
            mat = new Array(16).fill(0);
            let total = 0;
            for (let k = 0; k < 4; k++) {
              const w = weights.values[v * weights.size + k];
              const jm = w ? joints[jointIds.values[v * jointIds.size + k]] : undefined;
              if (!jm) continue;
              total += w;
              for (let e = 0; e < 16; e++) mat[e] += jm[e] * w;
            }
            if (!total) mat = world[n];
            else if (Math.abs(total - 1) > 1e-3) mat = mat.map(e => e / total);
          }
          const p = apply(mat, [pos.values[v * 3], pos.values[v * 3 + 1], pos.values[v * 3 + 2]]);
          positions.set(p, v * 3);
          for (let k = 0; k < 3; k++) {
            if (p[k] < scene.min[k]) scene.min[k] = p[k];
            if (p[k] > scene.max[k]) scene.max[k] = p[k];
          }
          if (normals) {
            // By the cofactors, so a squashed or mirrored node keeps its normals.
            const [x, y, z] = [nrm!.values[v * 3], nrm!.values[v * 3 + 1], nrm!.values[v * 3 + 2]];
            const [a, b, c, d, e, f, g, h, i] = [mat[0], mat[1], mat[2], mat[4], mat[5], mat[6], mat[8], mat[9], mat[10]];
            normals[v * 3] = (e * i - f * h) * x + (c * h - b * i) * y + (b * f - c * e) * z;
            normals[v * 3 + 1] = (f * g - d * i) * x + (a * i - c * g) * y + (c * d - a * f) * z;
            normals[v * 3 + 2] = (d * h - e * g) * x + (b * g - a * h) * y + (a * e - b * d) * z;
          }
        }
        const colour = get("COLOR_0");
        let colours: Float32Array | undefined;
        if (colour) {
          colours = new Float32Array(count * 4).fill(1);
          for (let v = 0; v < count; v++) for (let k = 0; k < colour.size; k++) colours[v * 4 + k] = colour.values[v * colour.size + k];
        }
        const index = prim.indices === undefined ? Uint32Array.from({ length: count }, (_, i) => i) : Uint32Array.from(readAccessor(m, prim.indices).values);
        const triangles = mode === 4 ? index.subarray(0, index.length - (index.length % 3)) : unroll(index, mode);
        if (triangles.some(i => i >= count)) throw new ModelError("a triangle names a vertex there is none of");
        scene.meshes.push({ positions, normals, uvs: [get("TEXCOORD_0")?.values, get("TEXCOORD_1")?.values], colours, triangles, material: materialOf(prim.material) });
        scene.triangles += triangles.length / 3;
      } catch (err) {
        if (!(err instanceof Compressed)) throw err;
        compressed ??= new Compressed(`its mesh is ${err.message}`);
      }
    }
  }
  if (!scene.meshes.length) throw compressed ?? new ModelError("it has no mesh to draw");
  if (compressed) notes.add(`part of the model is not drawn: ${compressed.message}`);
  if (!scene.min.concat(scene.max).every(Number.isFinite)) throw new ModelError("its vertices are not numbers");
  scene.notes = [...notes];
  return scene;
}

// Strips (5) and fans (6) as separate triangles.
function unroll(index: Uint32Array, mode: number): Uint32Array {
  const out: number[] = [];
  for (let i = 2; i < index.length; i++) {
    if (mode === 6) out.push(index[0], index[i - 1], index[i]);
    else if (i % 2) out.push(index[i - 1], index[i - 2], index[i]);
    else out.push(index[i - 2], index[i - 1], index[i]);
  }
  return Uint32Array.from(out);
}

// Where the viewer stands, seen from the model, and which way is up. glTF's
// front is +Z, so a model facing it has its left side on +X.
const D = Math.SQRT1_2;
export const VIEWS: Record<string, { from: number[]; up: number[] }> = {
  front: { from: [0, 0, 1], up: [0, 1, 0] },
  "three-quarter": { from: [D * 0.9, 0.436, D * 0.9], up: [0, 1, 0] },
  left: { from: [1, 0, 0], up: [0, 1, 0] },
  back: { from: [0, 0, -1], up: [0, 1, 0] },
  right: { from: [-1, 0, 0], up: [0, 1, 0] },
  top: { from: [0, 1, 0], up: [0, 0, -1] },
  bottom: { from: [0, -1, 0], up: [0, 0, 1] }
};

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: number[]) => {
  const l = Math.hypot(...v) || 1;
  return v.map(x => x / l);
};

export function basis(view: string) {
  const { from, up } = VIEWS[view];
  const toward = unit(from);
  const right = unit(cross(up, toward));
  return { toward, right, up: cross(toward, right) };
}

/** The half-size that holds the scene from each of these sides, so every view shares one scale. */
export function reach(s: Scene, views: string[]): number {
  const half = s.min.map((v, k) => (s.max[k] - v) / 2);
  return Math.max(1e-9, ...views.flatMap(v => [basis(v).right, basis(v).up].map(a => Math.abs(a[0]) * half[0] + Math.abs(a[1]) * half[1] + Math.abs(a[2]) * half[2])));
}

const wrapped = (t: number, mode: number) => {
  if (mode === 33071) return t < 0 ? 0 : t > 1 ? 1 : t;
  const f = t - Math.floor(t);
  return mode === 33648 && Math.floor(t) % 2 ? 1 - f : f;
};

const OVER = 2; // samples per pixel, each way

export function render(s: Scene, view: string, size: number, half: number): Image {
  const { toward, right, up } = basis(view);
  const centre = s.min.map((v, k) => (v + s.max[k]) / 2);
  const N = size * OVER;
  const scale = (N * 0.47) / half;
  const depth = new Float32Array(N * N).fill(-Infinity);
  const colour = new Float32Array(N * N * 4); // linear, premultiplied
  const light = unit([0, 1, 2].map(k => toward[k] + 0.55 * up[k] - 0.45 * right[k]));

  const draw = (mesh: Mesh, blended: boolean) => {
    const { positions, normals, colours, triangles, material: mat } = mesh;
    const uv = mat.texture && mesh.uvs[mat.texture.set];
    const guv = mat.glow && mesh.uvs[mat.glow.set];
    const n = positions.length / 3;
    const [sx, sy, sz] = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    for (let v = 0; v < n; v++) {
      const [x, y, z] = [positions[v * 3] - centre[0], positions[v * 3 + 1] - centre[1], positions[v * 3 + 2] - centre[2]];
      sx[v] = N / 2 + (x * right[0] + y * right[1] + z * right[2]) * scale;
      sy[v] = N / 2 - (x * up[0] + y * up[1] + z * up[2]) * scale;
      sz[v] = x * toward[0] + y * toward[1] + z * toward[2];
    }
    const texel = (t: Texture, set: Float32Array, a: number, b: number, c: number, wa: number, wb: number, wc: number) => {
      let u = set[a * 2] * wa + set[b * 2] * wb + set[c * 2] * wc;
      let v = set[a * 2 + 1] * wa + set[b * 2 + 1] * wb + set[c * 2 + 1] * wc;
      if (t.transform) {
        const { offset, scale: k, rotation } = t.transform;
        const [cu, cv] = [u * k[0], v * k[1]];
        u = Math.cos(rotation) * cu + Math.sin(rotation) * cv + offset[0];
        v = -Math.sin(rotation) * cu + Math.cos(rotation) * cv + offset[1];
      }
      const { width, height } = t.image;
      return (Math.min(height - 1, Math.floor(wrapped(v, t.wrap[1]) * height)) * width + Math.min(width - 1, Math.floor(wrapped(u, t.wrap[0]) * width))) * 4;
    };
    for (let i = 0; i < triangles.length; i += 3) {
      const [a, b, c] = [triangles[i], triangles[i + 1], triangles[i + 2]];
      const area = (sx[b] - sx[a]) * (sy[c] - sy[a]) - (sx[c] - sx[a]) * (sy[b] - sy[a]);
      if (!area) continue;
      const x0 = Math.max(0, Math.ceil(Math.min(sx[a], sx[b], sx[c]) - 0.5));
      const x1 = Math.min(N - 1, Math.floor(Math.max(sx[a], sx[b], sx[c]) - 0.5));
      const y0 = Math.max(0, Math.ceil(Math.min(sy[a], sy[b], sy[c]) - 0.5));
      const y1 = Math.min(N - 1, Math.floor(Math.max(sy[a], sy[b], sy[c]) - 0.5));
      if (x1 < x0 || y1 < y0) continue;
      // The face's own normal, for a mesh with none and to turn the others outward.
      const p = (v: number, k: number) => positions[v * 3 + k];
      const face = unit(cross([p(b, 0) - p(a, 0), p(b, 1) - p(a, 1), p(b, 2) - p(a, 2)], [p(c, 0) - p(a, 0), p(c, 1) - p(a, 1), p(c, 2) - p(a, 2)]));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const [px, py] = [x + 0.5, y + 0.5];
          const wb = ((px - sx[a]) * (sy[c] - sy[a]) - (sx[c] - sx[a]) * (py - sy[a])) / area;
          const wc = ((sx[b] - sx[a]) * (py - sy[a]) - (px - sx[a]) * (sy[b] - sy[a])) / area;
          const wa = 1 - wb - wc;
          if (wa < -1e-6 || wb < -1e-6 || wc < -1e-6) continue;
          const z = sz[a] * wa + sz[b] * wb + sz[c] * wc;
          const at = y * N + x;
          if (z <= depth[at]) continue;
          let [r, g, bl, al] = [mat.factor[0], mat.factor[1], mat.factor[2], mat.factor[3] ?? 1];
          if (mat.texture && uv) {
            const o = texel(mat.texture, uv, a, b, c, wa, wb, wc);
            const px4 = mat.texture.image.rgba;
            r *= LINEAR[px4[o]];
            g *= LINEAR[px4[o + 1]];
            bl *= LINEAR[px4[o + 2]];
            al *= px4[o + 3] / 255;
          }
          if (colours) {
            const mix = (k: number) => colours[a * 4 + k] * wa + colours[b * 4 + k] * wb + colours[c * 4 + k] * wc;
            r *= mix(0);
            g *= mix(1);
            bl *= mix(2);
            al *= mix(3);
          }
          if (mat.mode === "MASK" && al < mat.cutoff) continue;
          if (mat.mode !== "BLEND") al = 1;
          if (al <= 0) continue;
          let nx = face[0], ny = face[1], nz = face[2];
          if (normals) {
            nx = normals[a * 3] * wa + normals[b * 3] * wb + normals[c * 3] * wc;
            ny = normals[a * 3 + 1] * wa + normals[b * 3 + 1] * wb + normals[c * 3 + 1] * wc;
            nz = normals[a * 3 + 2] * wa + normals[b * 3 + 2] * wb + normals[c * 3 + 2] * wc;
          }
          const l = Math.hypot(nx, ny, nz) || 1;
          let lit = (nx * light[0] + ny * light[1] + nz * light[2]) / l;
          if (nx * toward[0] + ny * toward[1] + nz * toward[2] < 0) lit = -lit; // a back face, seen from behind
          const shade = 0.32 + 0.78 * Math.max(0, lit);
          let [er, eg, eb] = mat.emissive;
          if (mat.glow && guv && er + eg + eb > 0) {
            const o = texel(mat.glow, guv, a, b, c, wa, wb, wc);
            er *= LINEAR[mat.glow.image.rgba[o]];
            eg *= LINEAR[mat.glow.image.rgba[o + 1]];
            eb *= LINEAR[mat.glow.image.rgba[o + 2]];
          }
          const o = at * 4;
          const keep = blended ? 1 - al : 0;
          colour[o] = Math.min(1, r * shade + er) * al + colour[o] * keep;
          colour[o + 1] = Math.min(1, g * shade + eg) * al + colour[o + 1] * keep;
          colour[o + 2] = Math.min(1, bl * shade + eb) * al + colour[o + 2] * keep;
          colour[o + 3] = al + colour[o + 3] * keep;
          if (!blended) depth[at] = z;
        }
      }
    }
  };
  for (const mesh of s.meshes) if (mesh.material.mode !== "BLEND") draw(mesh, false);
  for (const mesh of s.meshes) if (mesh.material.mode === "BLEND") draw(mesh, true);

  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let j = 0; j < OVER; j++) for (let i = 0; i < OVER; i++) for (let k = 0; k < 4; k++) sum[k] += colour[((y * OVER + j) * N + x * OVER + i) * 4 + k];
      if (!sum[3]) continue;
      const o = (y * size + x) * 4;
      for (let k = 0; k < 3; k++) rgba[o + k] = toSrgb(sum[k] / sum[3]);
      rgba[o + 3] = Math.round((sum[3] / (OVER * OVER)) * 255);
    }
  }
  return { width: size, height: size, rgba };
}
