// Tiles (src/tiles.ts), on the real wasm: put together they are the whole picture, and nobody can make a board draw without an end.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { TILE, Tiles } from "../src/tiles";
import { call, newBoard, send, stub } from "./helpers";
import { pixels } from "./pages";

const inside = <T>(board: string, work: (o: any) => T | Promise<T>) => runInDurableObject(stub(board), (o) => work(o));
const { visitorsMs } = Tiles;
afterEach(() => { Tiles.visitorsMs = visitorsMs; });

const page = (body: string, head = "") => `<!doctype html><style>*{margin:0}body{background:#fff}</style>${head}${body}`;
async function design(board: string, name: string, html: string, viewport = [700, 500]) {
  const put = await send(`/files/default/${encodeURI(name)}?board=${board}`, { method: "PUT", body: html });
  if (put.status !== 200) throw new Error(await put.text());
  const card = (await call("board.get", {}, { board })).cards.find((c: any) => c.htmlPath?.endsWith(`/${name}`));
  await call("card.update", { id: card.id, viewport, exact: true }, { board });
  return card.id as string;
}
async function get(board: string, id: string, query: string, { tag = "", secret = "" } = {}) {
  const r = await send(`/render/default/${id}?${query}&board=${secret || board}`, { headers: tag ? { "if-none-match": tag } : {} }, ...(secret ? [null] as const : []));
  return { status: r.status, headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) };
}
/** How often the engine drew, so far. */
const drawings = (board: string) => inside(board, (o) => {
  if (o.drawings === undefined) {
    const { attempt } = o;
    o.drawings = 0;
    o.attempt = function (this: any, what: string, ...rest: unknown[]) { if (what === "render") o.drawings++; return attempt.call(this, what, ...rest); };
  }
  return o.drawings as number;
});
const secretOf = async (board: string) => (await call("share.create", {}, { board })).url.split("/s/")[1] as string;

/** All tiles at scale 2 against the whole picture: the largest difference of a colour, and the share of pixels that differ by more than 8. */
async function compare(board: string, id: string, [w, h] = [700, 500]) {
  const whole = pixels((await get(board, id, "scale=2")).body);
  expect([whole.width, whole.height]).toEqual([w! * 2, h! * 2]);
  let most = 0, other = 0, seen = 0;
  for (let y = 0; y * TILE < h! * 2; y++) for (let x = 0; x * TILE < w! * 2; x++) {
    const r = await get(board, id, `scale=2&tile=${x},${y}`);
    expect(r.status).toBe(200);
    const tile = pixels(r.body);
    expect([tile.width, tile.height]).toEqual([Math.min(TILE + 2, w! * 2 - x * TILE), Math.min(TILE + 2, h! * 2 - y * TILE)]);
    for (let j = 0; j < tile.height; j++) for (let i = 0; i < tile.width; i++) {
      const a = tile.at(i, j), b = whole.at(x * TILE + i, y * TILE + j), d = Math.max(Math.abs(a[0]! - b[0]!), Math.abs(a[1]! - b[1]!), Math.abs(a[2]! - b[2]!));
      if (d > most) most = d;
      if (d > 8) other++;
      seen++;
    }
  }
  return { most, other: other / seen };
}

const WORDS = `<h1 style="font:700 90px sans-serif">Sharp words, 100%</h1><p style="font:18px/1.6 serif;padding:20px">${"Some text that goes on over the edges of the tiles. ".repeat(18)}</p>`;
it.each([
  ["words", page(WORDS)],
  ["blur, shadow and gradient", page(`<div style="height:500px;background:linear-gradient(120deg,#f60,#06f)"><div style="position:absolute;left:180px;top:180px;width:200px;height:150px;background:#fff;filter:blur(14px)"></div><div style="position:absolute;left:220px;top:90px;width:260px;height:60px;background:#222;box-shadow:0 12px 40px #000;border-radius:20px"></div></div>`)],
  ["glass over an edge", page(`<div style="height:500px;background:repeating-linear-gradient(90deg,#f33 0 30px,#33f 30px 60px)"><div style="position:absolute;left:150px;top:150px;width:260px;height:200px;backdrop-filter:blur(8px);background:#ffffff40"></div></div>`)],
  ["what goes by the size of the page", page(`<div style="position:fixed;right:0;bottom:0;width:50vw;height:50vh;background:#283"></div><style>@media (max-width:600px){body{background:red}}</style>`)],
])("tiles are the whole picture: %s", async (_, html) => {
  const board = await newBoard(), { most, other } = await compare(board, await design(board, "a.html", html));
  expect(other).toBeLessThan(0.002);
  expect(most).toBeLessThan(140); // the edge of a letter, on another part of a pixel
});

