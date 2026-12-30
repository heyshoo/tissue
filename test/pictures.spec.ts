// Saved pictures (src/pictures.ts), on the real wasm: a slide is drawn once, and never shown as it was before a change.
import { abortAllDurableObjects, createExecutionContext, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { FONTS } from "../gen/fonts";
import Front from "../src/front";
import { Pictures, type Ready } from "../src/pictures";
import { previewOf, withoutPaleEdge } from "../src/preview";
import { hashSecret, VisitorPictures } from "../src/share";
import { TOO_SLOW } from "../src/stored";
import { call, newBoard, Page, send, sleep, stub } from "./helpers";
import { cardsOf, idOf, inside, page, png, put, sha, through as throughOf } from "./pages";
import { countRows } from "./rows";

/** Until the bucket has what is on its way there. */
const written = (board: string) => inside(board, async (o) => { await Promise.all([...o.pictures.writing.values()].map((w: any) => w.done)); });
const { limitMs, restMs } = Pictures, { ms } = TOO_SLOW;
afterEach(() => { vi.restoreAllMocks(); Object.assign(Pictures, { limitMs, restMs }); TOO_SLOW.ms = ms; });
/** A picture as the page gets it, and whether it was drawn for that. */
async function look(board: string, id: string, { scale = "0.5", tag = "", project = "default", secret = "" } = {}) {
  const before = await inside(board, (o) => {
    o.drawings ??= 0;
    if (!o.counted) {
      const { attempt } = o;
      o.counted = true;
      o.attempt = function (this: any, what: string, ...rest: unknown[]) { if (what === "render") o.drawings++; return attempt.call(this, what, ...rest); };
    }
    return o.drawings as number;
  });
  const r = await send(`/render/${project}/${id}?scale=${scale}&board=${secret || board}`, { headers: tag ? { "if-none-match": tag } : {} }, ...(secret ? [null] as const : []));
  const headers = Object.fromEntries(r.headers), bytes = await r.arrayBuffer();
  await written(board);
  return { status: r.status, headers, hash: await sha(bytes), size: bytes.byteLength, drawn: (await inside(board, (o) => o.drawings as number)) > before };
}

/** As it goes out: Napkin's own, without the pale edge. */
const cut = (o: any, project: string, id: string, scale: string, body: Uint8Array) => withoutPaleEdge(body, (JSON.parse(o.pictures.shows(project, id))[1] ?? [1, 1]).map((n: number) => n * Number(scale)));
/** What a new instance draws, with nothing left behind: neither files nor saved pictures change. */
const truth = async (board: string, id: string, scale = "0.5", project = "default") => {
  const body = await inside(board, async (o) => {
    // With no image missing, as this goes past what gets them.
    const files = o.ctx.storage.sql.exec("SELECT file FROM objects").toArray().map((r: any) => r.file);
    o.images.hold(files);
    await o.images.load(files);
    const { hub } = o, undo = new Error("undo");
    let body: Uint8Array | null = null;
    try {
      o.ctx.storage.transactionSync(() => {
        const engine = o.open();
        engine.begin(Date.now());
        const reply = engine.get("render", project, id, { scale });
        body = reply.status === 200 ? cut(o, project, id, scale, reply.body) : null;
        throw undo;
      });
    } catch (e) {
      if (e !== undo) throw e;
    }
    o.hub = hub;
    o.images.release(files);
    return body as Uint8Array<ArrayBuffer> | null;
  });
  return body && sha(body);
};
/** The pictures that are right, or were when the object was last asked. */
const rows = (board: string) => inside(board, (o) => o.ctx.storage.sql.exec("SELECT card, scale, object IS NOT NULL AS stored, size FROM pictures WHERE build <> '' ORDER BY id").toArray().map((r: any) => ({ ...r, scale: String(r.scale) })) as { card: string; scale: string; stored: number; size: number }[]);
/** The number that is another one each time a card's picture was outdated: a page asks again then. */
const looksOf = async (board: string, project = "") => ((await call("board.get", {}, { board, project })).looks ?? {}) as Record<string, number>;
const objects = async (board: string) => {
  const prefix = `${stub(board).id}/`, all: string[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await env.PICTURES.list({ prefix, cursor });
    all.push(...page.objects.map(({ key }) => key));
    if (!page.truncated) return all.sort();
    cursor = page.cursor;
  }
};
/** The keys that rows have, or that are to be deleted: those a row had before, and those of rows that are gone. */
const named = (board: string, which: "pictures" | "unwanted") => inside(board, (o) => o.ctx.storage.sql.exec(which === "pictures" ? "SELECT object FROM pictures WHERE object IS NOT NULL ORDER BY object"
  : "SELECT object FROM unwanted UNION SELECT key.value ->> 0 FROM pictures, json_each(headers, '$.old') AS key ORDER BY 1").toArray().map((r: any) => r.object) as string[]);
/** Objects that nothing names, and rows whose object is not there. */
const orphans = async (board: string) => {
  await written(board);
  const there = new Set(await objects(board)), rows = await named(board, "pictures"), known = new Set([...rows, ...(await named(board, "unwanted"))]);
  return [...there].filter((key) => !known.has(key)).length + rows.filter((key) => !there.has(key)).length;
};
/** As if so many minutes had gone by for what is to be deleted. */
const later = (board: string, minutes: number) => inside(board, (o) => {
  const { sql } = o.ctx.storage;
  sql.exec("UPDATE unwanted SET since = since - ?", minutes * 60);
  for (const { id, headers } of sql.exec("SELECT id, headers FROM pictures WHERE json_type(headers, '$.old') = 'array'").toArray()) {
    const all = JSON.parse(headers);
    sql.exec("UPDATE pictures SET headers = ? WHERE id = ?", JSON.stringify({ ...all, old: all.old.map(([key, since]: [string, number]) => [key, since - minutes * 60_000]) }), id);
  }
  o.pictures.forget();
});

const font = (name: string) => FONTS.find(([n]) => n === name)![1];

it("a picture is drawn once, then answered without the wasm, also after a restart, with the same headers", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  const id = await idOf(board, "a.html"), first = await look(board, id);
  expect(first).toMatchObject({ status: 200, drawn: true, headers: { "content-type": "image/png", "cache-control": "private, no-cache", "x-content-type-options": "nosniff", etag: `"${first.hash}"` } });
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  await evictDurableObject(stub(board));
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  expect(await inside(board, (o) => o.engine)).toBe(null);
  // A browser that has it.
  for (const tag of [first.headers.etag!, `W/${first.headers.etag}`, `"x", ${first.headers.etag}`, "*"]) {
    const r = await look(board, id, { tag });
    expect(r).toMatchObject({ status: 304, size: 0, drawn: false });
    expect(r.headers).toMatchObject({ etag: first.headers.etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" });
    expect(r.headers["content-type"]).toBeUndefined();
  }
  expect((await look(board, id, { tag: '"other"' })).status).toBe(200);
  // Drawn anew with the same outcome, it is still the browser's.
  await inside(board, (o) => o.ctx.storage.sql.exec("DELETE FROM pictures"));
  expect(await look(board, id, { tag: first.headers.etag })).toMatchObject({ status: 304, size: 0, drawn: true });
  expect(await truth(board, id)).toBe(first.hash);
  expect(await rows(board)).toHaveLength(1);
});

it("whatever a page shows changes its picture, and a browser's copy is not confirmed", async () => {
  const board = await newBoard();
  await put(board, "colours.css", ":root{--c:red}");
  await put(board, "look.css", "@import 'colours.css'; @font-face{font-family:F;src:url(f.ttf)} h1{color:var(--c);font:60px F}");
  await put(board, "f.ttf", font("Cousine-Regular.ttf"));
  await put(board, "p.png", png(8, 8, [255, 0, 0]));
  await put(board, "inner.html", page("<h2>inner</h2>"));
  await put(board, "a.html", page("<h1>Hello</h1><img src=p.png width=200><img src=later.svg width=100><iframe src=inner.html></iframe>", "<link rel=stylesheet href=look.css>"));
  const id = await idOf(board, "a.html"), as = { board }, seen = new Set<string>();
  const html = page("<h1>Changed</h1><img src=p.png width=200><img src=later.svg width=100><iframe src=inner.html></iframe>", "<link rel=stylesheet href=look.css>");
  const svg = (c: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${c}"/></svg>`;
  const files = (work: (files: any, folder: string) => void, changed: string[]) => inside(board, (o) => o.answer("upload", (engine: any) => {
    const folder = `/boards/${board}`;
    work(o.files, folder);
    engine.filesChanged(changed.map((name) => `${folder}/${name}`));
    return { status: 200, headers: {}, body: new Uint8Array(0) };
  }));
  const changes: [string, () => Promise<unknown>, boolean?][] = [
    ["the page, by PUT", () => put(board, "a.html", html)],
    ["the page, by artboard.patch", () => call("artboard.patch", { cardId: id, selector: "h1", text: "Patched" }, as)],
    ["the page, by file.write", () => call("file.write", { path: "a.html", content: html.replace("Changed", "Written") }, as)],
    ["the stylesheet, by PUT", () => put(board, "look.css", "@import 'colours.css'; @font-face{font-family:F;src:url(f.ttf)} h1{color:var(--c);font:70px F}")],
    ["the stylesheet, by file.write", () => call("file.write", { path: "look.css", content: "@import 'colours.css'; @font-face{font-family:F;src:url(f.ttf)} h1{color:var(--c);font:80px F}" }, as)],
    ["the stylesheet that it imports", () => put(board, "colours.css", ":root{--c:lime}")],
    ["the picture, with one of the same length", () => put(board, "p.png", png(8, 8, [0, 0, 255]))],
    ["a picture that was missing", () => put(board, "later.svg", svg("red"))],
    ["the font", () => put(board, "f.ttf", font("Tinos-Regular.ttf"))],
    ["the page in the frame", () => put(board, "inner.html", page("<h2>other</h2>"))],
    ["the card's size", () => call("card.update", { id, viewport: [1000, 700] }, as)],
    ["a picture that goes", () => files((f, dir) => f.remove(`${dir}/later.svg`), ["later.svg"])],
    ["a picture that is renamed", () => files((f, dir) => f.rename(`${dir}/p.png`, `${dir}/q.png`), ["p.png", "q.png"])],
    ["a picture that is renamed back", () => files((f, dir) => f.rename(`${dir}/q.png`, `${dir}/p.png`), ["p.png", "q.png"]), true],
    ["the page in the frame, which goes", () => files((f, dir) => f.remove(`${dir}/inner.html`), ["inner.html"])],
    ["the page in the frame, which comes by another's name", () => files((f, dir) => { f.write(`${dir}/x.html`, new TextEncoder().encode(page("<h2>x</h2>")), 1); f.rename(`${dir}/x.html`, `${dir}/inner.html`); }, ["x.html", "inner.html"])],
  ];
  let last = await look(board, id);
  seen.add(last.hash);
  for (const [what, change, known] of changes) {
    expect((await look(board, id)).drawn, `before ${what}`).toBe(false);
    await change();
    const now = await look(board, id, { tag: last.headers.etag });
    expect([now.status, now.drawn, seen.has(now.hash)], what).toEqual([200, true, known ?? false]);
    expect(now.hash, what).toBe(await truth(board, id));
    seen.add(now.hash);
    last = now;
  }
  expect(await orphans(board)).toBe(0);
});

it("what no picture shows leaves them all, and an edit of one plain page leaves the others", async () => {
  const board = await newBoard(), as = { board, agent: "ada" };
  for (const name of ["a", "b"]) await put(board, `${name}.html`, page(`<h1>${name}</h1>`));
  await put(board, "frame.html", page("<iframe src=b.html></iframe>"));
  const [a, b, frame] = [await idOf(board, "a.html"), await idOf(board, "b.html"), await idOf(board, "frame.html")];
  const drawn = async () => { const out: boolean[] = []; for (const id of [a, b, frame]) out.push((await look(board, id)).drawn); return out; };
  expect(await drawn()).toEqual([true, true, true]);
  await call("card.update", { id: a, x: 4000, y: 10, w: 300, h: 200, title: "Moved" }, as);
  const { id: note } = await call("card.add", { kind: "note", text: "<h1>.html" }, as);
  await call("connect", { from: a, to: note }, as);
  await call("card.delete", { id: note }, as);
  await call("selection.set", { cardIds: [a] }, as);
  await call("agent.claim", { targetId: a, ttlSeconds: 60 }, as);
  await call("agent.broadcast", { text: "hi" }, as);
  await call("artboard.shot", { cardId: a }, as);
  await call("export.pdf", {}, as);
  await (await send(`/export/default/x.pdf?board=${board}`)).arrayBuffer();
  expect(await drawn()).toEqual([false, false, false]);
  await put(board, "a.html", page("<h1>A</h1>"));
  expect(await drawn()).toEqual([true, false, false]);
  await call("file.write", { path: "b.html", content: page("<h1>B</h1>") }, as);
  expect(await drawn()).toEqual([false, true, true]);
  // The PDF loads all pages in one call, and the pictures after it are drawn from those.
  await inside(board, (o) => (o.engine = null));
  await call("export.pdf", {}, as);
  await inside(board, (o) => { o.openedAt = o.files.changes; o.ctx.storage.sql.exec("DELETE FROM pictures"); });
  expect(await drawn()).toEqual([true, true, true]);
  await put(board, "b.html", page("<h1>BB</h1>"));
  expect((await drawn()).slice(1)).toEqual([true, true]);
  // Files that no page looks for, new or changed.
  await put(board, "new.css", "");
  await put(board, "new.css", "h1{}");
  await put(board, "sub/new.png", png(2, 2, [1, 2, 3]));
  expect(await drawn()).toEqual([false, false, false]);
});

it("pictures go with their card, are not those of another card after board.restore, and undo draws again", async () => {
  const board = await newBoard(), as = { board };
  await put(board, "a.html", page("<h1>One</h1>"));
  await put(board, "b.html", page("<h1>Two</h1>"));
  const a = await idOf(board, "a.html"), b = await idOf(board, "b.html"), was = await look(board, a);
  await look(board, b);
  const { cards, edges } = await call("board.get", {}, as);
  await call("card.delete", { id: a }, as);
  expect((await rows(board)).map((r) => r.card)).toEqual([b]);
  expect((await look(board, a)).status).toBe(404);
  await call("board.restore", { cards, edges, replace: true }, as);
  expect(await look(board, a)).toEqual(was); // drawn
  // The same card with the other's page, and another size: as an undo may bring back.
  const swapped = cards.map((c: any) => (c.id === a ? { ...c, htmlPath: cards.find((d: any) => d.id === b).htmlPath } : { ...c, viewport: [900, 500] }));
  await call("board.restore", { cards: swapped, edges, replace: true }, as);
  for (const id of [a, b]) {
    const now = await look(board, id);
    expect([now.drawn, now.hash]).toEqual([true, await truth(board, id)]);
  }
  // Undo of an edit: the old bytes again.
  await call("board.restore", { cards, edges, replace: true }, as);
  await put(board, "a.html", page("<h1>Three</h1>"));
  expect((await look(board, a, { tag: was.headers.etag })).status).toBe(200);
  await put(board, "a.html", page("<h1>One</h1>"));
  expect((await look(board, a)).hash).toBe(was.hash);
  expect(await orphans(board)).toBe(0);
});

it("a project's pictures are its own, and a user's file with a name like Napkin's counts", async () => {
  const board = await newBoard();
  await call("projects.create", { name: "deck" }, { board });
  await put(board, "export/x.css", "h1{color:red}", "deck");
  await put(board, "sub/board.json", "{}", "deck");
  await put(board, "a.html", page("<h1>Deck</h1>", "<link rel=stylesheet href=export/x.css>"), "deck");
  await call("artboard.open", { path: "a.html" }, { board, project: "deck" });
  const { id } = (await cardsOf(board, "deck"))[0]!, first = await look(board, id, { project: "deck" });
  expect(first.status).toBe(200);
  expect((await look(board, id, { project: "deck" })).drawn).toBe(false);
  expect((await look(board, id)).status).toBe(404);
  await put(board, "export/x.css", "h1{color:blue}", "deck");
  const next = await look(board, id, { project: "deck" });
  expect([next.drawn, next.hash === first.hash]).toEqual([true, false]);
  // Names like those of Napkin's own files.
  const names = ["sub/.canvas-data/exports/x.css", ".x.blood-tmp-1", ".x.blood-tmp-1.css", "sub/.x.blood-tmp-1.css", ".board.json.blood-tmp-1", "a'b [*]?.css"];
  await call("file.write", { path: "a.html", content: page("<h1>Deck</h1>", names.map((n) => `<link rel=stylesheet href="${encodeURI(n).replace("?", "%3F")}">`).join("")).replace("<!doctype html>", "") }, { board, project: "deck" });
  for (const [i, path] of names.entries()) {
    const last = await look(board, id, { project: "deck" });
    await call("file.write", { path, content: `h1{color:rgb(${i},200,0) !important}` }, { board, project: "deck" });
    const now = await look(board, id, { project: "deck" });
    expect([now.drawn, now.hash === last.hash, now.hash], path).toEqual([true, false, await truth(board, id, "0.5", "deck")]);
  }
  // A PDF of one project leaves all pictures.
  await put(board, "b.html", page("<h1>b</h1>"));
  await look(board, await idOf(board, "b.html"));
  for (let i = 0; i < 2; i++) {
    await call("export.pdf", {}, { board, project: "deck" });
    expect(await rows(board)).toHaveLength(2);
  }
});

it("a picture smaller than asked for says so from the store too, and a smaller card is drawn as asked", async () => {
  const board = await newBoard();
  await put(board, "tall.html", `<!doctype html><meta name="viewport" content="width=1600, height=1500"><h1>Tall</h1>`);
  const id = await idOf(board, "tall.html"), first = await look(board, id, { scale: "2" });
  expect(first).toMatchObject({ status: 200, drawn: true, headers: { "x-canvas-scale": "1.5", "cache-control": "private, no-cache" } });
  await evictDurableObject(stub(board));
  expect(await look(board, id, { scale: "2" })).toEqual({ ...first, drawn: false });
  expect(await look(board, id, { scale: "2", tag: first.headers.etag })).toMatchObject({ status: 304, drawn: false, headers: { "x-canvas-scale": "1.5" } });
  expect((await look(board, id, { scale: "1" })).headers["x-canvas-scale"]).toBeUndefined();
  await call("card.update", { id, viewport: [800, 600] }, { board });
  const small = await look(board, id, { scale: "2" });
  expect(small.headers["x-canvas-scale"]).toBeUndefined();
  expect(small.hash).toBe(await truth(board, id, "2"));
});

it("a failure is not kept, and a picture that cannot be saved is still answered", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {}), board = await newBoard();
  await put(board, "deep.html", page("<div>".repeat(3000) + "x"));
  await put(board, "a.html", page("<h1>Hello</h1>"));
  const deep = await idOf(board, "deep.html"), a = await idOf(board, "a.html");
  expect((await look(board, deep)).status).toBe(422);
  expect((await look(board, "no-such-card")).status).toBe(404);
  expect((await look(board, a, { scale: "0x2" })).status).toBe(400);
  expect(await rows(board)).toEqual([]);
  await inside(board, (o) => o.ctx.storage.sql.exec("CREATE TRIGGER full BEFORE INSERT ON pictures BEGIN SELECT RAISE(ABORT, 'full'); END"));
  for (let i = 0; i < 2; i++) expect(await look(board, a)).toMatchObject({ status: 200, drawn: true });
  expect(errors.mock.calls.filter(([line]) => line.includes("could not be saved"))).toHaveLength(2);
  expect(await rows(board)).toEqual([]);
  await inside(board, (o) => o.ctx.storage.sql.exec("DROP TRIGGER full"));
  await look(board, a);
  expect((await look(board, a)).drawn).toBe(false);
  vi.restoreAllMocks();
});

it("large pictures come whole from the store, those over the limit keep only their tag, and an edit while one is sent sends the new one", async () => {
  const board = await newBoard();
  await put(board, "n.png", png(1000, 700, null));
  for (const n of ["a", "b", "c"]) await put(board, `${n}.html`, page(`<img src=n.png><h1>${n}</h1>`));
  const ids = [await idOf(board, "a.html"), await idOf(board, "b.html"), await idOf(board, "c.html")] as const;
  const first = await look(board, ids[0], { scale: "1" });
  expect(first.size).toBeGreaterThan(2 * 1024 * 1024);
  expect(await look(board, ids[0], { scale: "1" })).toEqual({ ...first, drawn: false });
  await inside(board, (o) => (o.pictures.most = first.size * 2.5));
  for (const id of ids) await look(board, id, { scale: "1" });
  expect((await rows(board)).map((r) => [r.card, r.stored])).toEqual([[ids[0], 1], [ids[1], 1], [ids[2], 0]]);
  for (let round = 0; round < 3; round++) {
    const views = [];
    for (const id of ids) views.push(await look(board, id, { scale: "1" }));
    expect(views.map((v) => [v.status, v.drawn])).toEqual([[200, false], [200, false], [200, true]]);
    for (const [i, id] of ids.entries()) expect(await look(board, id, { scale: "1", tag: views[i]!.headers.etag })).toMatchObject({ status: 304, drawn: false });
  }
  // Room again: the next one that is drawn is kept, and an edit takes the one without bytes too.
  await put(board, "a.html", page("<img src=n.png><h1>A</h1>"));
  await look(board, ids[2], { scale: "1" });
  expect(await look(board, ids[2], { scale: "1" })).toMatchObject({ status: 200, drawn: false });
  expect((await look(board, ids[0], { scale: "1" })).hash).toBe(await truth(board, ids[0], "1"));
  expect((await rows(board)).find((r) => r.card === ids[0])!.stored).toBe(0);
  const tag = (await look(board, ids[0], { scale: "1" })).headers.etag;
  await put(board, "a.html", page("<img src=n.png><h1>a</h1>"));
  expect(await look(board, ids[0], { scale: "1", tag })).toMatchObject({ status: 200, drawn: true, hash: first.hash });
  expect(await orphans(board)).toBe(0);
  await inside(board, (o) => (o.pictures.most = 1e9));
  await look(board, ids[0], { scale: "1" });
  // The edit comes after the board has said where the picture is: who asked before it gets the one from before it, whole, and the next one the new.
  const { get } = env.PICTURES;
  let edited = false;
  vi.spyOn(Object.getPrototypeOf(env.PICTURES), "get").mockImplementation(async function (this: R2Bucket, ...args: any[]) {
    if (!edited) await put(board, "a.html", page("<h1>new</h1>"));
    edited = true;
    return get.apply(this, args as [string]);
  } as any);
  expect(await look(board, ids[0], { scale: "1" })).toMatchObject({ status: 200, hash: first.hash, drawn: false });
  expect(edited).toBe(true);
  const now = await look(board, ids[0], { scale: "1" });
  expect([now.status, now.hash]).toEqual([200, await truth(board, ids[0], "1")]);
  expect(now.hash).not.toBe(first.hash);
});

it("a visitor gets the same saved picture without the wasm, and none of a card that is gone", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  const id = await idOf(board, "a.html"), { url } = await call("share.create", {}, { board }), secret = url.split("/s/")[1] as string;
  const owner = await look(board, id);
  await evictDurableObject(stub(board));
  const theirs = await look(board, id, { secret });
  expect([theirs.status, theirs.hash, theirs.drawn, await inside(board, (o) => o.engine)]).toEqual([200, owner.hash, false, null]);
  expect(Object.keys(theirs.headers).sort()).toEqual(["cache-control", "content-type", "etag", "x-content-type-options"]);
  expect((await look(board, id, { secret, tag: owner.headers.etag })).status).toBe(304);
  expect((await look(board, id, { secret, scale: "0.7" })).status).toBe(400);
  await put(board, "a.html", page("<h1>New</h1>"));
  const next = await look(board, id, { secret, tag: owner.headers.etag });
  expect([next.status, next.hash]).toEqual([200, await truth(board, id)]);
  await call("card.delete", { id }, { board });
  expect((await look(board, id, { secret, tag: next.headers.etag })).status).toBe(404);
});

