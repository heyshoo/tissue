/**
 * Sharp parts of a page for who looks at it from near: tiles of 512 pixels of its picture at scale 2, 4 or 8, `GET /render/PROJECT/CARD?scale=4&tile=X,Y`.
 *
 * Napkin draws whole pages, up to scale 2 for the board. So a tile is a page of its own that shows the real one in a frame, enlarged and
 * moved. Drawn is only what falls on the tile, so its memory goes with the tile and not with the page.
 * What Napkin does differently in a frame, for pages with `backdrop-filter` or `mix-blend-mode`, is dealt with in `Board.drawTile`.
 *
 * Tiles are not saved: a browser keeps those it has, and asks each time whether they are still right, which is answered without drawing.
 */
import { failure } from "./reply";

/**
 * Each begins 512 pixels after the one before. It goes on for one px of the page more, below or above the next one: a browser blurs the edge
 * of a picture, and through that the soft picture below would show as a thin line. A whole px, as browsers round the size of a picture to that.
 */
export const TILE = 512, TILE_SCALES = [2, 4, 8];
/**
 * Pixels drawn around a tile, and cut off again, when it has glass (`backdrop-filter`): that reads what lies beside the tile. Enough for `blur(16px)`
 * at scale 8, `blur(32px)` at 4 and `blur(64px)` at 2; of a wider blur nearly all.
 */
export const AROUND_GLASS = 384;
/** Tiles that wait to be drawn, before a visitor is asked to come later. A page asks for 6 at once at most. */
const MOST_WAITING = 24;
/** How long all visitors of a board together may have it draw tiles in one go; then half of the time. Their whole pictures are not part of it. */
const VISITORS_MS = 40_000;
/** After a tile or a strip, as a part of its time. */
const PAUSE = 0.1;
/** Cards of which `known` has something. */
const MOST_KNOWN = 1000;

/** `x` and `y` count tiles; `width` and `height` are the tile's pixels, fewer at the end of the page. */
export type Tile = { scale: number; x: number; y: number; width: number; height: number };
/** What is known of a page's tiles: the largest scale that may work, and the pixels drawn around them; null before the first. */
export type Known = { version: string; most: number; around: number | null };

/** The tile a query asks for, or null when there is none like that: a card has only so many, whatever somebody asks for. */
export function tileOf({ tile, scale }: Record<string, string>, [w, h]: number[]): Tile | null {
  const at = /^(\d{1,4}),(\d{1,4})$/.exec(tile ?? ""), k = TILE_SCALES.find((s) => String(s) === scale);
  if (!at || !k) return null;
  const x = Number(at[1]), y = Number(at[2]), width = Math.min(TILE + k, w! * k - x * TILE), height = Math.min(TILE + k, h! * k - y * TILE);
  return width > 0 && height > 0 ? { scale: k, x, y, width, height } : null;
}

/** A page that shows the one at `path`, of `size`, at `scale`, with its pixel `left`, `top` in the corner. */
export function frameOf(path: string, [w, h]: number[], scale: number, left = 0, top = 0): Uint8Array {
  const url = path.split("/").map(encodeURIComponent).join("/");
  return new TextEncoder().encode(`<!doctype html><style>body{margin:0;overflow:hidden;background:#fff}iframe{position:absolute;border:0;left:${-left}px;top:${-top}px;width:${w}px;height:${h}px;transform-origin:0 0;transform:scale(${scale})}</style><iframe src="${url}"></iframe>`);
}

/** Whether what is behind an element counts for how it is drawn, in a file that a page uses. */
export const isGlass = (path: string, read: () => Uint8Array) => /\.(html?|xht(ml)?|css|svg)$/i.test(path) && /backdrop-filter|mix-blend-mode/i.test(Buffer.from(read()).toString("latin1"));

/** 413: the page asks for the next smaller scale. */
export const tooHeavy = () => failure(413, "This page cannot be drawn that large");
const later = () => new Response(JSON.stringify({ error: "Too many parts of pictures at once" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "3" } });

/**
 * After a drawing that began at `began`, room for all else, and how long it took. An edit that came meanwhile needs several turns, to the index,
 * the board and its disk, and without a pause that goes with that time would wait for another drawing at each of them.
 */
export async function pause(began: number): Promise<number> {
  await scheduler.wait(0); // the clock goes on only here
  const took = Date.now() - began;
  await scheduler.wait(took * PAUSE);
  return took;
}

/** One tile after the other, those of the owner first, with a pause after each. */
export class Tiles {
  static visitorsMs = VISITORS_MS;
  private readonly known = new Map<string, Known>();
  private readonly waiting: { visitor: boolean; draw: () => void }[] = [];
  private busy = false;
  /** What visitors have used of `visitorsMs`, at that time. */
  private used = 0;
  private usedAt = 0;

  /** What is known of a page, until `version` is another one: then it may have changed. */
  of(page: string, version: string): Known {
    let known = this.known.get(page);
    if (known?.version !== version) {
      if (this.known.size >= MOST_KNOWN) this.known.clear();
      this.known.set(page, (known = { version, most: TILE_SCALES.at(-1)!, around: null }));
    }
    return known;
  }

  /** `draw` when it is its turn. A visitor may be refused instead. */
  async inTurn(visitor: boolean, draw: () => Response): Promise<Response> {
    if (visitor) {
      const now = Date.now();
      this.used = Math.max(0, this.used - (now - this.usedAt) / 2);
      this.usedAt = now;
      if (this.used >= Tiles.visitorsMs || this.waiting.length >= MOST_WAITING) return later();
    }
    return new Promise((done, failed) => {
      const before = visitor ? -1 : this.waiting.findIndex((one) => one.visitor);
      this.waiting.splice(before < 0 ? this.waiting.length : before, 0, { visitor, draw: () => { try { done(draw()); } catch (e) { failed(e); } } });
      if (!this.busy) void this.drawAll();
    });
  }

  private async drawAll() {
    this.busy = true;
    for (let next; (next = this.waiting.shift()); ) {
      const began = Date.now();
      next.draw();
      const took = await pause(began);
      if (next.visitor) this.used += took;
    }
    this.busy = false;
  }
}
