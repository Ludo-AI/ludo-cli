import { kindOfFile, type FileKind } from "./inputs.js";
import { TOOLS, type Tool } from "./registry.js";

// The names agents try before they have read `ludo toolbox`: a tool without
// its group (`toolbox slice`), under the wrong one (`toolbox sprite trim`), or
// by another word (`toolbox image resize`). From the names the usage counts
// recorded as unknown, October to December 2026.

const WORDS: Record<string, string> = {
  "loop-check": "loop",
  "contact-sheet": "contact",
  resize: "scale",
  split: "slice",
  inspect: "info",
  loudness: "info",
  bounds: "metrics",
  "sprite-bounds": "metrics",
  pivot: "metrics",
  gaps: "manifest",
  colors: "palette",
  colours: "palette",
  mirror: "flip"
};

/**
 * The tool a name means, when that is certain: the only one called so, or the
 * one that reads the kind of file it was given. Otherwise undefined, with the
 * tools it could be.
 */
export function guessTool(group: string | undefined, name: string, args: string[]): { tool?: Tool; candidates: Tool[] } {
  const word = Object.hasOwn(WORDS, name) ? WORDS[name] : name;
  const named = TOOLS.filter(t => t.name === word);
  if (!named.length) return { candidates: [] };
  const own = named.find(t => t.group === group);
  if (own) return { tool: own, candidates: named };
  if (named.length === 1) return { tool: named[0], candidates: named };
  const given = args.map(kindOfFile).find(k => k);
  const wanted: FileKind | undefined = given ?? (group === "sprite" ? "image" : undefined);
  const fits = wanted ? named.filter(t => t.files === wanted) : [];
  return fits.length === 1 ? { tool: fits[0], candidates: named } : { candidates: named };
}

/** The flag closest to a misspelt one, when one is close. */
export function closest(word: string, known: string[]): string | undefined {
  let best: string | undefined;
  let least = 3;
  for (const k of known) {
    const d = distance(word, k);
    if (d < least) [best, least] = [k, d];
  }
  return best;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