it("a board from before has none, gets the tables, and an older version of the Worker in between leaves nothing outdated", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  const id = await idOf(board, "a.html");
  await inside(board, ({ ctx: { storage } }) => {
    for (const { type, name } of storage.sql.exec("SELECT type, name FROM sqlite_master WHERE name GLOB 'picture*' AND type = 'trigger' OR name GLOB 'image_*' OR name IN ('pictures', 'unwanted', 'looks', 'unsettled', 'objects', 'uncopied', 'unwanted_files') ORDER BY type = 'table'").toArray()) storage.sql.exec(`DROP ${type} IF EXISTS "${name}"`);
    storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE id >= 2");
  });
  await evictDurableObject(stub(board));
  const first = await look(board, id);
  expect([first.status, first.drawn, (await look(board, id)).drawn]).toEqual([200, true, false]);
  // The older code knows of no pictures: it writes files and cards, and that is all.
  const cards = `/boards/${board}/.canvas-data/projects/default/board.json`;
  await inside(board, (o) => { const { entry } = o.files.find(cards); o.files.write(cards, new TextEncoder().encode(new TextDecoder().decode(o.files.read(entry)).replace("1080", "500")), Date.now()); });
  await evictDurableObject(stub(board));
  const cut = await look(board, id);
  expect([cut.drawn, cut.hash]).toEqual([true, await truth(board, id)]);
  // Another build draws anew. When its picture is the same nothing changes for the pages; when not, they are to ask again.
  const count = (await looksOf(board))[id]!;
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older'"));
  expect([(await look(board, id)).drawn, (await look(board, id)).drawn, (await looksOf(board))[id]]).toEqual([true, false, count]);
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older', headers = '{}'"));
  expect([(await look(board, id)).drawn, (await look(board, id)).drawn, (await looksOf(board))[id]! > count]).toEqual([true, false, true]);
  await call("boards.delete", { board });
  expect(await inside(board, (o) => o.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB 'picture*'").toArray())).toEqual([]);
});

it("a page that missed the events learns from the board which pictures to ask for again, owner and visitor", async () => {
  const board = await newBoard(), as = { board };
  await put(board, "look.css", "h1{color:red}");
  await put(board, "a.html", page("<h1>a</h1>", "<link rel=stylesheet href=look.css>"));
  await put(board, "b.html", page("<h1>b</h1>"));
  const a = await idOf(board, "a.html"), b = await idOf(board, "b.html"), { url } = await call("share.create", {}, as), secret = url.split("/s/")[1] as string;
  const first = async (who: string) => {
    const stream = await Page.open(who), { type, data } = (await stream.next())!;
    await stream.close();
    expect(type).toBe("board");
    return data as any;
  };
  const theirs = async () => Object.fromEntries((await first(secret)).board.cards.map((c: any) => [c.id, c.revision])) as Record<string, string>;
  await look(board, a);
  await look(board, b);
  const before = await theirs(), mine = await looksOf(board);
  await put(board, "look.css", "h1{color:blue}");
  const after = await theirs(), now = await looksOf(board);
  expect([after[a] === before[a], after[b] === before[b]]).toEqual([false, true]);
  expect([now[a]! > (mine[a] ?? 0), now[b]]).toEqual([true, mine[b]]);
  expect((await first(board)).looks).toEqual(now);
  // What the visitor's page loads first says the same as its stream, and nothing but the allowed fields.
  const got = await (await send(`/api/board.get?board=${secret}`, { method: "POST", body: "{}" }, null)).json<any>();
  expect(Object.fromEntries(got.cards.map((c: any) => [c.id, c.revision]))).toEqual(after);
  expect(Object.keys(got).sort()).toEqual(["areas", "cards", "edges", "project", "ready"]);
  // An agent gets Napkin's own answer.
  expect((await call("board.get", {}, { board, agent: "ada" })).looks).toBeUndefined();
  // The size of the card.
  await look(board, a);
  await call("card.update", { id: a, viewport: [900, 600] }, as);
  expect((await theirs())[a]).not.toBe(after[a]);
});

it("an open page is told when a picture takes the place of what another build drew", async () => {
  const { board, id } = await onePage();
  await look(board, id);
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older', headers = json_set(headers, '$.headers.etag', '\"other\"')"));
  const stream = await Page.open(board);
  expect(((await stream.take(3))[0]!.data as any).looks).toBeUndefined();
  expect((await look(board, id)).drawn).toBe(true);
  const { type, data } = (await stream.next())!;
  expect([type, (data as any).looks]).toEqual(["board", await looksOf(board)]);
  expect((data as any).looks[id]).toBeGreaterThan(0);
  // One alone leaves no timer, which would keep the object awake.
  expect(await inside(board, (o) => o.telling)).toBeUndefined();
  await stream.close();
});