it("tiles are the whole picture: a photo", async () => {
  // Soft and hard changes of colour, as a PNG of 320x200.
  const [w, h] = [320, 200], raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([128 + 120 * Math.sin(x / 9 + y / 30), 128 + 120 * Math.sin((x * y) / 900), (x >> 4) % 2 ? 220 : y], y * (w * 3 + 1) + 1 + x * 3);
  const part = (type: string, body: Buffer) => { const rest = Buffer.concat([Buffer.from(type), body]), out = Buffer.alloc(rest.length + 8); out.writeUInt32BE(body.length); rest.copy(out, 4); out.writeUInt32BE(crc32(rest), rest.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head.set([8, 2], 8);
  const board = await newBoard();
  await send(`/files/default/photo.png?board=${board}`, { method: "PUT", body: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", deflateSync(raw)), part("IEND", Buffer.alloc(0))]) });
  const id = await design(board, "a.html", page(`<img src="photo.png" style="position:absolute;left:33px;top:21px;width:611px;height:433px">`));
  expect([...pixels((await get(board, id, "scale=2")).body).at(500, 500)]).not.toEqual([255, 255, 255]);
  const { most, other } = await compare(board, id);
  expect(other).toBeLessThan(0.002);
});

it.each([
  ["a card", 4, `<div style="position:absolute;left:150px;top:120px;width:400px;height:180px;border-radius:24px;background:#fff;box-shadow:0 24px 60px rgba(0,0,0,.35)"></div>`],
  ["words", 8, `<h1 style="position:absolute;left:60px;top:70px;font:700 90px sans-serif;color:transparent;text-shadow:0 0 24px #000">Soft</h1>`],
  ["wide glass", 4, `<div style="height:500px;background:repeating-linear-gradient(90deg,#f33 0 90px,#33f 90px 180px)"><div style="position:absolute;left:100px;top:90px;width:300px;height:200px;backdrop-filter:blur(30px)"></div></div>`],
])("what is soft goes on from one tile to the next: %s", async (_, scale, html) => {
  const board = await newBoard(), id = await design(board, "a.html", page(html)), tiles = new Map<string, ReturnType<typeof pixels>>();
  for (let y = 0; y < 3; y++) for (let x = 0; x < 5; x++) tiles.set(`${x},${y}`, pixels((await get(board, id, `scale=${scale}&tile=${x},${y}`)).body));
  let most = 0, darkest = 255;
  // The first columns and lines of a tile are also the last ones of the tile before.
  const same = (one: ReturnType<typeof pixels>, x: number, y: number, other: ReturnType<typeof pixels>, i: number, j: number) => {
    const a = one.at(x, y)[0]!;
    most = Math.max(most, Math.abs(a - other.at(i, j)[0]!));
    darkest = Math.min(darkest, a);
  };
  for (let y = 0; y < 3; y++) for (let x = 0; x < 5; x++) for (let i = 0; i < TILE; i++) {
    const one = tiles.get(`${x},${y}`)!, right = tiles.get(`${x + 1},${y}`), below = tiles.get(`${x},${y + 1}`);
    if (right && i < right.height) same(one, TILE, i, right, 0, i);
    if (below && i < below.width) same(one, i, TILE, below, i, 0);
  }
  expect(darkest).toBeLessThan(230);
  expect(most).toBeLessThanOrEqual(3);
});

it("a page in a folder finds its styles, and the frame around it stays nowhere", async () => {
  const board = await newBoard();
  await send(`/files/default/deck/look.css?board=${board}`, { method: "PUT", body: "body{background:#0a0}" });
  const id = await design(board, "deck/a b.html", page("", "<link rel=stylesheet href=look.css>"));
  expect([...pixels((await get(board, id, "scale=8&tile=10,7")).body).at(9, 9)]).toEqual([0, 170, 0]);
  const names = await inside(board, (o) => o.ctx.storage.sql.exec("SELECT path FROM files").toArray().map((r: any) => r.path as string));
  expect(names.filter((name: string) => name.includes(".tile"))).toEqual([]);
  expect((await call("board.get", {}, { board })).cards.length).toBe(1);
});

it("a page that names files which are not there has tiles", async () => {
  const board = await newBoard();
  const id = await design(board, "a.html", page(`<div style="background:url(gone.svg);height:99px"></div><iframe src="gone.html"></iframe>`, "<link rel=stylesheet href=gone.css><link rel=stylesheet href=a.html/gone.css>"));
  expect((await get(board, id, "scale=2")).status).toBe(200);
  for (const scale of [2, 4, 8]) expect((await get(board, id, `scale=${scale}&tile=0,0`)).status).toBe(200);
});

it("the tiles of one page do not count for the picture of another", async () => {
  const board = await newBoard(), pictures = () => inside(board, (o) => o.ctx.storage.sql.exec("SELECT reads FROM pictures WHERE card = ?", c).toArray().map((r: any) => r.reads as string));
  const put = (name: string, body: string) => send(`/files/default/${name}?board=${board}`, { method: "PUT", body });
  await put("a.css", "body{background:#00f}");
  const a = await design(board, "a.html", page("", "<link rel=stylesheet href=a.css>")), c = await design(board, "c.html", page("c"));
  await get(board, c, "scale=1");
  await get(board, a, "scale=4&tile=0,0");
  await get(board, c, "scale=4&tile=0,0");
  await get(board, c, "scale=0.5");
  const before = await pictures();
  expect(before.length).toBe(2);
  expect(before.join()).not.toMatch(/a\.css|\.tile/);
  await put("a.css", "body{background:#0f0}");
  expect(await pictures()).toEqual(before);
});

it("refuses what is no tile of the page, without drawing", async () => {
  const board = await newBoard(), id = await design(board, "a.html", page(WORDS)), secret = await secretOf(board), before = await drawings(board);
  for (const query of ["scale=3&tile=0,0", "scale=16&tile=0,0", "tile=0,0", "scale=2&tile=", "scale=2&tile=3,0", "scale=2&tile=0,2", "scale=2&tile=-1,0", "scale=2&tile=0.5,0", "scale=2&tile=99999,0", "scale=8.0&tile=0,0", "scale=1&tile=0,0"]) {
    expect([query, (await get(board, id, query)).status]).toEqual([query, 400]);
    expect([query, (await get(board, id, query, { secret })).status]).toEqual([query, 400]);
  }
  expect((await get(board, "no-such-card", "scale=2&tile=0,0")).status).toBe(404);
  expect((await get(board, "no-such-card", "scale=2&tile=0,0", { secret })).status).toBe(404);
  expect(await drawings(board)).toBe(before);
});

it("a browser's tile is right until the design changes, also through its styles, and that is said without drawing", async () => {
  const board = await newBoard();
  const style = (colour: string) => send(`/files/default/look.css?board=${board}`, { method: "PUT", body: `body{background:${colour}}` });
  await style("#00f");
  const id = await design(board, "a.html", page("", "<link rel=stylesheet href=look.css>"));
  await get(board, id, "scale=2");
  const first = await get(board, id, "scale=4&tile=1,1"), tag = first.headers.get("etag")!;
  expect(first.headers.get("cache-control")).toBe("private, no-cache");
  const before = await drawings(board);
  expect((await get(board, id, "scale=4&tile=1,1", { tag })).status).toBe(304);
  await evictDurableObject(stub(board));
  expect((await get(board, id, "scale=4&tile=1,1", { tag })).status).toBe(304);
  expect(await drawings(board)).toBeLessThanOrEqual(before);
  expect((await get(board, id, "scale=4&tile=2,1", { tag })).status).toBe(200);
  await style("#f00");
  const after = await get(board, id, "scale=4&tile=1,1", { tag });
  expect(after.status).toBe(200);
  expect([...pixels(after.body).at(5, 5)]).toEqual([255, 0, 0]);
  await get(board, id, "scale=2");
  expect((await get(board, id, "scale=4&tile=1,1")).headers.get("etag")).not.toBe(tag);
});

it("glass on a page without a ground of its own keeps its whole picture", async () => {
  const board = await newBoard();
  const id = await design(board, "a.html", `<!doctype html><style>body{margin:0}</style><div style="width:200px;height:200px;background:#06f"></div><div style="position:absolute;left:100px;top:100px;width:300px;height:200px;backdrop-filter:invert(1)"></div>`);
  // Also before there is a picture of it.
  expect((await get(board, id, "scale=2&tile=0,0")).status).toBe(413);
  const first = await drawings(board);
  expect((await get(board, id, "scale=2&tile=0,0")).status).toBe(413);
  expect(await drawings(board)).toBe(first);
  await get(board, id, "scale=2");
  expect((await get(board, id, "scale=2&tile=0,0")).status).toBe(413);
  const before = await drawings(board);
  expect((await get(board, id, "scale=8&tile=3,0")).status).toBe(413);
  expect(await drawings(board)).toBe(before);
});

it("too much for one scale is remembered, until the design changes", async () => {
  const board = await newBoard(), id = await design(board, "a.html", page(WORDS)), secret = await secretOf(board);
  await get(board, id, "scale=2");
  // As if there were no memory for a tile at scale 8.
  await inside(board, (o) => { const { tileOfPage } = o; o.tileOfPage = function (this: any, ...all: any[]) { return all[3].scale === 8 ? null : tileOfPage.apply(this, all); }; });
  expect((await get(board, id, "scale=8&tile=0,0", { secret })).status).toBe(413);
  await inside(board, (o) => { delete o.tileOfPage; });
  expect((await get(board, id, "scale=8&tile=1,0")).status).toBe(413);
  expect((await get(board, id, "scale=4&tile=0,0", { secret })).status).toBe(200);
  await send(`/files/default/a.html?board=${board}`, { method: "PUT", body: page(`${WORDS}!`) });
  await get(board, id, "scale=2");
  expect((await get(board, id, "scale=8&tile=1,0")).status).toBe(200);
});

it("visitors together get so much and no more, the owner and whole pictures go on", async () => {
  const board = await newBoard(), id = await design(board, "a.html", page(WORDS)), secret = await secretOf(board);
  await get(board, id, "scale=2");
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => get(board, id, `scale=8&tile=${i % 10},${Math.floor(i / 10)}`, { secret })));
  expect(new Set(all.map((r) => r.status))).toEqual(new Set([200, 429]));
  expect(all.find((r) => r.status === 429)!.headers.get("retry-after")).toBe("3");
  expect((await get(board, id, "scale=8&tile=0,0", { secret })).status).toBe(200);
  Tiles.visitorsMs = 0;
  expect((await get(board, id, "scale=8&tile=0,1", { secret })).status).toBe(429);
  expect((await get(board, id, "scale=8&tile=0,1")).status).toBe(200);
  expect((await get(board, id, "scale=2", { secret })).status).toBe(200);
});

it("an edit does not wait for all the tiles that are asked for", async () => {
  const board = await newBoard(), id = await design(board, "a.html", page(WORDS));
  await get(board, id, "scale=2");
  let there = 0;
  const all = Array.from({ length: 80 }, (_, i) => get(board, id, `scale=8&tile=${i % 10},${Math.floor(i / 10)}`).then((r) => { there++; return r.status; }));
  await call("card.add", { kind: "note", text: "meanwhile" }, { board });
  expect(there).toBeLessThan(80);
  expect(new Set(await Promise.all(all))).toEqual(new Set([200]));
});

it("the owner's tiles come before those of visitors, and what needs several turns gets them between two tiles", async () => {
  const tiles = new Tiles(), drawn: string[] = [];
  const heavy = (name: string) => () => { let n = 0; for (let i = 0; i < 2e8; i++) n = (n + i) | 0; drawn.push(name + (n && "")); return new Response(); };
  const all = [tiles.inTurn(true, heavy("visitor")), tiles.inTurn(true, heavy("visitor")), tiles.inTurn(true, heavy("visitor")), tiles.inTurn(false, heavy("owner")), tiles.inTurn(false, heavy("owner"))];
  for (let turn = 0; turn < 8; turn++) await scheduler.wait(0);
  expect(drawn.length).toBeLessThanOrEqual(2);
  await Promise.all(all);
  expect(drawn).toEqual(["visitor", "owner", "owner", "visitor", "visitor"]);
  await expect(tiles.inTurn(false, () => { throw new Error("no"); })).rejects.toThrow("no");
  expect((await tiles.inTurn(false, () => new Response())).status).toBe(200);
});

it("goes on after more tiles than one instance can draw, in little memory", async () => {
  const board = await newBoard(), id = await design(board, "a.html", page(WORDS), [1280, 800]);
  await get(board, id, "scale=2");
  for (let round = 0; round < 5; round++) {
    const all = await Promise.all(Array.from({ length: 260 }, (_, i) => get(board, id, `scale=8&tile=${i % 20},${Math.floor(i / 20)}`)));
    expect(new Set(all.map((r) => r.status))).toEqual(new Set([200]));
  }
  const memory = await inside(board, (o) => o.engine.memoryBytes as number);
  expect(memory).toBeGreaterThan(0);
  expect(memory).toBeLessThan(64 * 2 ** 20);
});
