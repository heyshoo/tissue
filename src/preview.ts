/**
 * What is done to a picture after Napkin drew it (PNG, RGB or RGBA with 8 bits, not interlaced): `withoutPaleEdge`, `partOf`, and
 * a tiny picture of a page for the first answer of the board: 32 pixels wide, 16 colours, about 370 bytes as PNG. The page shows it
 * blurred until the real picture is there.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";

export const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const WIDTH = 32, MOST_HEIGHT = 128, COLOURS = 16;
/** Of the picture before it is made small, in bytes: a larger one would need memory that the drawing engine may have taken. */
const MOST_RAW = 6 * 1024 * 1024;

type Rgb = [number, number, number];

/** Null for what it cannot read or is too large: the page then shows its frame, as for one that was never drawn. */
export function previewOf(png: Uint8Array): Uint8Array<ArrayBuffer> | null {
  try {
    const small = shrink(png);
    return small && pack(small);
  } catch {
    return null;
  }
}

/**
 * `png` without its last column and line where the page fills them only in part, `size` being the page's in pixels of the picture: Napkin
 * draws the rest of them white, which shows as a pale line. As each pixel is written as the difference to those on its left and above, nothing else changes.
 */
export function withoutPaleEdge(png: Uint8Array, size: number[]): Uint8Array {
  const [width, height] = size.map(Math.floor) as [number, number];
  if (width === size[0] && height === size[1]) return png;
  let all: ReturnType<typeof lines> = null;
  try {
    all = lines(png);
  } catch {} // then it stays as it is
  if (!all) return png;
  const { w, h, head, raw, line } = all, wide = w - 1 === width ? width : w, high = h - 1 === height ? height : h;
  if (wide === 0 || high === 0 || (wide === w && high === h)) return png;
  const less = line - (w - wide) * (line / w), out = Buffer.alloc((less + 1) * high);
  for (let y = 0; y < high; y++) out.set(raw.subarray(y * (line + 1), y * (line + 1) + 1 + less), y * (less + 1));
  return write(wide, high, head.subarray(8), chunk("IDAT", deflateSync(out)));
}

/** The part of `png` that begins at `left` and `top`, or null when it cannot be read. */
export function partOf(png: Uint8Array, left: number, top: number, width: number, height: number): Uint8Array | null {
  const all = lines(png);
  if (!all || left + width > all.w || top + height > all.h) return null;
  const { w, head, raw, line } = all, size = line / w, less = width * size, out = Buffer.alloc((less + 1) * height);
  let up: Uint8Array = new Uint8Array(line);
  for (let y = 0; y < top + height; y++) {
    const start = y * (line + 1), row = raw.subarray(start + 1, start + 1 + line);
    unfilter(raw[start]!, row, up, size);
    if (y >= top) {
      // Each line as its difference to the one above, which is small for most pages.
      const at = (y - top) * (less + 1), from = left * size;
      out[at] = 2;
      for (let i = 0; i < less; i++) out[at + 1 + i] = row[from + i]! - (y > top ? up[from + i]! : 0);
    }
    up = row;
  }
  return write(width, height, head.subarray(8), chunk("IDAT", deflateSync(out)));
}

/** The lines of a picture as they are written, or null when it is larger than `mostRaw`: how each differs from the one above comes first. */
export function lines(png: Uint8Array, mostRaw = MOST_RAW): { w: number; h: number; head: Uint8Array; raw: Uint8Array; line: number } | null {
  const view = new DataView(png.buffer, png.byteOffset, png.length), parts: Uint8Array[] = [];
  let w = 0, h = 0, size = 3, head = png;
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at), type = view.getUint32(at + 4);
    if (type === 0x49484452) { // IHDR
      head = png.subarray(at + 8, at + 8 + length);
      w = view.getUint32(at + 8);
      h = view.getUint32(at + 12);
      if (png[at + 16] !== 8 || (png[at + 17] !== 2 && png[at + 17] !== 6) || png[at + 20] !== 0) return null;
      size = png[at + 17] === 6 ? 4 : 3;
    } else if (type === 0x49444154) parts.push(png.subarray(at + 8, at + 8 + length)); // IDAT
    at += 12 + length;
  }
  const line = w * size, most = (line + 1) * h;
  if (most === 0 || most > mostRaw) return null;
  const raw = inflateSync(parts.length === 1 ? parts[0]! : Buffer.concat(parts), { maxOutputLength: most });
  return raw.length === most ? { w, h, head, raw, line } : null;
}

/** The average colour of what lies under each pixel. */
function shrink(png: Uint8Array): { width: number; height: number; rgb: Uint8Array } | null {
  const all = lines(png);
  if (!all) return null;
  const { w, h, raw, line } = all, size = line / w;
  const width = Math.min(w, WIDTH), height = Math.max(1, Math.min(MOST_HEIGHT, h, Math.round((width * h) / w)));
  const sums = new Uint32Array(width * height * 3), across = new Uint32Array(width), down = new Uint32Array(height);
  const column = Uint16Array.from({ length: w }, (_, x) => Math.floor((x * width) / w));
  for (const c of column) across[c]!++;
  let up: Uint8Array = new Uint8Array(line);
  for (let y = 0; y < h; y++) {
    const start = y * (line + 1), row = raw.subarray(start + 1, start + 1 + line);
    unfilter(raw[start]!, row, up, size);
    up = row;
    const to = Math.floor((y * height) / h);
    down[to]!++;
    for (let x = 0, i = 0; x < w; x++, i += size) {
      const at = (to * width + column[x]!) * 3;
      sums[at]! += row[i]!;
      sums[at + 1]! += row[i + 1]!;
      sums[at + 2]! += row[i + 2]!;
    }
  }
  return { width, height, rgb: Uint8Array.from(sums, (sum, i) => Math.round(sum / (across[Math.floor(i / 3) % width]! * down[Math.floor(i / 3 / width)]!))) };
}