it("many such pictures are told about once a second, the last one too, and that writes no row", async () => {
  const board = await newBoard(), many = 25;
  for (let i = 0; i < many; i++) await put(board, `s${i}.html`, page(`<h1>${i}</h1>`));
  const ids = (await cardsOf(board)).map((c) => c.id);
  for (const id of ids) await look(board, id);
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older', headers = json_set(headers, '$.headers.etag', '\"other\"')"));
  const stream = await Page.open(board);
  await stream.take(3);
  const from = Date.now();
  for (const id of ids) expect((await look(board, id)).drawn).toBe(true);
  // Nobody asks the board for anything from here on.
  const rows = await countRows(board), looks = await inside(board, (o) => o.pictures.looks("default"));
  expect(Object.keys(looks).length).toBe(many);
  let boards = 0, last: any;
  do {
    last = (await stream.next())!;
    if (last.type === "board") boards++;
  } while (Object.keys(last.data.looks ?? {}).length < many);
  expect(last.data.looks).toEqual(looks);
  expect(boards).toBeLessThanOrEqual(2 + (Date.now() - from) / 1000);
  expect((await rows.take()).written).toBe(0);
  rows.stop();
  expect(await inside(board, (o) => [o.telling, o.pictures.outdated - o.toldOutdated])).toEqual([undefined, 0]);
  // An edit is told at once, also right after.
  await inside(board, (o) => { o.tellAfter = Date.now() + 1e9; });
  await put(board, "s0.html", page("<h1>edited</h1>"));
  for (let e; (e = (await stream.next())!); ) if (e.type === "board" && (e.data as any).looks[ids[0]!] !== looks[ids[0]!]) break;
  await stream.close();
});

it("a board without pages and images does not read its cards again for each move of a cursor, and knows its first page", async () => {
  const board = await newBoard(), as = { board, agent: "ada" };
  await call("card.add", { kind: "note", text: "a note", x: 10, y: 10 }, as);
  const stream = await Page.open(board);
  await stream.take(3);
  await call("agent.cursor", { x: 0, y: 0 }, as);
  await inside(board, (o) => {
    const { pictures } = o, { readCards } = pictures;
    o.cardsRead = 0;
    pictures.readCards = function (this: any, ...args: unknown[]) { o.cardsRead++; return readCards.apply(this, args); };
  });
  for (let i = 1; i <= 5; i++) await call("agent.cursor", { x: i, y: i }, as);
  expect(await inside(board, (o) => o.cardsRead)).toBe(0);
  await put(board, "a.html", page("<h1>a</h1>"));
  const id = await idOf(board, "a.html");
  expect([(await look(board, id)).drawn, (await look(board, id)).drawn]).toEqual([true, false]);
  await stream.close();
});

it("the numbers of cards that are gone go to no page, and a card that comes back has another one than before", async () => {
  const board = await newBoard(), as = { board };
  for (const name of ["a", "b"]) await put(board, `${name}.html`, page(`<h1>${name}</h1>`));
  const a = await idOf(board, "a.html"), b = await idOf(board, "b.html"), { cards, edges } = await call("board.get", {}, as);
  for (const name of ["a", "b"]) {
    await look(board, name === "a" ? a : b);
    await put(board, `${name}.html`, page(`<h1>${name} again</h1>`));
  }
  const before = await looksOf(board), stream = await Page.open(board);
  await stream.take(3);
  expect(Object.keys(before).sort()).toEqual([a, b].sort());
  await call("card.delete", { id: a }, as);
  expect(await looksOf(board)).toEqual({ [b]: before[b] });
  for (let e; (e = (await stream.next())!); ) if (e.type === "board") { expect((e.data as any).looks).toEqual({ [b]: before[b] }); break; }
  await stream.close();
  await call("board.restore", { cards, edges, replace: true }, as);
  const after = await looksOf(board);
  expect([after[a]! > 0, after[a] !== before[a], after[b]]).toEqual([true, true, before[b]]);
});

