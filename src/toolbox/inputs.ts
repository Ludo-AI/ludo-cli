import fs from "node:fs";
import path from "node:path";
import { because, CliError, EXIT } from "../errors.js";

// Which files a toolbox argument names. A tool says what it reads (`files`),
// and an argument may be a file, a folder of them, or a pattern. A shell on
// macOS and Linux expands `*.png` itself; PowerShell and cmd pass it on as it
// is, and so does a quoted one, so it is expanded here.

export type FileKind = "image" | "audio" | "model" | "video";

const KINDS: Record<FileKind, { ext: RegExp; words: string }> = {
  image: { ext: /\.(png|webp|gif|jpe?g)$/i, words: "PNG, WebP, GIF or JPEG" },
  audio: { ext: /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|aiff?|caf)$/i, words: "sound" },
  model: { ext: /\.(glb|gltf)$/i, words: "GLB or glTF" },
  video: { ext: /\.(mp4|webm|mov|mkv|avi|m4v|gif)$/i, words: "video" }
};

export const MAX_FILES = 1000;

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export const kindOfFile = (file: string): FileKind | undefined => (Object.keys(KINDS) as FileKind[]).find(k => KINDS[k].ext.test(file));

const isDir = (p: string) => {
  try {
    return !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
  } catch {
    return false; // too long a name and the like: the tool that opens it says why
  }
};
const exists = (p: string) => {
  try {
    return !!fs.statSync(p, { throwIfNoEntry: false });
  } catch {
    return false;
  }
};

const MAGIC = /[*?]/;

// A pattern, unless a file is really called that (allowed outside Windows).
// Several file names quoted into one argument ("a.png b.png"). Systems differ on
// a missing one: macOS and Linux may call it too long, Windows just not found.
export const isQuotedList = (arg: string) => /\.(png|webp|gif|jpe?g)[\s,]+\S.*\.(png|webp|gif|jpe?g)\s*$/is.test(arg);

export const isPattern = (arg: string) => MAGIC.test(arg) && !exists(arg);

const segment = (s: string) => new RegExp(`^${s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, process.platform === "win32" ? "i" : "");

/** The files a pattern matches, in natural order: * and ? within a name, ** for any folders. Hidden names need their dot. */
export function expandPattern(pattern: string): string[] {
  const windows = process.platform === "win32";
  const parts = pattern.split(windows ? /[\\/]+/ : /\/+/);
  let root = "";
  if (parts[0] === "") root = path.sep;
  else if (windows && /^[a-z]:$/i.test(parts[0])) root = parts[0] + path.sep;
  if (root) parts.shift();
  let bases = [root];
  const list = (dir: string) => {
    try {
      return fs.readdirSync(dir || ".", { withFileTypes: true });
    } catch {
      return [];
    }
  };
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (part === "**") {
      const all: string[] = [];
      const walk = (dir: string) => {
        all.push(dir);
        for (const e of list(dir)) if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") walk(path.join(dir, e.name));
      };
      bases.forEach(walk);
      bases = [...new Set(all)];
      return;
    }
    if (!MAGIC.test(part)) {
      bases = bases.map(b => (b ? path.join(b, part) : part)).filter(p => exists(p));
      return;
    }
    const re = segment(part);
    bases = bases.flatMap(b =>
      list(b)
        .filter(e => re.test(e.name) && (part.startsWith(".") || !e.name.startsWith(".")))
        .map(e => path.join(b, e.name))
        .filter(p => (last ? !isDir(p) : isDir(p)))
    );
  });
  return [...new Set(bases)].filter(p => p && !isDir(p)).sort(order.compare);
}

function folderFiles(dir: string, kind: FileKind): string[] {
  const names = fs.readdirSync(dir).filter(f => KINDS[kind].ext.test(f) && !f.startsWith(".")).sort(order.compare);
  // The CLI saves a result as WebP with a PNG copy beside it: one picture.
  const pngs = new Set(names.filter(f => /\.png$/i.test(f)).map(f => f.slice(0, -4)));
  const out = names.filter(f => !/\.webp$/i.test(f) || !pngs.has(f.slice(0, -5)));
  if (!out.length) throw because("no-match", new CliError(`No ${KINDS[kind].words} files in ${dir}`, EXIT.USAGE, "A folder is not searched below its own files; use a pattern like \"assets/**/*.png\" for that."));
  return out.map(f => path.join(dir, f));
}

/** Patterns as the files they match; anything else as it is. */
export function expandPatterns(args: string[]): string[] {
  return args.flatMap(arg => {
    if (!isPattern(arg)) return [arg];
    const found = expandPattern(arg);
    if (!found.length) throw because("no-match", new CliError(`No files match ${arg}`, EXIT.USAGE));
    return found;
  });
}

/**
 * Every file the arguments name, and whether they asked for a set: two or more
 * arguments, a folder or a pattern. The set decides the JSON's shape, not how
 * many files turned up, so a folder that happens to hold one file answers as
 * a folder.
 */
export function expandFiles(args: string[], kind: FileKind): { files: string[]; many: boolean } {
  let many = args.length > 1;
  const files = args.flatMap(arg => {
    if (isPattern(arg)) {
      many = true;
      return expandPatterns([arg]);
    }
    if (isDir(arg)) {
      many = true;
      return folderFiles(arg, kind);
    }
    return [arg];
  });
  const unique = [...new Set(files)];
  if (unique.length > MAX_FILES) throw new CliError(`${unique.length} files is too many for one run; the limit is ${MAX_FILES}`, EXIT.USAGE);
  return { files: unique, many };
}