/** Undoes what PNG does to a line before it is compressed; `up` is the line above. */
export function unfilter(filter: number, row: Uint8Array, up: Uint8Array, size: number) {
  if (filter === 0) return;
  for (let i = 0; i < row.length; i++) {
    const left = i < size ? 0 : row[i - size]!, above = up[i]!;
    if (filter === 1) row[i]! += left;
    else if (filter === 2) row[i]! += above;
    else if (filter === 3) row[i]! += (left + above) >> 1;
    else {
      const corner = i < size ? 0 : up[i - size]!, a = Math.abs(above - corner), b = Math.abs(left - corner), c = Math.abs(left + above - 2 * corner);
      row[i]! += a <= b && a <= c ? left : b <= c ? above : corner;
    }
  }
}

const distance = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** The commonest colour, then each time the one that is worst served, then a few rounds of averages. */
function palette(colours: Rgb[], counts: number[]): { chosen: Rgb[]; nearest: Uint8Array } {
  let chosen: Rgb[] = [], next = counts.indexOf(Math.max(...counts));
  const off = colours.map(() => Infinity), nearest = new Uint8Array(colours.length);
  while (chosen.length < Math.min(COLOURS, colours.length)) {
    const colour = colours[next]!;
    let worst = -1;
    for (let i = 0; i < colours.length; i++) {
      const d = distance(colours[i]!, colour);
      if (d < off[i]!) [off[i], nearest[i]] = [d, chosen.length];
      const bad = off[i]! * Math.sqrt(counts[i]!);
      if (bad > worst) [worst, next] = [bad, i];
    }
    chosen.push(colour);
    if (worst <= 12) break;
  }
  for (let round = 0; round < 6; round++) {
    const sums = chosen.map(() => [0, 0, 0, 0]);
    for (const [i, colour] of colours.entries()) {
      let best = Infinity;
      for (const [j, one] of chosen.entries()) {
        const d = distance(colour, one);
        if (d < best) [best, nearest[i]] = [d, j];
      }
      const sum = sums[nearest[i]!]!, n = counts[i]!;
      for (let c = 0; c < 3; c++) sum[c]! += colour[c]! * n;
      sum[3]! += n;
    }
    // The commonest colour is the background, which is to stay as it is.
    chosen = chosen.map((one, j) => (j === 0 || !sums[j]![3] ? one : (sums[j]!.slice(0, 3).map((s) => Math.round(s / sums[j]![3]!)) as Rgb)));
  }
  return { chosen, nearest };
}

function pack({ width, height, rgb }: { width: number; height: number; rgb: Uint8Array }): Uint8Array<ArrayBuffer> {
  const counts = new Map<number, number>(), keys = Array.from({ length: width * height }, (_, i) => (rgb[i * 3]! << 16) | (rgb[i * 3 + 1]! << 8) | rgb[i * 3 + 2]!);
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const all = [...counts.keys()], { chosen, nearest } = palette(all.map((k) => [k >> 16, (k >> 8) & 255, k & 255]), [...counts.values()]);
  const index = new Map(all.map((key, i) => [key, nearest[i]!]));
  const line = Math.ceil(width / 2) + 1, raw = Buffer.alloc(line * height);
  for (const [i, key] of keys.entries()) {
    const x = i % width;
    raw[Math.floor(i / width) * line + 1 + (x >> 1)]! |= index.get(key)! << (x & 1 ? 0 : 4);
  }
  // Four bits, a palette.
  return write(width, height, [4, 3, 0, 0, 0], chunk("PLTE", Buffer.from(chosen.flat())), chunk("IDAT", deflateSync(raw, { level: 9 })));
}

/** `kind` is what comes after the size in the head. */
function write(width: number, height: number, kind: ArrayLike<number>, ...chunks: Buffer[]): Uint8Array<ArrayBuffer> {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set(kind, 8);
  return new Uint8Array(Buffer.concat([SIGNATURE, chunk("IHDR", head), ...chunks, chunk("IEND", Buffer.alloc(0))]));
}

export function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Whether a colour of two pictures of the same design differs by more than `most` anywhere; a row or column that only one of them has does not count. */
export function differ(one: Uint8Array, other: Uint8Array, most: number): boolean {
  const a = lines(one), b = lines(other);
  if (!a || !b) return true;
  let [upA, upB] = [new Uint8Array(a.line), new Uint8Array(b.line)];
  for (let y = 0; y < Math.min(a.h, b.h); y++) {
    const [rowA, rowB] = [a, b].map(({ raw, line }, i) => {
      const at = y * (line + 1), row = raw.subarray(at + 1, at + 1 + line);
      unfilter(raw[at]!, row, i ? upB : upA, 3);
      return row;
    }) as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>];
    for (let x = 0; x < Math.min(a.line, b.line); x++) if (Math.abs(rowA[x]! - rowB[x]!) > most) return true;
    [upA, upB] = [rowA, rowB];
  }
  return false;
}
