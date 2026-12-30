// Pages that are too much for one drawing (src/strips.ts), on the real wasm: whole at the scale asked for, right when they change halfway, and never mixed.
import { runInDurableObject } from "cloudflare:test";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { Board, opened } from "../src/board";
import { Pictures } from "../src/pictures";
import { LEAST_LINES, linesOf, stripAt } from "../src/strips";
import { call, newBoard, send, stub } from "./helpers";
import { cardsOf, idOf, pixels, png, put, through } from "./pages";

// @ts-ignore: Vite reads these
const PAGES = import.meta.glob("./heavy-pages/*.html", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const nasty = (name: string) => PAGES[`./heavy-pages/${name}.html`]!;
const SIZES: Record<string, [number, number]> = { glass: [1280, 800], edge: [900, 1200], odd: [900, 1200], heavy12: [1280, 1600] };
/** The 100 designs of the board that shows what Napkin can do, by their file: base64 of gzip of JSON. */
// @ts-ignore: Vite reads it
import demo from "./demo-100.txt?raw";
const DEMO = JSON.parse(gunzipSync(Buffer.from(demo as string, "base64")).toString()) as Record<string, string>;
/** A JPEG, as base64 of gzip. */
const FLAT_PHOTO = "H4sIAHNFMWsC/+3RSWzUVRzA8fef/386bTGRKUOrlhRpKQ70IouKJMZQbBUOxCIFlTQssmgPJAWVJSGxKLicwJV6MFYqAg0HxMoSDqIowg0FBLyAu55ABdTLOENELx7QG8nn9/I5vZeX980rnCycCYOntU5tDVEUQlRcofBlmBJqq3I1uWxtTXVN3bDam/PNTfnGxnzbpLtubZ7Xvmjh3PaOOZ0re7o7uzYsn9OxbmD9hjc29+/oX/LU/sP7thzq2drfV7okGlZXl2/IT29qmt63tGNp33+ewgchWz5oz/VvxlF9SGWjOBsVDobhxXemo8sT/pooFSfpskx5ReWg4oGBwSEVxXEqidPpJCnurinuhySbrhoxdnLZkLb5mfqu3Ljujb3lDc07DwydcfTcyPELlq2tqKyuueHGmxpH3ZIfPWbCbbffMfHOSVPuaWm9976p0x6Y2T5r9oMPPfzIwkWLlzz6WOfyx594csXKVauffmbd+mefe/6FF196+ZVXX9vU8/pbm/ve3vLO1m3b39313sD7u/fs3ffhRwc//uTQp4ePfPb5seMnvjh56vTZr77+5tvvvv/hx5/O//zLrxcuXvrt9z9KXVGIoyvzr13ZYlcqSeIkU+qKUitKB7JJesTYsqrJbZn5XUPqx3WX55o39u48UNEwfsa5oQuWHa2sHjnhbOP5UtrlsqsLW/u/yv4O+6frdLgujoqfF2fD3WFHS27WqN6W3P0RAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMA1IlM49SfLnKrj0+ACAA==";
const { stripsMs } = Board;
afterEach(() => void (Board.stripsMs = stripsMs));
const inside = <T>(board: string, work: (o: any) => T | Promise<T>) => runInDurableObject(stub(board), (o) => work(o));

async function design(html: string, [w, h]: [number, number] = [900, 1600], files: Record<string, BodyInit> = {}) {
  const board = await newBoard();
  for (const [name, body] of Object.entries({ "photo.jpg": png(300, 200, null), ...files })) await put(board, name, body);
  await put(board, "a.html", html);
  const id = await idOf(board, "a.html");
  await call("card.update", { id, viewport: [w, h], exact: true }, { board });
  const draw = async (scale: number) => {
    const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`), body = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, body, less: r.headers.get("x-canvas-scale"), tag: r.headers.get("etag") };
  };
  return { board, id, draw };
}
/** The picture in strips, although it would fit; null when it may not be drawn so. */
const strips = (board: string, id: string, scale: number) => inside(board, async (o) => { const done = await o.withImages(() => o.inStrips("default", id, scale), () => null); return done && typeof done === "object" && "reply" in done ? (done.reply.body as Uint8Array) : (done as null | "changed"); });
/** The largest difference of a colour. */
function difference(one: Uint8Array, other: Uint8Array) {
  const a = pixels(one), b = pixels(other);
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let most = 0;
  for (let i = 0; i < a.rgb.length; i++) most = Math.max(most, Math.abs(a.rgb[i]! - b.rgb[i]!));
  return most;
}
/** Runs `then` right after drawing number `n` from now on. */
const afterDrawing = (board: string, n: number, then: (o: any) => void) => inside(board, (o) => {
  const { attempt } = o;
  o.attempt = function (this: any, what: string, ...rest: unknown[]) {
    const done = attempt.call(this, what, ...rest);
    if (what === "render" && --n === 0) then(o);
    return done;
  };
});

it.each(["glass", "edge", "odd", "photo", "nest", "heavy12", "heavyglow", "heavyglass"])("is drawn as large as asked: %s", async (name) => {
  Board.stripsMs = Infinity; // the machine of the tests may be a slow one
  const [w, h] = SIZES[name] ?? [900, 1600], { board, id, draw } = await design(nasty(name), [w, h]), began = Date.now(), { status, body, less, tag } = await draw(2), took = Date.now() - began;
  expect([status, less], name).toEqual([200, null]);
  expect([pixels(body).width, pixels(body).height]).toEqual([w * 2, h * 2]);
  expect(await draw(2)).toMatchObject({ tag, less: null });
  // In strips it is the same picture as in one go.
  const whole = (await draw(1)).body, parts = await strips(board, id, 1);
  const most = parts instanceof Uint8Array ? difference(whole, parts) : -1;
  console.log(`${name}: scale 2 in ${took} ms; strips at scale 1 differ by ${most}`);
  expect(most, name).toBeGreaterThanOrEqual(0);
  expect(most, name).toBeLessThanOrEqual(4);
}, 120_000);

const GLASS = `<!doctype html><link rel="stylesheet" href="look.css"><body><div class="bg"></div><div class="pane"></div>`;
const look = (colour: string) => `*{margin:0}body{background:#fff;width:900px;height:1600px;overflow:hidden}:root{--soft:24px}.bg{position:absolute;inset:0;background:repeating-linear-gradient(0deg,${colour} 0 60px,#33f 60px 120px)}.pane{position:absolute;inset:0;background:#fff3;backdrop-filter:blur(var(--soft))}`;

it("knows of glass in a stylesheet that pages share", async () => {
  const { board, id, draw } = await design(GLASS, undefined, { "look.css": look("#f33") });
  expect(await draw(2)).toMatchObject({ status: 200, less: null });
  const parts = await strips(board, id, 1);
  expect(difference((await draw(1)).body, parts as Uint8Array)).toBeLessThanOrEqual(4);
}, 120_000);

/** `size` px of stripes with glass over all of it. */
const striped = ([w, h]: [number, number], glass: string, pane = '<div class="pane"></div>') => `<!doctype html><style>*{margin:0}body{background:#fff;width:${w}px;height:${h}px;overflow:hidden;position:relative}.bg,.pane{position:absolute;inset:0}.bg{background:repeating-linear-gradient(0deg,#f63 0 ${h / 8}px,#36f ${h / 8}px ${h / 4}px)}.pane{background:#fff3;${glass}}</style><div class="bg"></div>${pane}`;

it("glass reaches as far in strips as in the whole picture, however its blur is written", async () => {
  const size: [number, number] = [900, 1000], said: string[] = [];
  const kinds = { px: "backdrop-filter:blur(24px)", vw: "backdrop-filter:blur(4vw)", in: "backdrop-filter:blur(.5in)", mm: "backdrop-filter:blur(10mm)", calc: "backdrop-filter:blur(calc(12px * 4))", em: "font-size:40px;backdrop-filter:blur(2em)", scaled: "inset:0 75% 75% 0;transform-origin:0 0;transform:scale(4);backdrop-filter:blur(10px)", zoomed: "inset:0 75% 75% 0;zoom:4;backdrop-filter:blur(10px)", turned: "inset:-50%;transform:rotate(20deg);backdrop-filter:blur(30px)", shadow: "inset:20% 10%;border-radius:50%;box-shadow:0 0 20vw #000", "scaled shadow": "inset:10% 80% 70% 5%;border-radius:20px;transform-origin:0 0;transform:scale(3);box-shadow:0 0 50px #000" };
  for (const [name, css] of Object.entries(kinds)) {
    const { board, id, draw } = await design(striped(size, css), size), parts = await strips(board, id, 2);
    said.push(`${name} ${parts instanceof Uint8Array ? difference((await draw(2)).body, parts) : parts}`);
  }
  console.log(`strips against the whole picture: ${said.join(", ")}`);
  expect(said.filter((one) => !(Number(one.split(" ").at(-1)) <= 4))).toEqual([]);
}, 240_000);

it("a page that came in strips at one scale comes in strips at a larger one too", async () => {
  const size: [number, number] = [1280, 800], { draw } = await design(`<!doctype html><style>*{margin:0}body{background:#fff}div{position:absolute;inset:0;mix-blend-mode:multiply;background:#fafafa}</style>${"<div>".repeat(24)}<h1>Words</h1>`, size);
  for (const scale of [0.5, 1, 2, 1, 2]) {
    const { status, less, body } = await draw(scale);
    expect([scale, status, less, pixels(body).width]).toEqual([scale, 200, null, 1280 * scale]);
  }
}, 240_000);

it("4K pages with glass or a blend come in strips, and so does an agent's shot of one", async () => {
  const size: [number, number] = [3840, 2160];
  for (const css of ["backdrop-filter:blur(36px)", "mix-blend-mode:multiply"]) {
    const { board, id, draw } = await design(striped(size, css), size);
    expect(difference((await draw(0.5)).body, (await strips(board, id, 0.5)) as Uint8Array), css).toBeLessThanOrEqual(4);
  }
  const { board, id, draw } = await design(striped(size, "backdrop-filter:blur(36px)", '<div class="pane"></div>'.repeat(2)), size);
  Board.stripsMs = Infinity;
  expect(await draw(1)).toMatchObject({ status: 200, less: null });
  expect(await call("artboard.shot", { cardId: id, scale: 1 }, { board, agent: "ada" })).toMatchObject({ width: 3840, height: 2160, scale: 1 });
}, 240_000);

it("a picture that would take too long in strips comes smaller", async () => {
  Board.stripsMs = 1;
  const { draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") }), { status, less } = await draw(2);
  expect([status, Number(less) < 2 && Number(less) >= 0.25]).toEqual([200, true]);
}, 120_000);

it("after a request that was ended in the middle of a drawing the next one goes on at a smaller scale", async () => {
  const { board, id, draw } = await design("<!doctype html><h1>Words</h1>");
  // A note as a page leaves it that did not fit at 2, and then a drawing that does not come back.
  await inside(board, (o) => { const { attempt } = o; let n = 0; o.attempt = function (this: any, what: string, ...rest: unknown[]) { return what === "render" && ++n === 1 ? { reply: { status: 500, headers: {}, body: new Uint8Array(0) }, next: 0, why: "memory" } : attempt.call(this, what, ...rest); }; o.inStrips = async () => null; });
  expect((await draw(2)).less).toBe("1.5");
  await inside(board, (o) => { const { storage } = o.ctx, [[key, note]] = [...storage.kv.list({ prefix: "fits:" })]; storage.kv.put(key, { ...note, revision: null }); storage.sql.exec("DELETE FROM pictures"); const { attempt } = o; o.attempt = () => { o.attempt = attempt; throw new Error("ended"); }; });
  // The Worker asks the board once more by itself.
  expect(await draw(2)).toMatchObject({ status: 200, less: "1.25" });
}, 60_000);

it("strips that were ended in the middle are drawn once more, and when they are ended again the picture comes smaller", async () => {
  // As a restart ends them: what is in memory is gone, and the note stays. The Worker asks the board again by itself.
  const ended = async (times: number) => {
    const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") }), begun: number[] = [], whole: number[] = [];
    await inside(board, (o) => {
      const { inStrips, attempt } = o;
      o.inStrips = async function (...a: any[]) { begun.push(a[2]); if (begun.length <= times) throw new Error("ended"); return inStrips.apply(this, a); };
      o.attempt = function (this: any, what: string, work: (engine: any) => unknown, ...rest: unknown[]) {
        return attempt.call(this, what, (engine: any) => work(new Proxy(engine, { get: (_, name) => { const its = engine[name]; return typeof its !== "function" ? its : (...a: any[]) => { if (name === "get") whole.push(Number(a[3].scale)); return its.apply(engine, a); }; } })), ...rest);
      };
    });
    let said = await draw(2);
    for (let n = 2; n < times; n += 2) said = await draw(2);
    return { said, again: await draw(2), begun, whole: whole.filter((scale) => scale > 0.25), notes: await inside(board, (o) => [...o.ctx.storage.kv.list({ prefix: "fits:" })].map(([, note]: any) => note)) };
  };
  const once = await ended(1);
  expect([once.said.status, once.said.less, once.begun, once.whole]).toEqual([200, null, [2, 2], [2]]);
  expect(once.notes).toEqual([expect.objectContaining({ scale: 2, strips: { looks: expect.any(Number), page: expect.any(String), asked: 2 } })]);
  // Always: each scale is given up at some point.
  const twice = await ended(2);
  expect([twice.again.status, Number(twice.again.less) < 2, twice.begun.filter((scale) => scale === 2)]).toEqual([200, true, [2, 2]]);
  const always = await ended(20);
  expect(always.again.status).toBe(200);
  expect(always.begun.length).toBeLessThan(10);
}, 120_000);

it("strips of a page that has no picture yet are drawn once more after an edit too", async () => {
  // Without a picture the card has no number that an edit could change.
  const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") }), begun: number[] = [];
  await inside(board, (o) => {
    const { inStrips } = o;
    o.inStrips = async function (...a: any[]) {
      begun.push(a[2]);
      if (begun.length > 2) return inStrips.apply(this, a);
      // Ended, and changed before anybody asks again.
      if (begun.length === 1) o.uploadNow("default", "a.html", new TextEncoder().encode(`${HEAVY}<p>Other</p>`));
      throw new Error("ended");
    };
  });
  expect([(await draw(2)).status, (await draw(2)).less, begun]).toEqual([200, null, [2, 2, 2]]);
}, 120_000);

it("a page that changed too often for strips and was ended then is drawn in full once it rests", async () => {
  const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  let edits = 0, ended = false;
  await inside(board, (o) => {
    const { tryToFit, inStrips, attempt } = o;
    let last = false;
    o.tryToFit = function (...a: any[]) { last = a[4] === false; return tryToFit.apply(this, a); };
    o.inStrips = async function (...a: any[]) {
      const work = inStrips.apply(this, a);
      if (edits < 3) o.uploadNow("default", "a.html", new TextEncoder().encode(`${HEAVY}<p>${++edits}</p>`));
      return work;
    };
    // The second drawing of the last try: the first did not fit, and its note is what a restart would find.
    let tries = 0;
    o.attempt = function (this: any, what: string, ...rest: unknown[]) {
      if (last && what === "render" && ++tries === 2 && !ended) { ended = true; throw new Error("ended"); }
      return attempt.call(this, what, ...rest);
    };
  });
  const first = await draw(2);
  expect([edits, ended, first.status, first.less, (await draw(2)).less]).toEqual([3, true, 200, null, null]);
}, 120_000);

it("a design that fits leaves no note of its scale", async () => {
  const { board, id, draw } = await design("<!doctype html><h1>Words</h1>");
  await draw(2);
  await call("artboard.patch", { cardId: id, selector: "h1", text: "Others" }, { board, agent: "ada" });
  await draw(2);
  await inside(board, (o) => expect([...o.ctx.storage.kv.list({ prefix: "fits:" })]).toEqual([]));
}, 60_000);

it("a picture above the limit of pixels comes smaller, whichever scale was asked for first", async () => {
  const size: [number, number] = [1600, 1500], css = colours("#f33"), sizes: Record<string, unknown> = {}; // 9.6 million pixels at scale 2
  for (const order of [[1, 2], [2, 1, 2], [0.5, 1, 1.5, 2]]) {
    const { draw } = await design(HEAVY, size, { "look.css": css }), all: Record<number, unknown> = {};
    for (const scale of order) { const { status, less, body } = await draw(scale); all[scale] = [status, less, pixels(body).width]; }
    sizes[order.join()] = all;
  }
  const one = [200, null, 1600], two = [200, "1.5", 2400];
  expect(sizes).toEqual({ "1,2": { 1: one, 2: two }, "2,1,2": { 1: one, 2: two }, "0.5,1,1.5,2": { 0.5: [200, null, 800], 1: one, 1.5: [200, null, 2400], 2: two } });
}, 240_000);

it("a page that blends and has no ground of its own is the same in strips", async () => {
  for (const mode of ["multiply", "difference"]) {
    const { board, id, draw } = await design(`<!doctype html><style>*{margin:0}</style><div style="position:absolute;left:50px;top:300px;width:700px;height:900px;mix-blend-mode:${mode};background:#e80"></div><h1 style="font-size:90px">${"Words ".repeat(40)}</h1>`);
    expect(difference((await draw(1)).body, (await strips(board, id, 1)) as Uint8Array), mode).toBeLessThanOrEqual(1);
  }
}, 120_000);

it("glass on a page without a ground of its own would look different in strips: it comes smaller, and right", async () => {
  const { board, id, draw } = await design(`<!doctype html><style>*{margin:0}</style><h1>Words</h1><div style="position:absolute;inset:0;backdrop-filter:blur(8px) invert(1);background:#fff3"></div>`);
  expect(await strips(board, id, 1)).toBeNull();
  const right = await draw(1);
  await inside(board, (o) => {
    const { attempt } = o;
    // As if there were no memory above scale 1.
    o.attempt = function (this: any, what: string, work: (engine: any) => unknown, ...rest: unknown[]) {
      let large = false;
      const done = attempt.call(this, what, (engine: any) => work(new Proxy(engine, { get: (_, name) => { const its = engine[name]; return typeof its !== "function" ? its : (...a: any[]) => { if (name === "get") large = Number(a[3]?.scale) > 1; return its.apply(engine, a); }; } })), ...rest);
      return large ? { ...done, reply: { status: 500, headers: {}, body: new Uint8Array(0) }, why: "memory" } : done;
    };
  });
  const { status, less, tag } = await draw(2);
  expect([status, less, tag]).toEqual([200, "1", right.tag]);
}, 120_000);

/** Too much for one drawing at scale 2, and of a colour that is in a file of its own. */
const HEAVY = `<!doctype html><link rel="stylesheet" href="look.css"><div class="all"><div class="in"><div class="bg"></div><div class="veil"><p>Words</p></div></div></div>`;
const colours = (colour: string) => `*{margin:0}body{background:#fff}div{position:absolute;inset:0}.all{opacity:.9;mix-blend-mode:multiply}.in{opacity:.8;isolation:isolate}.bg{filter:blur(10px);background:repeating-linear-gradient(0deg,${colour} 0 60px,#33f 60px 120px)}.veil{background:#0f02;filter:blur(8px)}`;

it("a file that changes halfway never gives a mixed picture", async () => {
  const { board, id, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  let drawings = 0;
  await afterDrawing(board, 4, (o) => void o.uploadNow("default", "look.css", new TextEncoder().encode(colours("#3c3"))));
  await inside(board, (o) => { const { inStrips } = o; o.inStrips = async function (...a: unknown[]) { const done = await inStrips.apply(this, a); if (done === "changed") drawings++; return done; }; });
  const now = await draw(2);
  expect([now.status, now.less, drawings]).toEqual([200, null, 1]);
  await inside(board, (o) => void o.ctx.storage.sql.exec("DELETE FROM pictures"));
  expect((await draw(2)).tag).toBe(now.tag);
  const { rgb } = pixels((await strips(board, id, 1)) as Uint8Array);
  let red = 0;
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i]! > rgb[i + 1]! + 60) red++;
  expect(red).toBe(0);
}, 120_000);

it("a page that changes again and again is drawn in one go in the end", async () => {
  const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  let n = 0;
  await inside(board, (o) => { const { inStrips } = o; o.inStrips = async function (...a: unknown[]) { const work = inStrips.apply(this, a); await scheduler.wait(1); o.uploadNow("default", "look.css", new TextEncoder().encode(colours(`#${(0x300000 + ++n).toString(16)}`))); return work; }; });
  const { status, less } = await draw(2);
  expect(status).toBe(200);
  expect(Number(less)).toBeGreaterThanOrEqual(0.25);
  expect(n).toBe(3);
}, 120_000);

it("a page that changed too often for strips comes in full for who asks after the last change, also with the tag of the smaller one", async () => {
  const { board, id, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  let edits = 0, drawings = 0;
  await inside(board, (o) => {
    const { inStrips } = o;
    o.inStrips = async function (...a: unknown[]) {
      const work = inStrips.apply(this, a);
      drawings++;
      await scheduler.wait(1);
      if (edits < 3) o.uploadNow("default", "look.css", new TextEncoder().encode(colours(`#${(0x300000 + ++edits).toString(16)}`)));
      return work;
    };
  });
  const before = await draw(2);
  expect([before.status, Number(before.less) < 2, drawings]).toEqual([200, true, 3]);
  const look = async () => (await call("board.get", {}, { board })).looks?.[id] as number | undefined, smaller = await look();
  expect(await inside(board, (o) => [o.pictures.find("default", id, 2).object, o.pictures.ready("default", true).objects[id]?.[2]])).toEqual([null, undefined]);
  const again = await send(`/render/default/${id}?scale=2&board=${board}`, { headers: { "if-none-match": before.tag! } });
  expect([again.status, again.headers.get("x-canvas-scale"), drawings]).toEqual([200, null, 4]);
  expect(pixels(new Uint8Array(await again.arrayBuffer())).width).toBe(1800);
  // Pages that show the smaller one hear of it, and it is the only one that visitors are told of.
  expect(await look()).not.toBe(smaller);
  await expect.poll(() => inside(board, (o) => Object.keys(o.pictures.ready("default", true).objects[id] ?? {}))).toContain("2");
  // And that one stays.
  expect(await draw(2)).toMatchObject({ status: 200, less: null, tag: again.headers.get("etag") });
  expect(drawings).toBe(4);
}, 120_000);

it("a picture in strips rests, is written once and is outdated like any other", async () => {
  const { board, id, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") }), { restMs } = Pictures, puts = through("PICTURES", "put", (real) => real());
  const row = () => inside(board, (o) => o.ctx.storage.sql.exec("SELECT object, headers FROM pictures WHERE card = ? AND scale = 2", id).toArray()[0]);
  try {
    Pictures.restMs = 1500;
    const tags = new Set([(await draw(2)).tag]);
    for (const colour of ["#3c3", "#cc3"]) {
      await put(board, "look.css", colours(colour));
      const now = await draw(2);
      expect([now.status, now.less, (await draw(2)).tag]).toEqual([200, null, now.tag]);
      tags.add(now.tag);
    }
    expect(tags.size).toBe(3);
    const { object, headers } = await row();
    expect([JSON.parse(headers).waits, puts.mock.calls.some(([, key]) => key === object)]).toEqual([true, false]);
    await expect.poll(async () => JSON.parse((await row()).headers).waits).toBeUndefined();
    expect(puts.mock.calls.filter(([, key]) => key === object)).toHaveLength(1);
  } finally {
    Pictures.restMs = restMs;
    puts.mockRestore();
  }
}, 120_000);

it("a board that is deleted meanwhile says so, and nothing comes back", async () => {
  const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  await afterDrawing(board, 4, (o) => void o.destroy());
  expect((await draw(2)).status).toBe(410);
  await inside(board, async (o) => {
    await scheduler.wait(200);
    expect(o.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'files'").toArray()).toEqual([]);
    expect([...o.ctx.storage.kv.list()]).toEqual([]);
  });
}, 120_000);

it("a page that no scale helped is drawn in strips once those work, also at the last scale", async () => {
  const { board, draw } = await design("<!doctype html><h1>Words</h1>");
  await inside(board, (o) => {
    const { attempt, inStrips } = o;
    let large = false;
    // As if there were no memory for the page in one go, and at first none for strips.
    o.attempt = function (this: any, what: string, work: (engine: any) => unknown, ...rest: unknown[]) {
      const done = attempt.call(this, what, (engine: any) => work(new Proxy(engine, { get: (_, name) => { const its = engine[name]; return typeof its !== "function" ? its : (...a: any[]) => { if (name === "get") large = true; return its.apply(engine, a); }; } })), ...rest);
      if (!large) return done;
      large = false;
      return { ...done, reply: { status: 500, headers: {}, body: new Uint8Array(0) }, why: "memory" };
    };
    o.inStrips = async () => null;
    o.mayStripAgain = () => { o.inStrips = inStrips; };
  });
  expect((await draw(2)).status).toBe(422);
  expect((await draw(2)).status).toBe(422);
  await inside(board, (o) => o.mayStripAgain());
  expect(await draw(2)).toMatchObject({ status: 200, less: "0.25" });
}, 60_000);

it("a soft shape goes on from one strip to the next", async () => {
  const size: [number, number] = [1920, 1080], { board, id, draw } = await design(`<!doctype html><style>*{margin:0}body{background:#fff;width:1920px;height:1080px;overflow:hidden}div{position:absolute;left:500px;top:300px;width:800px;height:500px;background:#e42;filter:blur(120px)}</style><div></div>`, size);
  expect(difference((await draw(1)).body, (await strips(board, id, 1)) as Uint8Array)).toBeLessThanOrEqual(4);
}, 120_000);

/** A box with a wide shadow, near where the first strip ends: at line 500 of scale 2. */
const glowing = (css: string) => `<!doctype html><style>*{margin:0}body{background:#fff;width:900px;height:1600px;overflow:hidden}div{position:absolute;left:150px;background:#eee;box-shadow:0 0 200px #000;${css}}</style><div></div>`;

it("a wide shadow falls on the strips above it too, whatever has it", async () => {
  Board.stripsMs = Infinity;
  const said: number[] = [];
  for (const css of ["top:325px;width:600px;height:600px;border-radius:50%", "top:325px;width:400px;height:240px;border-radius:24px", "top:325px;width:400px;height:240px", "top:800px;width:400px;height:240px"]) {
    const { board, id, draw } = await design(glowing(css));
    said.push(difference((await draw(2)).body, (await strips(board, id, 2)) as Uint8Array));
  }
  console.log(`strips with wide shadows differ by ${said.join(", ")}`);
  expect(Math.max(...said)).toBeLessThanOrEqual(5); // the edge of the circle itself differs by that
}, 120_000);

// What follows waits for a wasm with these patches. When it says that a test passes, take `.fails` away.
it.fails("a wide shadow of a flat box that is on one strip alone falls on the others too (engine/patches/28)", async () => {
  Board.stripsMs = Infinity;
  const { board, id, draw } = await design(glowing("top:330px;width:400px;height:60px"));
  expect(difference((await draw(2)).body, (await strips(board, id, 2)) as Uint8Array)).toBeLessThanOrEqual(5);
}, 120_000);

it("others have their turn between two strips", async () => {
  const { board, draw } = await design(HEAVY, undefined, { "look.css": colours("#f33") });
  let done = false;
  const drawing = draw(2).then((r) => { done = true; return r; });
  await scheduler.wait(50);
  await call("card.add", { kind: "note", text: "meanwhile" }, { board });
  expect(done).toBe(false);
  expect(await drawing).toMatchObject({ status: 200, less: null });
}, 120_000);

it("boards that draw in strips at the same time do not each keep an engine between two strips", async () => {
  const MB = 2 ** 20, size = (o: any) => o?.engine?.wasm.memory.buffer.byteLength ?? 0, held = () => [...opened].reduce((sum, one) => sum + size(one.deref()), 0) / MB;
  const { attempt, closeEngine } = Board.prototype as any;
  let kept = 0, most = 0;
  // `kept` is what is there between two calls, `most` also what one call needed before its engine was closed.
  Object.assign(Board.prototype, {
    attempt(this: any, ...a: unknown[]) { const done = attempt.apply(this, a); kept = Math.max(kept, held()); most = Math.max(most, kept); return done; },
    closeEngine(this: any) { most = Math.max(most, held()); return closeEngine.call(this); },
  });
  try {
    for (const n of [1, 2, 3, 4]) {
      opened.clear(); // as if the boards of the other tests were gone
      const boards = await Promise.all(Array.from({ length: n }, () => design(HEAVY, undefined, { "look.css": colours("#f33") })));
      kept = most = 0;
      const began = Date.now(), all = await Promise.all(boards.map(({ draw }) => draw(2)));
      console.log(`${n} boards in strips at once: ${kept.toFixed(0)} MB between calls, ${most.toFixed(0)} MB at most, ${Date.now() - began} ms`);
      for (const { status, less } of all) expect([status, less]).toEqual([200, null]);
      expect(kept, `${n} boards`).toBeLessThanOrEqual(100);
      for (const { board } of boards) await inside(board, (o) => o.closeEngine());
    }
  } finally {
    Object.assign(Board.prototype, { attempt, closeEngine });
  }
}, 240_000);

it("a page that no scale helps gets a 422, and pages do not ask again", async () => {
  const { draw } = await design(`<!doctype html>${"<div>".repeat(20000)}x`);
  const { status, body } = await draw(2);
  expect([status, new TextDecoder().decode(body)]).toEqual([422, expect.stringContaining("Tissue stopped during render")]);
}, 60_000);

it("an agent's shot of a heavy page has the size it asked for, and says that the page is heavy", async () => {
  const { board, id } = await design(nasty("nest"));
  const shot = await call("artboard.shot", { cardId: id, scale: 2 }, { board, agent: "ada" });
  expect(shot).toMatchObject({ width: 1800, height: 3200, scale: 2, viewport: [900, 1600], overflows: expect.any(Array), hint: expect.stringContaining("heavy to draw") });
  const all = pixels(Buffer.from(shot.pngBase64, "base64"));
  expect([all.width, all.height]).toEqual([1800, 3200]);
  // Half a pixel is rounded as in one go.
  await call("card.update", { id, viewport: [901, 1600], exact: true }, { board });
  const odd = await call("artboard.shot", { cardId: id, scale: 0.5 }, { board, agent: "ada" }), odder = await inside(board, async (o) => JSON.parse(new TextDecoder().decode((await o.shotInStrips({ op: "artboard.shot", project: "default", agent: "ada" }, new TextEncoder().encode(JSON.stringify({ cardId: id, scale: 0.5 })))).reply.body)));
  expect([odder.width, odder.height]).toEqual([odd.width, odd.height]);
  const part = await call("artboard.shot", { cardId: id, scale: 2, selector: "p" }, { board, agent: "ada" });
  const crop = pixels(Buffer.from(part.pngBase64, "base64"));
  expect([crop.width, crop.height]).toEqual([part.crop.w * 2, part.crop.h * 2]);
}, 120_000);

it("the PDF of a heavy page has its words as words", async () => {
  for (const name of ["heavyglass", "heavyglow", "nest"]) {
    const { board } = await design(nasty(name)), r = await send(`/export/default/a.pdf?board=${board}`), pdf = Buffer.from(await r.arrayBuffer());
    expect([r.status, r.headers.get("x-canvas-pdf-pages")], `${name}: ${pdf.toString("latin1", 0, 300)}`).toEqual([200, "1"]);
    console.log(`${name}: a PDF of ${(pdf.length / 1048576).toFixed(1)} MB`);
    if (name !== "heavyglow") expect(pdf.includes("/FontFile"), name).toBe(true);
  }
}, 120_000);

it("a PDF of 100 designs comes, with one set of fonts for all", async () => {
  const board = await newBoard();
  for (let i = 0; i < 100; i++) await put(board, `p${i}.html`, `<!doctype html><meta name="viewport" content="width=1280, height=720"><style>*{margin:0}body{background:hsl(${i * 3} 60% 90%);font:400 24px Inter}</style><h1 style="font-weight:800">Slide ${i}</h1><p>${"Words that stay words. ".repeat(30)}</p><svg width="400" height="300"><circle cx="150" cy="150" r="120" fill="#246"/></svg>`);
  const began = Date.now(), r = await send(`/export/default/deck.pdf?board=${board}`), pdf = Buffer.from(await r.arrayBuffer());
  expect([r.status, r.headers.get("x-canvas-pdf-pages")], pdf.toString("latin1", 0, 300)).toEqual([200, "100"]);
  const files = pdf.toString("latin1").match(/\/FontFile\d?/g)?.length ?? 0;
  console.log(`100 designs: ${Date.now() - began} ms, ${(pdf.length / 1048576).toFixed(1)} MB, ${files} font files`);
  expect(files).toBeGreaterThan(0);
  expect(files).toBeLessThanOrEqual(4);
}, 120_000);

/** A PDF of the whole board in an engine of its own, or in the one there is, and what its making needed. */
async function pdfOf(board: string, compression: string, fresh = false) {
  let mb = 0, boxes = 0;
  const look = (o: any) => { if (o.engine) [mb, boxes] = [Math.max(mb, o.engine.memoryBytes / 2 ** 20), Math.max(boxes, o.engine.boxes)]; };
  await inside(board, (o) => { if (fresh) o.closeEngine(); const { closeEngine } = o; o.closeEngine = function (this: any) { look(o); return closeEngine.call(this); }; });
  const began = Date.now(), r = await send(`/export/default/deck.pdf?compression=${compression}&board=${board}`), body = Buffer.from(await r.arrayBuffer());
  await inside(board, (o) => { look(o); delete o.closeEngine; });
  if (r.status === 200) console.log(`PDF ${compression}: ${mb.toFixed(1)} MB, ${boxes} boxes, ${Date.now() - began} ms, a file of ${(body.length / 2 ** 20).toFixed(2)} MB`);
  return { status: r.status, pages: r.headers.get("x-canvas-pdf-pages"), kind: r.headers.get("x-canvas-pdf-compression"), size: body.length, boxes, ends: body.toString("latin1").trimEnd().endsWith("%%EOF"), said: r.status === 200 ? "" : body.toString() };
}
const fits = (compression: string, pages: number) => ({ status: 200, pages: String(pages), kind: compression, ends: true, said: "" });
async function demoBoard(more: (n: number) => string = () => "", files: Record<string, Uint8Array<ArrayBuffer>> = {}) {
  const board = await newBoard();
  for (const [name, bytes] of Object.entries(files)) await put(board, name, bytes);
  for (const [i, [name, html]] of Object.entries(DEMO).entries()) await put(board, name.replace("/", "-"), html.replace("</body>", () => `${more(i)}</body>`));
  return board;
}

it("the PDF of the 100 demo designs comes in every size, also right after pictures were drawn", async () => {
  const board = await demoBoard(), kinds = ["original", "lossless", "share"], cards = await cardsOf(board);
  expect(cards).toHaveLength(100);
  const sizes: Record<string, number> = {};
  for (const kind of kinds) {
    const pdf = await pdfOf(board, kind);
    expect(pdf).toMatchObject(fits(kind, 100));
    sizes[kind] = pdf.size;
  }
  expect(sizes.share).toBeLessThanOrEqual(sizes.original!);
  for (const [turn, kind] of kinds.entries()) {
    for (const { id } of cards.slice(turn * 30, turn * 30 + 30)) expect((await send(`/render/default/${id}?scale=2&board=${board}`)).status).toBe(200);
    expect(await pdfOf(board, kind)).toMatchObject(fits(kind, 100));
  }
}, 300_000);

it("the PDF of 100 designs with photos comes in every size, also to share, for which it is made twice", async () => {
  // Small, and noisy but not beyond packing: to share they stay without loss, and then Napkin makes the file a second time in another way.
  const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`small${i}.png`, png(60 + (i % 40), 60 + Math.floor(i / 40), null, 32)]));
  for (let i = 0; i < 24; i++) files[`photo${i}.png`] = png(400 + i, 300, null);
  const board = await demoBoard((n) => `<div style="position:absolute;left:0;top:0">${[2 * n, 2 * n + 1].map((i) => `<img src="small${i}.png">`).join("")}${n < 24 ? `<img src="photo${n}.png">` : ""}</div>`, files);
  const boxes: number[] = [];
  for (const kind of ["original", "lossless", "share"]) {
    const pdf = await pdfOf(board, kind, true);
    expect(pdf).toMatchObject(fits(kind, 100));
    boxes.push(pdf.boxes);
  }
  expect(boxes[2]).toBeGreaterThan(boxes[1]! + 90); // each page was made twice
}, 300_000);

it("a PDF to share that has no room for a second try is the first one", async () => {
  const board = await newBoard(), PAGES = 240;
  for (let i = 0; i < 540; i++) await put(board, `s${i}.png`, png(20 + (i % 60), 20 + Math.floor(i / 60), null, 32));
  for (let i = 0; i < PAGES; i++) await put(board, `p${i}.html`, `<!doctype html><h1>${i}</h1>${[0, 1, 2].map((k) => i + k * PAGES).filter((n) => n < 540).map((n) => `<img src="s${n}.png">`).join("")}`);
  for (const kind of ["original", "share"]) expect(await pdfOf(board, kind, true)).toMatchObject(fits(kind, PAGES));
}, 300_000);

it.fails("a PDF to share is the first one when the last page of a second one would take the last boxes (engine/patches/27)", async () => {
  const board = await newBoard(), PAGES = 5, EACH = 170; // more than the engine keeps, so that the second try reads them again
  for (let i = 0; i < PAGES * EACH; i++) await put(board, `s${i}.png`, png(76 + (i % 60), 76 + Math.floor(i / 60), null, 4));
  for (let i = 0; i < PAGES; i++) await put(board, `p${i}.html`, `<!doctype html><h1>${i}</h1>${Array.from({ length: EACH }, (_, k) => `<img src="s${i * EACH + k}.png" width=60>`).join("")}`);
  expect(await pdfOf(board, "share", true)).toMatchObject(fits("share", PAGES));
}, 300_000);

it("a PDF to share that stops for its large photos says so, and that Original needs less", async () => {
  // Of 4000 x 3000 pixels in one colour, made as large as such a photo is by what comes after its end.
  const photo = gunzipSync(Buffer.from(FLAT_PHOTO, "base64")), board = await newBoard(), deck = async (compression: string) => { const r = await send(`/export/default/deck.pdf?compression=${compression}&board=${board}`); return [r.status, r.status === 200 ? "" : ((await r.json()) as { error: string }).error]; };
  for (let i = 0; i < 4; i++) {
    await put(board, `photo${i}.jpg`, Buffer.concat([photo, Buffer.alloc(2_900_000, i)]));
    await put(board, `p${i}.html`, `<!doctype html><h1>${i}</h1><img src="photo${i}.jpg" style="width:900px">`);
  }
  const why = /^Tissue stopped during export\S*\. The drawing engine needed .* each photo is unpacked and made smaller, and the largest here has 4000 x 3000 pixels\. The compression "Original" .* needs less memory/;
  expect(await deck("original")).toEqual([200, ""]);
  expect(await deck("share")).toEqual([500, expect.stringMatching(why)]);
  expect(await call("export.pdf", { compression: "share" }, { board, status: 500 })).toEqual({ error: expect.stringMatching(why) });
  // Glass is still told from photos.
  const glass = await newBoard();
  await put(glass, "small.png", png(300, 200, null));
  await put(glass, "p.html", striped([3840, 2160], "backdrop-filter:blur(36px)", `<img src="small.png">${'<div class="pane"></div>'.repeat(6)}`));
  await call("card.update", { id: await idOf(glass, "p.html"), viewport: [3840, 2160], exact: true }, { board: glass });
  const r = await send(`/export/default/deck.pdf?compression=share&board=${glass}`), said = await r.text();
  expect([r.status, said]).toEqual([500, expect.stringContaining("What costs most are effects")]);
}, 240_000);

it("a PDF is made in a new instance when the pictures before it took the boxes, and says so when it has too many photos itself", async () => {
  const board = await newBoard(), pdf = async () => { const r = await send(`/export/default/deck.pdf?board=${board}`); return { status: r.status, pages: r.headers.get("x-canvas-pdf-pages"), said: r.status === 200 ? "" : await r.text() }; };
  for (let i = 0; i < 60; i++) await put(board, `p${i}.html`, `<!doctype html><h1>Slide ${i}</h1>`);
  await call("board.get", {}, { board });
  await inside(board, (o) => { while (o.engine.wasm.nw_boxes_made() < 1000); });
  expect(await pdf()).toEqual({ status: 200, pages: "60", said: "" });
  const photo = (n: number) => `<img src="data:image/png;base64,${Buffer.from(png(2, 2, [n & 255, n >> 8, 90])).toString("base64")}">`;
  for (let i = 0; i < 4; i++) await put(board, `q${i}.html`, `<!doctype html>${Array.from({ length: 300 }, (_, k) => photo(i * 300 + k)).join("")}`);
  expect(await pdf()).toEqual({ status: 413, pages: null, said: expect.stringContaining("too many pages and photos") });
}, 240_000);

it("cuts a picture into strips that meet, with room around for what is soft", () => {
  for (const [width, height] of [[1800, 3200], [1, 1], [333, 47], [4000, 2000]] as const) {
    let at = 0;
    while (at < height) {
      const { top, height: high, from, to } = stripAt(at, linesOf(width), 100, height);
      expect(top + from).toBe(at);
      expect([top >= 0, top + high <= height, to > from, to <= high]).toEqual([true, true, true, true]);
      at += to - from;
    }
    expect(at).toBe(height);
  }
  expect(linesOf(100_000)).toBe(LEAST_LINES);
});