it("an open page is told of a file that Napkin's own list of a page's files leaves out, and of the same page in another folder", async () => {
  const board = await newBoard(), as = { board };
  const svg = (c: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${c}"/></svg>`;
  await put(board, "x.svg", svg("red"));
  await put(board, "a.html", page(`<div style="height:99px;background:image-set('x.svg' 1x)"></div>`));
  for (const [folder, colour] of [["one", "red"], ["two", "blue"]]) {
    await put(board, `${folder}/look.css`, `h1{color:${colour}}`);
    await put(board, `${folder}/same.html`, page("<h1>same</h1>", "<link rel=stylesheet href=look.css>"));
  }
  const a = await idOf(board, "a.html"), one = await idOf(board, "one/same.html"), { url } = await call("share.create", {}, as), secret = url.split("/s/")[1] as string;
  const was = await look(board, a), other = await look(board, one);
  const owner = await Page.open(board), guest = await Page.open(secret);
  const until = async (stream: Page, fine: (data: any) => boolean) => { for (;;) { const e = (await stream.next())!; if (e.type === "board" && fine(e.data)) return e.data as any; } };
  const revision = (data: any, id: string) => data.board.cards.find((c: any) => c.id === id).revision;
  const seen = await until(guest, () => true);
  await put(board, "x.svg", svg("blue"));
  await until(owner, (d) => d.looks?.[a] > 0);
  // Napkin has no event for it, so an owner's page that comes back later gets the board as well.
  const { seq } = await inside(board, (o) => JSON.parse(new TextDecoder().decode(o.attempt("events", (e: any) => e.events("default", -1)).reply.body)));
  const late = await Page.open(board, seq);
  await until(late, (d) => d.looks?.[a] > 0);
  await late.close();
  const then = await until(guest, (d) => revision(d, a) !== revision(seen, a));
  expect((await look(board, a)).hash).not.toBe(was.hash);
  const { cards, edges } = await call("board.get", {}, as), two = cards.find((c: any) => c.htmlPath?.endsWith("two/same.html")).htmlPath;
  await call("board.restore", { cards: cards.map((c: any) => (c.id === one ? { ...c, htmlPath: two } : c)), edges, replace: true }, as);
  await until(owner, (d) => d.looks?.[one] > 0);
  await until(guest, (d) => revision(d, one) !== revision(then, one));
  expect((await look(board, one)).hash).not.toBe(other.hash);
  await owner.close();
  await guest.close();
});

it("a change of the cards costs a few rows, however many pictures there are, and one scale is kept once", async () => {
  const board = await newBoard(), as = { board };
  for (let i = 0; i < 12; i++) await put(board, `${i}.html`, page(`<h1>${i}</h1>`));
  const ids = (await cardsOf(board)).map((c) => c.id);
  const move = () => inside(board, async (o) => {
    const { sql } = o.ctx.storage, { exec } = sql, all: any[] = [];
    sql.exec = (...a: unknown[]) => { const c = exec.apply(sql, a); all.push(c); return c; };
    try {
      await o.run({ op: "card.update", project: null, agent: null }, new TextEncoder().encode(JSON.stringify({ id: ids[0], x: Math.random() * 999 })));
    } finally {
      delete sql.exec;
    }
    return all.reduce((n, c) => n + c.rowsWritten, 0) as number;
  });
  await move();
  const without = await move();
  for (const id of ids) for (const scale of ["0.5", "1"]) await look(board, id, { scale });
  expect(await rows(board)).toHaveLength(24);
  await move();
  expect(await move()).toBeLessThanOrEqual(without + 2);
  expect(await rows(board)).toHaveLength(24);
  for (const scale of ["1.0", "1.00", "01"]) expect(await look(board, ids[0]!, { scale })).toMatchObject({ status: 200, drawn: false });
  for (const scale of ["%201", "1e0"]) expect(await look(board, ids[0]!, { scale })).toMatchObject({ status: 200, drawn: true });
  expect((await look(board, ids[0]!, { scale: "0x1" })).status).toBe(400);
  await look(board, ids[0]!, { scale: "2" });
  expect(await look(board, ids[0]!, { scale: "9" })).toMatchObject({ status: 200, drawn: false });
  expect(await rows(board)).toHaveLength(25);
});

it("an existing board opens without writing anything, as a full database could not take it", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  const id = await idOf(board, "a.html");
  await look(board, id);
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older'"));
  const written = await inside(board, (o) => {
    const { sql } = o.ctx.storage, { exec } = sql, all: any[] = [];
    sql.exec = (...a: unknown[]) => { const c = exec.apply(sql, a); all.push(c); return c; };
    try {
      o.migrate();
    } finally {
      delete sql.exec;
    }
    return all.reduce((n, c) => n + c.rowsWritten, 0) as number;
  });
  expect(written).toBe(0);
});

