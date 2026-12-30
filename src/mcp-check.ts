/** A JSON Schema, of which only what the tools use is looked at. */
export type Schema = {
  type?: string | string[]; enum?: unknown[]; anyOf?: Schema[]; items?: Schema; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean | Schema;
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; exclusiveMinimum?: number; minItems?: number; maxItems?: number;
  description?: string;
};
type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const FITS: Record<string, (v: unknown) => boolean> = {
  object: isObject, array: Array.isArray, string: (v) => typeof v === "string", boolean: (v) => typeof v === "boolean",
  number: (v) => typeof v === "number", integer: Number.isInteger, null: (v) => v === null,
};
const typesOf = (s: Schema) => (s.type === undefined ? [] : [s.type].flat());
const fits = (s: Schema, v: unknown) => !s.type || typesOf(s).some((type) => FITS[type]?.(v) ?? true);
const field = (path: string) => (path === "" ? "arguments" : `\`${path}\``);

/** What is wrong with a tool's arguments, in the words of upstream/pkg/mcp/tools.blood, which a model can act on; null when nothing is. */
export function wrong(s: Schema, v: unknown, path = ""): string | null {
  if (s.anyOf) {
    let best: string | null = null, top = -2;
    for (const branch of s.anyOf) {
      const error = wrong(branch, v, path);
      if (error === null) {
        best = null;
        break;
      }
      const score = likeness(branch, v);
      if (score > top) [top, best] = [score, error];
    }
    if (best) return best;
  }
  if (!fits(s, v)) return `${field(path)} must be ${typesOf(s).join(" or ")}`;
  if (s.enum && !s.enum.includes(v)) return `${field(path)} must be one of ${s.enum.join(", ")}`;
  if (typeof v === "string") {
    const { length } = [...v];
    if (s.minLength !== undefined && length < s.minLength) return `${field(path)} ${length === 0 ? "must not be empty" : "is too short"}`;
    if (s.maxLength !== undefined && length > s.maxLength) return `${field(path)} must be at most ${s.maxLength} characters`;
  } else if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum) return `${field(path)} must be at least ${s.minimum}`;
    if (s.maximum !== undefined && v > s.maximum) return `${field(path)} must be at most ${s.maximum}`;
    if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) return `${field(path)} must be greater than ${s.exclusiveMinimum}`;
  } else if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) return `${field(path)} needs at least ${s.minItems} items`;
    if (s.maxItems !== undefined && v.length > s.maxItems) return `${field(path)} takes at most ${s.maxItems} items`;
    for (const [i, item] of v.entries()) {
      const error = s.items && wrong(s.items, item, `${path}[${i}]`);
      if (error) return error;
    }
  } else if (isObject(v)) {
    const under = (key: string) => (path === "" ? key : `${path}.${key}`), known = s.properties ?? {};
    for (const key of s.required ?? []) if (!Object.hasOwn(v, key)) return `\`${under(key)}\` is required`;
    for (const key of Object.keys(v).sort()) {
      const schema = Object.hasOwn(known, key) ? known[key]! : s.additionalProperties;
      if (schema === false) return `unknown property \`${under(key)}\`; allowed: ${Object.keys(known).join(", ")}`;
      const error = isObject(schema) && wrong(schema, v[key], under(key));
      if (error) return error;
    }
  }
  return null;
}

/** How well a value fits a branch of `anyOf`, to report the error of the one that was meant. */
function likeness(s: Schema, v: unknown): number {
  if (!fits(s, v)) return -1;
  if (!isObject(v) || !s.properties) return 0;
  const keys = Object.keys(v), shared = keys.filter((k) => Object.hasOwn(s.properties!, k)).length;
  return shared * 3 - keys.length;
}

const PRESETS: Record<string, [number, number]> = {
  slide: [1920, 1080], "16:9": [1920, 1080], fhd: [1920, 1080], "1080p": [1920, 1080], hd: [1280, 720], "720p": [1280, 720],
  desktop: [1440, 900], tablet: [820, 1180], phone: [390, 844], a4: [1240, 1754], square: [1080, 1080],
};
/** The same with the names of screens in `viewport` and `sizes` as `[w, h]`: Napkin's operations take only those. Checked before, so each name is known. */
export function withSizes(v: unknown, key = ""): unknown {
  if (typeof v === "string" && (key === "viewport" || key === "sizes")) return Object.hasOwn(PRESETS, v.toLowerCase()) ? PRESETS[v.toLowerCase()] : v;
  if (Array.isArray(v)) return v.map((item) => withSizes(item, key === "sizes" ? key : ""));
  return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, child]) => [k, withSizes(child, k)])) : v;
}
