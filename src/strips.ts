/**
 * A picture that is too much for one drawing, drawn as strips from top to bottom and put together. A strip is a page that shows the real
 * one in a frame (`frameOf` in tiles.ts): layers are cut to it, so its memory goes with the strip and not with the page.
 * `Board.inStrips` draws them.
 */
import { chunk, lines, SIGNATURE, unfilter } from "./preview";

/** Pixels of one strip, without what is drawn around it. A strip that is too much as well is halved, down to this many lines. */
const STRIP_PIXELS = 900_000;
export const LEAST_LINES = 48;
/**
 * Pixels drawn above and below in any case: a clipped edge is not drawn as one inside of a page. Where glass or a wide shadow reads
 * more, the engine says how much (`reach` in engine/wasm/ABI.md), and the strip is drawn anew.
 */
export const EDGE = 16;
/** Strips begin at a multiple of this: wide blurs work on pictures of a half to a 64th of the size (`engine/patches/26`), whose pixels then lie as in the whole one. */
const GRID = 64;

/** All in pixels of the picture: what is drawn begins at `top` and is `height` high, and of that the lines `from` up to `to` count. */
export type Strip = { top: number; height: number; from: number; to: number };

export const linesOf = (width: number) => Math.max(LEAST_LINES, Math.floor(STRIP_PIXELS / width));
/** The strip of `count` lines that begins at line `at` of a picture `high` lines high. */
export function stripAt(at: number, count: number, around: number, high: number): Strip {
  const top = Math.max(0, Math.floor((at - around) / GRID) * GRID), end = Math.min(high, at + count);
  return { top, height: Math.min(high, end + around) - top, from: at - top, to: end - top };
}

/** One PNG of the strips as they come. It is compressed meanwhile, so that there is never a whole picture in memory. */
export class Joined {
  private readonly deflate = new CompressionStream("deflate");
  private readonly to = this.deflate.writable.getWriter();
  private readonly body = new Response(this.deflate.readable).bytes();
  /** The last line so far. */
  private above: Uint8Array;

  constructor(private readonly width: number, private readonly height: number) {
    this.above = new Uint8Array(width * 3);
    void this.body.catch(() => {}); // it is asked for in `png`, if that comes
  }

  async add(png: Uint8Array, { from, to }: Strip) {
    const all = lines(png, Infinity), line = this.width * 3;
    if (!all || all.line !== line || all.h < to) throw new Error("a strip is not as it was asked for");
    const out = new Uint8Array((line + 1) * (to - from));
    let up: Uint8Array = new Uint8Array(line), { above } = this;
    for (let y = 0; y < to; y++) {
      const at = y * (line + 1), row = all.raw.subarray(at + 1, at + 1 + line);
      unfilter(all.raw[at]!, row, up, 3);
      up = row;
      if (y < from) continue;
      // Each line as its difference to the one above, which is small for most pages.
      const start = (y - from) * (line + 1);
      out[start] = 2;
      for (let i = 0; i < line; i++) out[start + 1 + i] = row[i]! - above[i]!;
      above = row;
    }
    this.above = above.slice();
    await this.to.write(out);
  }

  async png(): Promise<Uint8Array<ArrayBuffer>> {
    await this.to.close();
    const head = Buffer.alloc(13);
    head.writeUInt32BE(this.width);
    head.writeUInt32BE(this.height, 4);
    head.set([8, 2], 8); // eight bits, RGB
    return new Uint8Array(Buffer.concat([SIGNATURE, chunk("IHDR", head), chunk("IDAT", await this.body), chunk("IEND", Buffer.alloc(0))]));
  }
  /** When there will be no picture. */
  stop() {
    void this.to.abort().catch(() => {});
  }
}