it("edits in the middle of many views leave no outdated picture behind", async () => {
  const board = await newBoard(), as = { board };
  await put(board, "look.css", "h1{color:red}");
  // The last is too large for scale 2, so others get their turn while its scale is looked for.
  const heads = ["", "", "", "<meta name=viewport content='width=1600, height=1500'>"].map((h) => `${h}<link rel=stylesheet href=look.css>`);
  for (const [i, head] of heads.entries()) await put(board, `${i}.html`, page(`<h1>${i}</h1>`, head));
  const ids = (await cardsOf(board)).map((c) => c.id);
  for (let round = 0; round < 8; round++) {
    const views = () => ids.flatMap((id) => ["0.5", "2"].map(async (scale) => { const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`); await r.arrayBuffer(); expect(r.status).toBe(200); }));
    await Promise.all([...views(), put(board, "look.css", `h1{color:rgb(${round},0,99)}`), ...views(), call("card.update", { id: ids[round % 4], viewport: [1600, 1300 + round * 100] }, as), ...views(),
      put(board, `${round % 4}.html`, page(`<h1>round ${round}</h1>`, heads[round % 4])), ...views()]);
    // One that found no room beside those on their way to a slow bucket is drawn, and written then.
    await written(board);
    for (const { card, scale, stored } of await rows(board)) {
      const r = await look(board, card, { scale }), at = r.headers["x-canvas-scale"] ?? scale;
      expect([r.drawn, r.hash], `round ${round}`).toEqual([!stored, await truth(board, card, at)]);
      expect((await look(board, card, { scale })).drawn, `round ${round}`).toBe(false);
    }
  }
});

// ----- the bucket -----------------------------------------------------------------------

const bucket = Object.getPrototypeOf(env.PICTURES) as R2Bucket;
const through = throughOf.bind(null, "PICTURES");
/** The bucket takes nothing until `open`. Each object looks for itself, as it cannot wait for a promise of another. */
function slowPut() {
  const gate = { open: false, asked: 0 };
  const puts = through("put", async (real) => { gate.asked++; while (!gate.open) await sleep(5); return real(); });
  return { gate, puts };
}
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
async function onePage() {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  return { board, id: await idOf(board, "a.html"), edit: (text: string) => put(board, "a.html", page(`<h1>${text}</h1>`)) };
}
/** As if the pause after a failed write was over. */
const writeAgain = (board: string) => inside(board, (o) => void (o.pictures.writeAfter = 0));
const draw = (board: string, id: string) => send(`/render/default/${id}?scale=0.5&board=${board}`);

it("two viewers at once get one drawing and one write, and an edit while the bytes are written leaves no object behind", async () => {
  const { board, id, edit } = await onePage(), { gate, puts } = slowPut();
  await inside(board, (o) => { const { attempt } = o; o.n = 0; o.attempt = function (...args: any[]) { if (args[0] === "render") o.n++; return attempt.apply(o, args); }; });
  // Nobody waits for the bucket, which has not answered yet.
  const both = await Promise.all([draw(board, id), draw(board, id)].map(async (r) => sha(await (await r).arrayBuffer())));
  expect([both[0] === both[1], both[0], await inside(board, (o) => o.n), puts.mock.calls.length]).toEqual([true, await truth(board, id), 1, 1]);
  // The row has its key already, which no page is told before the object is there.
  expect([(await rows(board)).map((r) => r.stored), (await inside(board, (o) => o.pictures.ready("default", true) as Ready)).objects]).toEqual([[1], {}]);
  await edit("New");
  gate.open = true;
  await written(board);
  expect([await rows(board), (await objects(board)).length, await orphans(board)]).toEqual([[], 1, 0]);
  puts.mockRestore();
  const next = await look(board, id);
  expect([next.drawn, next.hash]).toEqual([true, await truth(board, id)]);
  // Not at once, as somebody may be on the way to it, but the board wakes up for it by itself.
  await runDurableObjectAlarm(stub(board));
  expect(await objects(board)).toHaveLength(2);
  expect(await inside(board, (o) => o.ctx.storage.getAlarm())).toBeGreaterThan(Date.now());
  await later(board, 10);
  await runDurableObjectAlarm(stub(board));
  expect(await objects(board)).toEqual(await named(board, "pictures"));
  expect(await named(board, "unwanted")).toEqual([]);
});

it("a bucket that fails or is slow costs the viewer a drawing, and a lost object is written again", async () => {
  const errors = quiet(), { board, id } = await onePage(), real = await truth(board, id), fine = { status: 200, hash: real };
  const failing = through("put", async () => { throw new Error("no bucket"); });
  for (let i = 0; i < 2; i++) expect(await look(board, id)).toMatchObject({ ...fine, drawn: true });
  failing.mockRestore();
  await writeAgain(board);
  expect(await look(board, id)).toMatchObject({ ...fine, drawn: true });
  const first = await look(board, id), puts = vi.spyOn(bucket, "put");
  expect(first).toMatchObject({ ...fine, drawn: false });
  // The last two have the object, but its bytes break off or stop.
  const partly = (end: (out: ReadableStreamDefaultController) => void) => async () => new Response(new ReadableStream({ start(out) { out.enqueue(new Uint8Array(10)); end(out); } }));
  for (const work of [async () => { throw new Error("no bucket"); }, () => sleep(5000), partly((out) => out.error(new Error("broken"))), partly(() => {})]) {
    const gets = through("get", work as any);
    TOO_SLOW.ms = 1000;
    expect(await look(board, id)).toEqual({ ...first, drawn: true });
    TOO_SLOW.ms = ms;
    expect((await look(board, id, { tag: first.headers.etag })).status).toBe(304); // needs no bucket
    gets.mockRestore();
  }
  expect(puts).not.toHaveBeenCalled(); // it is still there
  expect((await look(board, id)).drawn).toBe(false);
  // As a lifecycle rule may do it.
  await env.PICTURES.delete(await objects(board));
  expect(await look(board, id)).toEqual({ ...first, drawn: true });
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  expect([puts.mock.calls.length, await orphans(board)]).toEqual([1, 0]);
  expect(errors.mock.calls.length).toBe(5); // one for the writes, as the second was not tried
});

it("after a crash between the object and the row it is drawn again, and the object goes", async () => {
  const { board, id } = await onePage(), first = await look(board, id), [lost] = await objects(board);
  // What the board has then: the row without a key, and the key where it was put before the write.
  await inside(board, (o) => o.ctx.storage.sql.exec("INSERT INTO unwanted SELECT object, unixepoch() FROM pictures; UPDATE pictures SET object = NULL"));
  await evictDurableObject(stub(board));
  expect(await look(board, id)).toEqual({ ...first, drawn: true });
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  await later(board, 10);
  await runDurableObjectAlarm(stub(board));
  const left = await objects(board);
  expect([left.length, left.includes(lost!), await orphans(board)]).toEqual([1, false, 0]);
});

it("the picture of a page that is being worked on waits in memory, and is written once the page rests", async () => {
  Pictures.restMs = 60_000;
  const { board, id, edit } = await onePage(), puts = vi.spyOn(bucket, "put"), show = async () => { const r = await draw(board, id); return sha(await r.arrayBuffer()); };
  const rested = () => inside(board, (o) => { for (const { go } of o.pictures.writing.values()) go(); });
  // One change now and then is written at once.
  await show();
  await edit("one");
  await show();
  await written(board);
  expect(puts).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 5; i++) {
    await edit(`busy ${i}`);
    const first = await show(), renders = vi.spyOn(await inside(board, (o) => o), "attempt" as never);
    expect([await show(), renders.mock.calls.filter(([what]) => what === "render").length]).toEqual([first, 0]); // from memory
    renders.mockRestore();
  }
  expect([puts.mock.calls.length, (await inside(board, (o) => o.pictures.writing.size))]).toEqual([2, 1]); // outdated ones take no room
  await rested();
  await written(board);
  expect([puts.mock.calls.length, await orphans(board), (await look(board, id)).hash]).toEqual([3, 0, await truth(board, id)]);
  // The object stops while one waits: the row names what never came, and the next viewer has it drawn again.
  await edit("last");
  const last = await show();
  quiet();
  await abortAllDurableObjects();
  // A visitor is not sent to it.
  const names = async () => ((await inside(board, (o) => o.pictures.ready("default", true))) as Ready).objects;
  expect(await names()).toEqual({});
  expect(await look(board, id)).toMatchObject({ status: 200, drawn: true, hash: last });
  expect(Object.keys((await names())[id]!)).toEqual(["0.5"]);
  expect(await look(board, id)).toMatchObject({ status: 200, drawn: false, hash: last });
  expect(await orphans(board)).toBe(0);
  // A board that is deleted does not wait for them.
  await edit("again");
  await show();
  await edit("and again");
  await show();
  expect(await inside(board, (o) => [...o.pictures.writing.values()].filter(({ started }: any) => !started).length)).toBeGreaterThan(0);
  const from = Date.now(), before = puts.mock.calls.length;
  await call("boards.delete", { board });
  expect([Date.now() - from < 30_000, await objects(board), puts.mock.calls.length]).toEqual([true, [], before]);
});

it("no object is left when a card or a board goes, also with thousands of them and a bucket that fails first", async () => {
  const errors = quiet(), { board, id } = await onePage();
  await look(board, id);
  await call("card.delete", { id }, { board });
  expect([await named(board, "pictures"), (await named(board, "unwanted")).length]).toEqual([[], 1]);
  const deletes = through("delete", async () => { throw new Error("no bucket"); });
  await later(board, 10);
  await runDurableObjectAlarm(stub(board));
  // The next try is not at once.
  expect(await inside(board, (o) => o.ctx.storage.getAlarm())).toBeGreaterThan(Date.now() + 9 * 60_000);
  expect(await objects(board)).toHaveLength(1);
  deletes.mockRestore();
  const many = await inside(board, async (o) => {
    const keys = Array.from({ length: 2300 }, (_, i) => `${o.ctx.id}/p/${i}`);
    for (let i = 0; i < keys.length; i += 100) await Promise.all(keys.slice(i, i + 100).map((key) => env.PICTURES.put(key, "x")));
    o.ctx.storage.transactionSync(() => keys.forEach((key, i) => o.ctx.storage.sql.exec("INSERT INTO pictures (project, card, scale, shows, reads, build, headers, size, object) VALUES ('p', ?, 1, '', '', '', '{}', 1, ?)", `c${i}`, key)));
    return keys.length;
  });
  expect(await objects(board)).toHaveLength(many + 1);
  let n = 0;
  const calls = through("delete", async (real) => { if (n++ === 1) throw new Error("no bucket"); return real(); });
  await call("boards.delete", { board });
  expect(await objects(board)).not.toEqual([]);
  const index = env.INDEX.getByName("index");
  await runDurableObjectAlarm(index);
  expect([await objects(board), calls.mock.calls.length]).toEqual([[], 4]);
  expect(await inside(board, (o) => o.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('files', 'pictures', 'unwanted')").toArray())).toEqual([]);
  // Said again, as after a restart of the index in between.
  await stub(board).destroy();
  expect(errors).toHaveBeenCalled();
});

it("a picture that waits for the bucket when the board is deleted goes too", async () => {
  const { board, id } = await onePage(), { gate, puts } = slowPut();
  await (await draw(board, id)).arrayBuffer();
  const gone = call("boards.delete", { board });
  await sleep(50);
  gate.open = true;
  await gone;
  expect(puts).toHaveBeenCalledTimes(1);
  expect(await objects(board)).toEqual([]);
});

it("a bucket that never answers holds up no delete, neither of its own board nor of another", async () => {
  quiet();
  const index = env.INDEX.getByName("index"), took = async (work: Promise<unknown>) => { const from = Date.now(); await work; return Date.now() - from; };
  // Writes: what arrives after the board has gone is deleted then.
  const one = await onePage(), { gate, puts } = slowPut();
  Pictures.limitMs = 500;
  await (await draw(one.board, one.id)).arrayBuffer();
  expect(await took(call("boards.delete", { board: one.board }))).toBeLessThan(10_000);
  expect(await objects(one.board)).toEqual([]);
  gate.open = true;
  await expect.poll(async () => [puts.mock.settledResults.length, (await objects(one.board)).length]).toEqual([1, 0]);
  await sleep(100);
  expect(await objects(one.board)).toEqual([]);
  puts.mockRestore();
  // Deletes: only those of the first board hang.
  Pictures.limitMs = limitMs;
  const two = await onePage(), three = await onePage();
  await look(two.board, two.id);
  await look(three.board, three.id);
  const own = `${stub(two.board).id}/`, deletes = through("delete", (real, keys: string[]) => (keys[0]!.startsWith(own) ? new Promise(() => {}) : real()));
  Pictures.limitMs = 500;
  expect(await took(call("boards.delete", { board: two.board }))).toBeLessThan(10_000);
  Pictures.limitMs = 15_000;
  const again = runDurableObjectAlarm(index);
  await sleep(100);
  expect(await took(call("boards.delete", { board: three.board }))).toBeLessThan(10_000);
  expect([(await objects(two.board)).length, await objects(three.board)]).toEqual([1, []]);
  await again;
  deletes.mockRestore();
  await runDurableObjectAlarm(index);
  expect(await objects(two.board)).toEqual([]);
});

it("a board whose pictures could not be deleted stays deleted when its object restarts", async () => {
  quiet();
  const { board, id } = await onePage();
  await look(board, id);
  const deletes = through("delete", async () => { throw new Error("no bucket"); });
  await call("boards.delete", { board });
  await evictDurableObject(stub(board));
  // Who was on the way here: the index sends nobody any more.
  const status = async (r: Response) => { await r.text(); return r.status; }; // an object is not evicted while an answer is unread
  const get = async () => status((await stub(board).run({ op: "board.get", project: null, agent: null, id: null }, new Uint8Array(0))).response);
  expect([await get(), await status(await stub(board).upload("default", "late.html", new Uint8Array([60]))), await status((await stub(board).draw("render", "default", id, {})) as Response)]).toEqual([410, 410, 410]);
  deletes.mockRestore();
  await runDurableObjectAlarm(env.INDEX.getByName("index"));
  expect([await objects(board), await get()]).toEqual([[], 410]);
  await evictDurableObject(stub(board));
  expect(await get()).toBe(410);
});

it("while the bucket takes no writes it is asked once a minute, and the board does not wake up for it", async () => {
  quiet();
  Pictures.limitMs = 200;
  const { board, id } = await onePage(), never = through("put", () => new Promise(() => {}));
  for (let i = 0; i < 10; i++) expect(await look(board, id)).toMatchObject({ status: 200, drawn: true });
  expect([never.mock.calls.length, (await named(board, "unwanted")).length]).toEqual([1, 1]);
  await writeAgain(board);
  await look(board, id);
  expect([never.mock.calls.length, (await named(board, "unwanted")).length]).toEqual([2, 2]);
  Pictures.limitMs = limitMs; // deletes work, and may take their time
  await later(board, 10);
  const sweeps = await inside(board, (o) => vi.spyOn(o.pictures, "sweep"));
  await runDurableObjectAlarm(stub(board));
  await sleep(3000);
  expect([sweeps.mock.calls.length, await named(board, "unwanted")]).toEqual([1, []]);
});

it("an agent at work, with two people looking on, has each picture drawn and written once, and none when nobody looks", async () => {
  const { board, id, edit } = await onePage(), puts = vi.spyOn(bucket, "put");
  for (let i = 0; i < 5; i++) await edit(`alone ${i}`);
  expect(puts).toHaveBeenCalledTimes(0);
  let drawn = 0;
  for (let i = 0; i < 10; i++) {
    await edit(`seen ${i}`);
    for (let viewer = 0; viewer < 2; viewer++) drawn += Number((await look(board, id)).drawn);
  }
  expect([drawn, puts.mock.calls.length]).toEqual([10, 10]);
  await later(board, 10);
  await runDurableObjectAlarm(stub(board));
  expect(await objects(board)).toHaveLength(1);
});

it("the bucket is asked only for who may see the picture", async () => {
  const { board, id } = await onePage(), { share, url } = await call("share.create", {}, { board }), secret = url.split("/s/")[1] as string;
  await look(board, id);
  const gets = vi.spyOn(bucket, "get");
  expect(await look(board, id, { secret })).toMatchObject({ status: 200, drawn: false });
  expect(gets).toHaveBeenCalledTimes(1);
  expect((await send(`/render/default/${id}?scale=0.5&board=${board}`, {}, null)).status).toBe(401);
  expect((await look(board, id, { secret, project: "other" })).status).toBe(403);
  await call("share.withdraw", { id: share.id }, { board });
  expect((await look(board, id, { secret })).status).toBe(404);
  expect(gets).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(Object.fromEntries((await send(`/render/default/${id}?scale=0.5&board=${board}`)).headers))).not.toContain((await objects(board))[0]!.split("/")[1]);
});

it("no more waits in memory for a slow bucket than fits beside the engine", async () => {
  const board = await newBoard();
  await put(board, "n.png", png(1000, 700, null));
  for (let i = 0; i < 6; i++) await put(board, `${i}.html`, page(`<img src=n.png><h1>${i}</h1>`));
  const { gate } = slowPut(), ids = (await cardsOf(board)).map((c) => c.id);
  for (const id of ids) expect((await (await send(`/render/default/${id}?scale=1&board=${board}`)).arrayBuffer()).byteLength).toBeGreaterThan(2e6);
  const held = await inside(board, (o) => [...o.pictures.writing.values()].reduce((n: number, w: any) => n + w.body.length, 0) as number);
  expect([held > 4e6, held <= 8 * 1024 * 1024, gate.asked < 6]).toEqual([true, true, true]);
  gate.open = true;
  await written(board);
  for (let round = 0; round < 2; round++) for (const id of ids) await look(board, id, { scale: "1" });
  expect((await rows(board)).every((r) => r.stored)).toBe(true);
  expect(await orphans(board)).toBe(0);
});

// Another seed, or more steps, for a longer look.
const SEED = 1, STEPS = 250;
/** The pictures and previews that `board.get` names are those of the pages as they are now. */
async function sayTruth(board: string, about: string) {
  await written(board);
  const { cards, ready } = await readyOf(board), ids = new Set(cards.map((c) => c.id));
  for (const [id, objects] of Object.entries(ready.objects)) for (const [scale, object] of Object.entries(objects)) {
    expect(ids.has(id), about).toBe(true);
    expect(await sha(await (await env.PICTURES.get(`${stub(board).id}/default/${object}`))!.arrayBuffer()), `${about}, scale ${scale}`).toBe(await truth(board, id, scale));
  }
  // Which scale a preview was made of is not said, so it is one of these.
  for (const [id, preview] of Object.entries(ready.previews)) expect(await previewsNow(board, id), about).toContain(preview);
}
/** As a visitor gets it. The owner's page is told no names, as `/picture` is not for it: each would be a 404 first. */
const readyOf = async (board: string) => {
  const { cards, ready } = (await (await send(`/api/board.get?ready=1&board=${board}`, { method: "POST", body: "{}" })).json()) as { cards: { id: string }[]; ready: Ready };
  const all = await inside(board, (o) => o.pictures.ready("default", true) as Ready);
  expect(ready).toEqual({ previews: all.previews, objects: {} });
  return { cards, ready: all };
};
const previewsNow = (board: string, id: string) => inside(board, (o) => {
  const { hub } = o, out: string[] = [], undo = new Error("undo");
  try {
    o.ctx.storage.transactionSync(() => {
      const engine = o.open();
      engine.begin(Date.now());
      for (const scale of ["0.25", "0.5", "1"]) {
        const { status, body } = engine.get("render", "default", id, { scale });
        if (status === 200) out.push(Buffer.from(previewOf(cut(o, "default", id, scale, body)) ?? []).toString("base64"));
      }
      throw undo;
    });
  } catch (e) {
    if (e !== undo) throw e;
  }
  o.hub = hub;
  return out;
});

/** With the owner's token: a link of the board. */
async function link(board: string) {
  const { share, url } = await call("share.create", {}, { board });
  return { id: share.id as string, secret: url.split("/s/")[1] as string };
}
const visit = (path: string, init: RequestInit = {}) => send(path, init, null);

it("the page gets a tiny preview of each design with the board, never of one that has changed since", async () => {
  const board = await newBoard(), { secret } = await link(board);
  await put(board, "look.css", "body{background:red}");
  await put(board, "a.html", page("<h1>A</h1>", "<link rel=stylesheet href=look.css>"));
  await put(board, "b.html", page("<h1>B</h1>"));
  const [a, b] = [await idOf(board, "a.html"), await idOf(board, "b.html")];
  expect((await readyOf(board)).ready).toEqual({ previews: {}, objects: {} });
  await look(board, a, { scale: "0.5" });
  await look(board, b, { scale: "0.25" });
  const { ready } = await readyOf(board);
  expect(Object.keys(ready.previews).sort()).toEqual([a, b].sort());
  const png = Buffer.from(ready.previews[a]!, "base64");
  expect([png.subarray(1, 4).toString(), png.readUInt32BE(16), png.length < 700]).toEqual(["PNG", 32, true]);
  // The palette begins with the commonest colour.
  expect([...png.subarray(png.indexOf("PLTE") + 4, png.indexOf("PLTE") + 7)]).toEqual([255, 0, 0]);
  await sayTruth(board, "drawn");
  // Visitors get the same, agents and those who do not ask get none.
  const theirs = await (await visit(`/api/board.get?board=${secret}`, { method: "POST" })).json() as { ready: Ready };
  expect(theirs.ready).toEqual(ready);
  expect(await call("board.get", {}, { board })).not.toHaveProperty("ready");
  // Another place on the board changes nothing. A stylesheet does, in the same moment.
  await call("card.update", { id: a, x: 900, title: "elsewhere" }, { board });
  expect((await readyOf(board)).ready).toEqual(ready);
  await put(board, "look.css", "body{background:blue}");
  const after = (await readyOf(board)).ready;
  expect([after.previews[a], after.objects[a], after.previews[b]]).toEqual([undefined, undefined, ready.previews[b]]);
  await look(board, a, { scale: "2" });
  const again = Buffer.from((await readyOf(board)).ready.previews[a] ?? "", "base64");
  if (again.length > 0) expect([...again.subarray(again.indexOf("PLTE") + 4, again.indexOf("PLTE") + 7)]).toEqual([0, 0, 255]);
  await look(board, a, { scale: "0.25" });
  await sayTruth(board, "drawn anew");
  expect(Object.keys((await readyOf(board)).ready.previews)).toHaveLength(2);
  // After a new build the old preview does until the page is drawn, but its pictures are not named.
  await inside(board, (o) => o.ctx.storage.sql.exec("UPDATE pictures SET build = 'older'"));
  const old = (await readyOf(board)).ready;
  expect([Object.keys(old.previews).length, old.objects]).toEqual([2, {}]);
});

it("a visitor's stored picture does not wake the board, and is only that link's", async () => {
  const board = await newBoard(), other = await newBoard(), mine = await link(board), theirs = await link(other);
  await put(board, "a.html", page("<h1>A</h1>"));
  const a = await idOf(board, "a.html"), drawn = await look(board, a, { scale: "0.25" });
  const object = (await readyOf(board)).ready.objects[a]!["0.25"]!, at = (secret: string, name = object) => visit(`/picture/${name}?board=${secret}`);
  await evictDurableObject(stub(board));
  const got = await at(mine.secret);
  expect([got.status, await sha(await got.arrayBuffer())]).toEqual([200, drawn.hash]);
  expect(Object.fromEntries(got.headers)).toMatchObject({ "content-type": "image/png", "cache-control": "public, max-age=604800, immutable", "cloudflare-cdn-cache-control": "public, max-age=3600, must-revalidate", "cache-tag": `link-${mine.id}`, "x-content-type-options": "nosniff" });
  expect(JSON.stringify([...got.headers])).not.toContain(board);
  // Whatever else is asked for is refused, and may not be kept.
  for (const [secret, name] of [[theirs.secret, object], ["a".repeat(64), object], [mine.secret, crypto.randomUUID()], [mine.secret, "..%2Fx"], [mine.secret, `${object}/x`], [mine.secret, object.toUpperCase()]] as const) {
    const no = await at(secret, name);
    expect([no.status, no.headers.get("cloudflare-cdn-cache-control")], name).toEqual([404, null]);
    await no.body?.cancel();
  }
  expect((await visit(`/picture/${object}?board=${board}`)).status).toBe(401);
  // Nobody was woken for all that: a call of the object from here would show in `engine`, one of the Worker in `changes`.
  expect(await inside(board, (o) => [o.engine, o.changes])).toEqual([null, 0]);
  // An edit: the old address shows the old design until the object goes, the board does not name it any more.
  await put(board, "a.html", page("<h1>B</h1>"));
  expect((await readyOf(board)).ready.objects).toEqual({});
  expect((await at(mine.secret)).status).toBe(200);
  await later(board, 11);
  await runDurableObjectAlarm(stub(board));
  expect((await at(mine.secret)).status).toBe(404);
  // A withdrawn link, with a picture that is there.
  await look(board, a, { scale: "0.25" });
  const now = (await readyOf(board)).ready.objects[a]!["0.25"]!;
  expect((await at(mine.secret, now)).status).toBe(200);
  await call("share.withdraw", { id: mine.id });
  expect((await at(mine.secret, now)).status).toBe(404);
});

it("a stored picture cannot be had by a link to another project of its board", async () => {
  const board = await newBoard();
  await call("projects.create", { name: "other" }, { board });
  await put(board, "b.html", page("<h1>B</h1>"), "other");
  await call("artboard.open", { path: "b.html" }, { board, project: "other" });
  const { url } = await call("share.create", {}, { board, project: "other" }), other = url.split("/s/")[1] as string, { secret } = await link(board);
  const id = (await cardsOf(board, "other"))[0]!.id;
  await look(board, id, { scale: "0.25", project: "other" });
  const { ready } = (await (await visit(`/api/board.get?board=${other}`, { method: "POST" })).json()) as { ready: Ready }, object = ready.objects[id]!["0.25"]!;
  expect([(await visit(`/picture/${object}?board=${other}`)).status, (await visit(`/picture/${object}?board=${secret}`)).status]).toEqual([200, 404]);
});

it("a design that was only drawn too large for a preview gets a small picture, and with it one", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>A</h1>", "<meta name=canvas-viewport content=1200x800><style>body{background:red}</style>"));
  const id = await idOf(board, "a.html"), large = await look(board, id, { scale: "2" });
  expect(large.hash).toBe(await truth(board, id, "2"));
  const { ready } = await readyOf(board);
  expect([Object.keys(ready.objects[id]!).sort(), ready.previews[id] !== undefined]).toEqual([["0.25", "2"], true]);
  await sayTruth(board, "large");
  // Once: the small one is there now.
  expect([(await look(board, id, { scale: "2" })).drawn, (await look(board, id, { scale: "0.25" })).drawn]).toEqual([false, false]);
});

it("the picture of an image card is saved like a design's: right after each change, and gone with its card and board", async () => {
  const board = await newBoard(), as = { board }, red = png(40, 30, [255, 0, 0]), blue = png(40, 30, [0, 0, 255]), dir = `/boards/${board}`;
  await put(board, "p.png", red);
  await put(board, "v.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const add = async (image: string) => (await call("card.add", { kind: "image", image: `${dir}/${image}` }, as)).id as string;
  const id = await add("p.png"), first = await look(board, id);
  expect(first).toMatchObject({ status: 200, drawn: true, hash: await sha(red), headers: { "content-type": "image/png", "content-security-policy": expect.stringContaining("sandbox"), "x-content-type-options": "nosniff" } });
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  await evictDurableObject(stub(board));
  expect(await look(board, id)).toEqual({ ...first, drawn: false });
  expect(await look(board, id, { tag: first.headers.etag })).toMatchObject({ status: 304, size: 0, drawn: false, headers: { "cache-control": "private, no-cache" } });
  // A visitor gets it too, but no name for `/picture`, no preview and no tiles.
  const { secret } = await link(board), theirs = (await (await visit(`/api/board.get?board=${secret}`, { method: "POST" })).json()) as { ready: Ready };
  expect(await look(board, id, { secret })).toMatchObject({ status: 200, hash: first.hash, drawn: false });
  expect([theirs.ready, (await readyOf(board)).ready.previews]).toEqual([{ previews: {}, objects: {} }, {}]);
  const tile = await send(`/render/default/${id}?scale=2&tile=0,0&board=${board}`);
  expect([tile.status, await tile.json()]).toEqual([404, { error: "No such artboard" }]);
  // Its place, size and title are not in it: who sees it would load a large photo again for nothing. Its bytes are, and its file.
  await call("card.update", { id, x: 700, w: 333, h: 222, title: "elsewhere" }, as);
  expect([(await look(board, id)).drawn, (await looksOf(board))[id]]).toEqual([false, undefined]);
  await put(board, "p.png", blue);
  const second = await look(board, id, { tag: first.headers.etag });
  expect(second).toMatchObject({ status: 200, drawn: true, hash: await sha(blue) });
  const [before] = await named(board, "pictures"), count = (await looksOf(board))[id]!;
  await put(board, "q.png", red);
  await call("card.update", { id, image: `${dir}/q.png` }, as);
  expect((await looksOf(board))[id]).toBeGreaterThan(count);
  await look(board, id);
  await call("card.update", { id, image: `${dir}/p.png` }, as);
  expect(await look(board, id)).toMatchObject({ status: 200, drawn: true, hash: second.hash });
  expect((await look(board, id)).drawn).toBe(false);
  expect(await named(board, "pictures")).not.toContain(before);
  // Another kind of image keeps its own headers.
  const svg = await add("v.svg"), drawn = await look(board, svg);
  expect([drawn.drawn, drawn.headers["content-type"], await look(board, svg)]).toEqual([true, "image/svg+xml", { ...drawn, drawn: false }]);
  // A file that goes, then comes back.
  await inside(board, (o) => o.answer("upload", (engine: any) => (o.files.remove(`${dir}/p.png`), engine.filesChanged([`${dir}/p.png`]), { status: 200, headers: {}, body: new Uint8Array(0) })));
  expect((await look(board, id)).status).toBe(404);
  await put(board, "p.png", red);
  expect(await look(board, id)).toMatchObject({ status: 200, drawn: true, hash: first.hash });
  // The card goes, then the board.
  await call("card.delete", { id }, as);
  expect([(await rows(board)).map((r) => r.card), (await look(board, id)).status, await orphans(board)]).toEqual([[svg], 404, 0]);
  await later(board, 11);
  await runDurableObjectAlarm(stub(board));
  expect(await objects(board)).toEqual(await named(board, "pictures"));
  expect(await objects(board)).toHaveLength(1);
  const { id: object } = stub(board);
  await call("boards.delete", { board });
  expect((await env.PICTURES.list({ prefix: `${object}/` })).objects).toEqual([]);
});

it("a picture and its preview have no pale edge where a design ends inside a pixel", async () => {
  const board = await newBoard();
  await put(board, "a.html", page("", "<meta name=canvas-viewport content=390x842><style>body{background:#000;height:842px}</style>"));
  const id = await idOf(board, "a.html");
  const drawn = Buffer.from(await (await send(`/render/default/${id}?scale=0.25&board=${board}`)).arrayBuffer());
  expect([drawn.readUInt32BE(16), drawn.readUInt32BE(20)]).toEqual([97, 210]);
  expect((await look(board, id, { scale: "0.25" })).hash).toBe(await sha(drawn));
  const preview = Buffer.from((await readyOf(board)).ready.previews[id]!, "base64");
  // One colour: the palette has three bytes.
  expect([preview.readUInt32BE(preview.indexOf("PLTE") - 4), [...preview.subarray(preview.indexOf("PLTE") + 4, preview.indexOf("PLTE") + 7)]]).toEqual([3, [0, 0, 0]]);
});

it("the Worker behind the cache lets through only what may be kept", async () => {
  const board = await newBoard(), { id, secret } = await link(board);
  await put(board, "a.html", page("<h1>A</h1>"));
  const a = await idOf(board, "a.html"), drawn = await look(board, a, { scale: "0.25" }), object = (await readyOf(board)).ready.objects[a]!["0.25"]!;
  const keys: string[] = [], limit = (name: string, success = true) => ({ limit: async ({ key }: { key: string }) => (keys.push(`${name} ${key}`), { success }) });
  let main: any = { ...env, BOARD: { idFromName: (name: string) => env.BOARD.idFromName(name), getByName: () => { throw new Error("no board may be asked"); } }, SHARE_PICTURES: limit("address"), SHARE_LINK: limit("link") };
  const asked: unknown[][] = [];
  const MAIN = { picture: (...said: [string, string, string | null]) => (asked.push(said), new VisitorPictures(createExecutionContext(), main).picture(...said)) };
  const front = new Front(createExecutionContext(), { MAIN } as any), get = (path: string, init: RequestInit = {}) => front.fetch(new Request(`https://pictures.test${path}`, init));
  const good = await get(`/picture/${object}?board=${secret}`, { headers: { "cf-connecting-ip": "192.0.2.7", cookie: "canvas_session=x", authorization: "Bearer x" } });
  expect([good.status, await sha(await good.arrayBuffer()), good.headers.get("cloudflare-cdn-cache-control"), good.headers.get("cache-tag")]).toEqual([200, drawn.hash, "public, max-age=3600, must-revalidate", `link-${id}`]);
  // No cookie, no token: only these three things. Pictures have a count of their own, by address and by link.
  expect(asked).toEqual([[object, secret, "192.0.2.7"]]);
  expect(keys).toEqual(["address 192.0.2.7", `link picture:${await hashSecret(secret)}`]);
  // Any other spelling would be a second copy, and any other route something private.
  for (const path of ["/", "/s", `/s/${secret}`, `/s?board=${secret}`, "/mcp", "/api/auth/me", `/api/events?board=${secret}`, `/render/default/${a}?scale=1&board=${secret}`, `/picture/${object}`, `/picture/${object}?board=${secret}&x=1`, `/picture/${object}?x=1&board=${secret}`, `/picture/${object}?board=${board}`, `/picture//${object}?board=${secret}`]) {
    const no = await get(path);
    expect([no.status, no.headers.get("cache-control"), no.headers.get("cloudflare-cdn-cache-control")], path).toEqual([404, "no-store", "no-store"]);
  }
  expect((await get(`/picture/${object}?board=${secret}`, { method: "POST" })).status).toBe(404);
  expect((await front.fetch(new Request(`http://pictures.test/picture/${object}?board=${secret}`))).status).toBe(404);
  expect(asked).toHaveLength(1);
  // Refusals and failures of the board's Worker may not be kept either.
  const never = async (status: number, about: string, name = object) => {
    const no = await get(`/picture/${name}?board=${secret}`);
    expect([no.status, no.headers.get("cache-control"), no.headers.get("cloudflare-cdn-cache-control")], about).toEqual([status, "no-store", "no-store"]);
    await no.body?.cancel();
  };
  await never(404, "no such object", crypto.randomUUID());
  main = { ...main, SHARE_LINK: limit("link", false) };
  await never(429, "too many");
  main = { ...main, SHARE_LINK: limit("link"), PICTURES: { get: async () => { throw new Error("R2 is down"); } } };
  await never(503, "the bucket fails");
  main = { ...main, INDEX: { getByName: () => { throw new Error("the index is down"); } } };
  await never(503, "the index fails");
  main = env;
  await call("share.withdraw", { id });
  await never(404, "withdrawn");
});

it("a withdrawn link and a deleted board are taken out of the cache, and that is tried until it works", async () => {
  const index = env.INDEX.getByName("index"), board = await newBoard(), first = await link(board), second = await link(board), third = await link(board);
  const purged: string[][] = [];
  let works = false;
  const inIndex = <T>(work: (o: any) => T | Promise<T>) => runInDurableObject(index, (o) => work(o));
  const had = await inIndex((o) => { const { env } = o; o.env = { ...env, BOARD: env.BOARD, FRONT: { purge: async (tags: string[]) => { purged.push(tags); if (!works) throw new Error("too many purges"); } } }; return env; });
  try {
    const state = (id: string) => inIndex((o) => o.ctx.storage.sql.exec("SELECT withdrawn FROM shares WHERE id = ?", id).one().withdrawn);
    await call("share.withdraw", { id: first.id });
    expect([purged, await state(first.id), (await visit(`/api/auth/me?board=${first.secret}`)).status]).toEqual([[[`link-${first.id}`]], 1, 404]);
    // Tried again after a minute, not before.
    works = true;
    await runDurableObjectAlarm(index);
    const times = () => purged.filter((tags) => tags.includes(`link-${first.id}`)).length; // others are of links that other tests withdrew
    expect([times(), await state(first.id)]).toEqual([1, 1]);
    const at = Date.now() + 60_000, clock = vi.spyOn(Date, "now").mockImplementation(() => at);
    await runDurableObjectAlarm(index);
    clock.mockRestore();
    expect([times(), await state(first.id)]).toEqual([2, 2]);
    works = false;
    await call("boards.delete", { board });
    const left = () => inIndex((o) => o.ctx.storage.sql.exec("SELECT emptied FROM deleted WHERE id = ?", board).one().emptied);
    expect([purged.at(-1), await left()]).toEqual([[`link-${second.id}`, `link-${third.id}`], 0]);
    works = true;
    purged.length = 0;
    await runDurableObjectAlarm(index);
    expect([purged, await left()]).toEqual([expect.arrayContaining([[`link-${second.id}`, `link-${third.id}`]]), 1]);
  } finally {
    await inIndex((o) => void (o.env = had));
  }
});

it("a picture on its way when its link is withdrawn, or its board deleted, is out of the cache a minute later", async () => {
  const index = env.INDEX.getByName("index"), inIndex = <T>(work: (o: any) => T | Promise<T>) => runInDurableObject(index, (o) => work(o));
  // As Cloudflare's: it keeps what says so, and drops what has a tag.
  const cache = new Map<string, string>(), MAIN = { picture: (...said: [string, string, string | null]) => new VisitorPictures(createExecutionContext(), env).picture(...said) };
  const front = new Front(createExecutionContext(), { MAIN } as any);
  const get = async (path: string) => { const r = await front.fetch(new Request(`https://pictures.test${path}`)); await r.arrayBuffer(); if (r.status === 200 && r.headers.get("cloudflare-cdn-cache-control")!.includes("max-age=3600")) cache.set(path, r.headers.get("cache-tag")!); return r.status; };
  const had = await inIndex((o) => { const { env } = o; o.env = { ...env, BOARD: env.BOARD, FRONT: { purge: async (tags: string[]) => { for (const [path, tag] of cache) if (tags.includes(tag)) cache.delete(path); } } }; return env; });
  const real = Date.now, clock = vi.spyOn(Date, "now"), pass = async (ms: number) => { const at = Date.now() + ms; clock.mockImplementation(() => at); };
  try {
    for (const end of [(id: string) => call("share.withdraw", { id }), (_: string, board: string) => call("boards.delete", { board })]) {
      clock.mockImplementation(real);
      const board = await newBoard(), { id, secret } = await link(board);
      await put(board, "a.html", page("<h1>A</h1>"));
      const a = await idOf(board, "a.html");
      await look(board, a, { scale: "0.25" });
      const path = `/picture/${(await readyOf(board)).ready.objects[a]!["0.25"]}?board=${secret}`;
      let go = () => {};
      const gate = new Promise<void>((done) => (go = done)), bucket = throughOf("PICTURES", "get", async (get) => { const it = await get(), bytes = await it.arrayBuffer(); await gate; return { arrayBuffer: async () => bytes }; });
      const coming = get(path);
      while (bucket.mock.calls.length === 0) await sleep(5);
      await sleep(50); // it has the bytes
      await end(id, board);
      go();
      expect([await coming, [...cache.keys()]]).toEqual([200, [path]]); // too late for the purge
      bucket.mockRestore();
      // Another link that goes meanwhile does not put that off.
      await pass(50_000);
      await call("share.withdraw", { id: (await link(await newBoard())).id });
      const next = await inIndex((o) => o.ctx.storage.getAlarm() as Promise<number>) - Date.now();
      await pass(10_000);
      await runDurableObjectAlarm(index);
      expect([[...cache.keys()], await get(path)]).toEqual([[], 404]);
      expect(next).toBeLessThanOrEqual(10_000);
      // The other one has its own minute.
      expect(await inIndex((o) => o.ctx.storage.getAlarm())).toBeGreaterThan(Date.now() + 40_000);
      await pass(50_000);
      await runDurableObjectAlarm(index);
      expect(await inIndex((o) => o.ctx.storage.sql.exec("SELECT id FROM shares WHERE withdrawn = 1").toArray())).toEqual([]);
    }
  } finally {
    clock.mockRestore();
    await inIndex((o) => void (o.env = had));
  }
});

it("the cache keeps no picture that took half as long to come as a withdrawn link has", async () => {
  let took = 0;
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockImplementation(() => now), kept = { "cloudflare-cdn-cache-control": "public, max-age=3600", "cache-tag": "link-x" };
  const MAIN = { picture: async () => new Response(new ReadableStream({ pull(out) { clock.mockImplementation(() => now + took); out.enqueue(new Uint8Array(3)); out.close(); } }, { highWaterMark: 0 }), { headers: kept }) };
  const get = async (ms: number) => {
    took = ms;
    clock.mockImplementation(() => now);
    const r = await new Front(createExecutionContext(), { MAIN } as any).fetch(new Request(`https://pictures.test/picture/${crypto.randomUUID()}?board=${"a".repeat(64)}`));
    return [r.status, r.headers.get("cloudflare-cdn-cache-control"), (await r.arrayBuffer()).byteLength];
  };
  expect([await get(29_000), await get(31_000)]).toEqual([[200, kept["cloudflare-cdn-cache-control"], 3], [200, "no-store", 3]]);
});

it("the preview of what is no such picture, or too large a one, is none", () => {
  const small = previewOf(png(200, 100, [10, 20, 30]))!;
  expect([Buffer.from(small).readUInt32BE(16), Buffer.from(small).readUInt32BE(20)]).toEqual([32, 16]);
  expect(previewOf(png(5, 900, [10, 20, 30]))).not.toBe(null);
  for (const bad of [new Uint8Array(0), new Uint8Array(100), png(200, 100, null).slice(0, 900), png(2000, 1100, [1, 2, 3])]) expect(previewOf(bad)).toBe(null);
});

it("after many random operations every answer is what a new instance draws", async () => {
  let seed = SEED;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n, one = <T>(all: readonly T[]) => all[random(all.length)]!;
  const board = await newBoard(), as = { board, agent: "ada" }, colour = () => `rgb(${random(256)},${random(256)},${random(256)})`;
  const PAGES = ["a.html", "b.html", "c.html", "sub/d.html", "e.htm"];
  const body = () => page(`<h1>${random(1000)}</h1>${one(["", "<img src=/p.png width=50>", "<img src=p.png width=50>", "<div class=bg>x</div>", "<div style=\"height:40px;background:image-set('set.svg' 1x)\"></div>"])}${one(["", "<iframe src=a.html></iframe>", "<iframe src=sub/d.html></iframe>", "<iframe srcdoc='<link rel=stylesheet href=look.css><h1>in</h1><img src=v.svg>'></iframe>", "<object data=b.html></object>"])}<img src=v.svg width=60>`,
    one(["", "<link rel=stylesheet href=look.css>", "<style>@import url(colours.css);h1{color:var(--c)}</style>"]));
  const css = () => `@import 'colours.css';@font-face{font-family:F;src:url(f.ttf)}h1{color:var(--c);font:${20 + random(40)}px F}.bg{height:60px;background:url(p.png)}`;
  const svg = () => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="20" height="20"><rect width="20" height="20" fill="${colour()}"/><image href="p.png" width="9" height="9"/></svg>`;
  const content = (name: string) => (name.endsWith("css") ? (name === "look.css" ? css() : `:root{--c:${colour()}}`) : name.endsWith("svg") ? svg() : name === "p.png" ? png(6, 6, [random(256), random(256), random(256)]) : name === "f.ttf" ? font(one(["Cousine-Regular.ttf", "Tinos-Regular.ttf"])) : body());
  const FILES = ["look.css", "colours.css", "v.svg", "set.svg", "p.png", "f.ttf"];
  const pages = async () => (await cardsOf(board)).filter((c) => c.htmlPath);
  for (const name of [...FILES, ...PAGES]) await put(board, name, content(name) as BodyInit);
  let before = await call("board.get", {}, as);
  const direct = (work: (f: any, dir: string) => string[]) => inside(board, (o) => o.withImages(() => o.answer("upload", (engine: any) => {
    const dir = `/boards/${board}`, exists = (p: string) => o.files.find(p).entry;
    let names: string[] = [];
    names = work({ has: exists, remove: (p: string) => o.files.remove(p), rename: (p: string, q: string) => o.files.rename(p, q) }, dir);
    engine.filesChanged(names);
    return { status: 200, headers: {}, body: new Uint8Array(0) };
  }), (r: Response) => r));
  const OPS: Record<string, () => Promise<unknown>> = {
    put: () => { const n = one([...FILES, ...PAGES]); return put(board, n, content(n) as BodyInit); },
    putPage: () => put(board, one(PAGES), body()),
    write: () => call("file.write", { path: one([...PAGES, "look.css", "colours.css", "v.svg"]), content: one([body, css, svg])() }, as),
    patch: async () => { const c = one(await pages()); await call("artboard.patch", { cardId: c.id, selector: "h1", text: `t${random(1000)}` }, as).catch(() => {}); },
    style: async () => { const c = one(await pages()); await call("artboard.patch", { cardId: c.id, selector: "h1", styles: { color: colour() } }, as).catch(() => {}); },
    move: async () => call("card.update", { id: one(await pages()).id, x: random(5000), title: `t${random(9)}` }, as),
    size: async () => call("card.update", { id: one(await pages()).id, viewport: one([[1920, 1080], [800, 600], [390, 844]]) }, as),
    note: () => call("card.add", { kind: "note", text: "n" }, as),
    keepBoard: async () => (before = await call("board.get", {}, as)),
    restore: () => call("board.restore", { cards: before.cards, edges: before.edges, replace: true }, as),
    drop: async () => { const all = await pages(); if (all.length > 3) await call("card.delete", { id: one(all).id }, as); },
    twin: async () => { const all = await pages(); if (all.length < 9) await call("artboard.duplicate", { cardId: one(all).id }, as).catch(() => {}); },
    select: async () => call("selection.set", { cardIds: [one(await pages()).id] }, as),
    shot: async () => { await call("artboard.shot", { cardId: one(await pages()).id, scale: 0.5 }, as).catch(() => {}); },
    tree: async () => { await call("artboard.tree", { cardId: one(await pages()).id }, as).catch(() => {}); },
    pdf: () => call("export.pdf", {}, as).catch(() => {}),
    remove: () => direct((f, dir) => { const p = `${dir}/${one([...FILES, ...PAGES])}`; if (!f.has(p)) return []; f.remove(p); return [p]; }),
    rename: () => direct((f, dir) => { const p = `${dir}/${one([...FILES, ...PAGES])}`, q = `${dir}/${one([...FILES, ...PAGES])}`; if (!f.has(p) || p === q) return []; f.rename(p, q); return [p, q]; }),
    folder: () => direct((f, dir) => { const [p, q] = f.has(`${dir}/sub`) ? ["sub", "bus"] : ["bus", "sub"]; if (!f.has(`${dir}/${p}`) || f.has(`${dir}/${q}`)) return []; f.rename(`${dir}/${p}`, `${dir}/${q}`); return [`${dir}/${p}/d.html`, `${dir}/${q}/d.html`]; }),
    unused: () => put(board, `unused${random(3)}.svg`, svg()),
    evict: () => evictDurableObject(stub(board)),
  };
  const tags = new Map<string, string>(), done: string[] = [];
  // What a page shows that was not told anything: right while the board says the same of the card.
  const shown = new Map<string, { hash: string; id: string; scale: string }>();
  let hits = 0, looks = 0, confirmed = 0;
  for (let n = 0; n < STEPS; n++) {
    const what = one(Object.keys(OPS));
    done.push(what);
    await OPS[what]!();
    const all = await pages(), counts = await looksOf(board), at = new Map((all as any[]).map((c) => [c.id, `${c.id} ${c.revision} ${counts[c.id] ?? 0}`]));
    if (n % 5 === 0) for (const [key, { hash, id, scale }] of shown) if (key === `${at.get(id)} ${scale}`) expect(hash, `shown since long, step ${n}, ${done.slice(-6).join(", ")}`).toBe(await truth(board, id, scale));
    // What a page is told with the board, it shows without asking any more.
    if (n % 10 === 0) await sayTruth(board, `ready, step ${n}, ${done.slice(-6).join(", ")}`);
    for (let i = 0; i < 4 && all.length; i++) {
      const { id } = one(all), scale = one(["0.25", "0.5"]), key = `${id} ${scale}`, r = await look(board, id, { scale, tag: tags.get(key) }), real = await truth(board, id, scale);
      const about = `step ${n}, ${done.slice(-6).join(", ")}`;
      looks++;
      if (!r.drawn) hits++;
      if (r.status === 304) {
        confirmed++;
        expect(r.headers.etag, about).toBe(`"${real}"`);
      } else if (real === null) expect(r.status, about).toBeGreaterThanOrEqual(400);
      else expect([r.status, r.hash], about).toEqual([200, real]);
      if (r.headers.etag) tags.set(key, r.headers.etag);
      if (real) shown.set(`${at.get(id)} ${scale}`, { hash: real, id, scale });
    }
  }
  // Whatever is in the store at the end, too.
  for (const { card, scale } of await rows(board)) expect((await look(board, card, { scale })).hash).toBe(await truth(board, card, scale));
  expect(await orphans(board)).toBe(0);
  console.log(`random: ${STEPS} operations, ${looks} pictures compared, ${hits} saved, ${confirmed} confirmed with 304`);
  expect(hits).toBeGreaterThan(looks / 10);
});
