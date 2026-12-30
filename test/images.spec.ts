// Uploaded images (src/images.ts), on the real wasm: no byte is lost, and nobody can tell from where it came.
import { createHash } from "node:crypto";
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { BUILD } from "../gen/build";
import { Images } from "../src/images";
import { call, newBoard, Page, send, sleep, stub } from "./helpers";
import { idOf, inside, page, png, put, sha, through } from "./pages";

const { limitMs, mostBytes } = Images, MB = 1024 * 1024, HOUR = 3600_000;
afterEach(() => { vi.restoreAllMocks(); Object.assign(Images, { limitMs, mostBytes }); });
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

/** The next objects start with the switch like this. Without a limit for copies, nothing stays that may go. */
function leave(yes: boolean) {
  (env as { IMAGES_LEAVE_SQLITE: string }).IMAGES_LEAVE_SQLITE = yes ? "yes" : "no";
  Images.mostBytes = yes ? 0 : mostBytes;
}
const sql = <T = any>(board: string, query: string, ...values: unknown[]) => inside(board, (o) => o.ctx.storage.sql.exec(query, ...values).toArray() as T[]);
/** Until everything that is to be copied is, or that failed. */
const copied = (board: string) => inside(board, async (o) => { while (o.images.copying) await o.images.copying; });
/** Of the images: those in the bucket, those in SQLite, and all. */
async function where(board: string) {
  const [row] = await sql(board, "SELECT COUNT(o.file) AS bucket, COALESCE(SUM(EXISTS (SELECT 1 FROM parts WHERE file = f.id)), 0) AS sqlite, COUNT(*) AS images FROM files f LEFT JOIN objects o ON o.file = f.id WHERE f.path GLOB '*.png'");
  return [row.bucket, row.sqlite, row.images];
}
const objects = async (board: string) => (await env.IMAGES.list({ prefix: `${stub(board).id}/` })).objects.map(({ key }) => key).sort();
const known = async (board: string, table: "objects" | "unwanted_files") => (await sql<{ object: string }>(board, `SELECT object FROM ${table} ORDER BY object`)).map((r) => r.object);
/** What is in the bucket is what the board knows, and half of a file is nowhere. */
async function isTidy(board: string) {
  await copied(board);
  expect(await objects(board)).toEqual([...(await known(board, "objects")), ...(await known(board, "unwanted_files"))].sort());
  expect(await sql(board, "SELECT DISTINCT file FROM parts WHERE file NOT IN (SELECT id FROM files)")).toEqual([]);
}
/** Whether the board still has all of its images; `path` is one of them. */
const read = async (board: string, path = "p.png") => Buffer.from((await call("file.read", { path, encoding: "base64" }, { board })).content, "base64");
const draw = async (board: string, id: string, scale = 0.5) => { const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`); return { status: r.status, hash: await sha(await r.clone().arrayBuffer()), text: r.status === 200 ? "" : await r.text() }; };
/** So that the next picture is drawn, by an engine that has no image in its memory. */
const forgetPictures = (board: string) => inside(board, (o) => { o.closeEngine(); o.ctx.storage.sql.exec("DELETE FROM pictures"); });
const RED = png(40, 30, [255, 0, 0]), BLUE = png(40, 30, [0, 0, 255]);
/** A board with one page that shows p.png. */
async function onePage(image: Uint8Array<ArrayBuffer> = RED) {
  const board = await newBoard();
  await put(board, "p.png", image);
  await put(board, "a.html", page("<h1>Hello</h1><img src=p.png>"));
  await copied(board);
  return { board, id: await idOf(board, "a.html") };
}

it("tiles of a page whose images are only in the bucket are the same, for the owner and for a visitor", async () => {
  const GLASS = "<div style='position:absolute;left:10px;top:10px;width:90px;height:90px;backdrop-filter:blur(4px)'></div>";
  const all = async (yes: boolean) => {
    leave(yes);
    const board = await newBoard(), out: unknown[] = [];
    await put(board, "p.png", RED);
    await put(board, "far.png", BLUE);
    await put(board, "a.html", page("<h1>Hello</h1><img src=p.png width=300>"));
    // Glass on a page without a ground of its own gets no tiles, which only the drawing of the whole page can tell.
    await put(board, "glass.html", `<!doctype html><body style="margin:0;height:700px"><img src=p.png width=80>${GLASS}<div style="position:absolute;left:900px;top:500px;width:90px;height:90px;background:url(far.png)"></div>`);
    const secret = (await call("share.create", {}, { board })).url.split("/s/")[1];
    for (const name of ["a.html", "glass.html"]) for (const visitor of [false, true]) {
      const id = await idOf(board, name);
      await copied(board);
      expect(await where(board)).toEqual([2, yes ? 0 : 2, 2]);
      await inside(board, (o) => { o.closeEngine(); o.tiles.known?.clear?.(); });
      const r = await send(`/render/default/${id}?scale=2&tile=0,0&board=${visitor ? secret : board}`, {}, ...(visitor ? [null] as const : []));
      out.push([name, visitor, r.status, await sha(await r.arrayBuffer())]);
    }
    return out as [string, boolean, number, string][];
  };
  const off = await all(false);
  expect(off.map(([, , status]) => status)).toEqual([200, 200, 413, 413]);
  expect(await all(true)).toEqual(off);
});

it("an image is in the bucket after each way to write it, and without the switch SQLite keeps it for ever", async () => {
  leave(false);
  const board = await newBoard(), folder = `/boards/${board}/`;
  await put(board, "a.png", RED);
  await put(board, "sub/B.JPeG", BLUE);
  await call("file.write", { path: "c.webp", content: Buffer.from(RED).toString("base64"), encoding: "base64" }, { board });
  await put(board, "v.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await put(board, "look.css", "h1{}");
  await put(board, "empty.png", new Uint8Array(0));
  await copied(board);
  const rows = await sql(board, "SELECT path, object, sha256 FROM objects JOIN files ON id = file ORDER BY path");
  expect(rows.map((r) => r.path)).toEqual(["a.png", "c.webp", "sub/B.JPeG"].map((name) => folder + name));
  for (const [i, bytes] of [RED, RED, BLUE].entries()) expect([rows[i].sha256, await sha(await (await env.IMAGES.get(rows[i].object))!.arrayBuffer())]).toEqual([await sha(bytes), await sha(bytes)]);
  expect([await sql(board, "SELECT * FROM uncopied"), await known(board, "unwanted_files")]).toEqual([[], []]);
  await sql(board, "UPDATE objects SET used = 0");
  await evictDurableObject(stub(board));
  await runDurableObjectAlarm(stub(board));
  await call("board.get", {}, { board });
  await runDurableObjectAlarm(stub(board));
  expect((await sql(board, "SELECT COUNT(DISTINCT file) AS n FROM parts WHERE file IN (SELECT file FROM objects)"))[0].n).toBe(3);
  await isTidy(board);
});

it("with the switch on every answer is the same as with it off", async () => {
  /** All that shows or gives an image, each asked for when no image is in SQLite. */
  const everything = async (yes: boolean) => {
    leave(yes);
    const board = await newBoard(), as = { board, agent: "ada" }, noise = png(1400, 1100, null), out: Record<string, unknown> = {};
    expect(noise.length).toBeGreaterThan(4 * MB);
    for (const [i, name] of ["css", "imported", "framed", "deep", "inline", "vector", "card"].entries()) await put(board, `${name}.png`, png(20 + i, 30, [i * 30, 200 - i * 20, 90]));
    await put(board, "large.png", noise);
    await put(board, "look.css", "@import 'sub/more.css'; .a{width:90px;height:60px;background:url(css.png)}");
    await put(board, "sub/more.css", ".b{width:90px;height:60px;background:url(../imported.png)}");
    await put(board, "vector.svg", "<svg xmlns='http://www.w3.org/2000/svg' width='60' height='60'><image href='vector.png' width='50' height='50'/></svg>");
    await put(board, "deep.html", page("<img src=deep.png>"));
    await put(board, "framed.html", page("<img src=framed.png><iframe src=deep.html width=100 height=80></iframe>"));
    await put(board, "a.html", page("<h1>All</h1><div class=a></div><div class=b></div><img src=inline.png><img src=vector.svg><img src=no-such.png><iframe src=framed.html width=200 height=200></iframe>", "<link rel=stylesheet href=look.css>"));
    await put(board, "b.html", page("<img src=large.png width=700><img src=inline.png>"));
    const card = await call("card.add", { kind: "image", image: "card.png", x: 5000, y: 0 }, as);
    await copied(board);
    const [a, b] = [await idOf(board, "a.html"), await idOf(board, "b.html")], { url } = await call("share.create", {}, as), secret = url.split("/s/")[1];
    const ask = async (what: string, work: () => Promise<unknown>) => {
      await copied(board);
      expect(await where(board), what).toEqual([8, yes ? 0 : 8, 8]);
      out[what] = await work();
    };
    const bytes = async (path: string, token?: null) => { const r = await send(path, {}, token); return [r.status, r.headers.get("content-type"), await sha(await r.arrayBuffer())]; };
    for (const scale of [0.25, 0.5, 1, 2]) for (const id of [a, b]) await ask(`${id === a ? "a" : "b"} at ${scale}`, () => bytes(`/render/default/${id}?scale=${scale}&board=${board}`));
    await ask("picture card", () => bytes(`/render/default/${card.id}?board=${board}`));
    await forgetPictures(board);
    for (const id of [a, card.id]) await ask(`by a link, ${id === a ? "a" : "card"}`, () => bytes(`/render/default/${id}?scale=0.5&board=${secret}`, null));
    for (const id of [a, b]) await ask(`shot ${id === a ? "a" : "b"}`, async () => { const { pngBase64, width, netFailures } = await call("artboard.shot", { cardId: id, scale: 1 }, as); return [await sha(Buffer.from(pngBase64, "base64")), width, netFailures?.length]; });
    await ask("inspect", async () => (await call("artboard.inspect", { cardId: a }, as)).elements);
    const pdf = async (r: Response) => [r.status, Buffer.from(await r.arrayBuffer()).toString("latin1").replaceAll(board, "").replace(/\/(CreationDate|ModDate) ?\([^)]*\)/g, "")];
    await ask("PDF", async () => { const [status, text] = await pdf(await send(`/export/default/x.pdf?board=${board}`)); return [status, (text as string).length, await sha(Buffer.from(text as string))]; });
    for (const name of ["inline.png", "large.png"]) await ask(`read ${name}`, async () => sha(await read(board, name)));
    await ask("twin", async () => (await call("artboard.duplicate", { cardId: a }, as)).kind);
    await ask("board", async () => (await call("board.get", {}, as)).cards.map(({ kind, x, y, w, h, title }: any) => [kind, x, y, w, h, title]));
    await ask("events", async () => { const page = await Page.open(board), seen = (await page.take(3)).map((e) => e.type); await page.close(); return seen; });
    await isTidy(board);
    return out;
  };
  const off = await everything(false), on = await everything(true);
  expect(on).toEqual(off);
  for (const [what, answer] of Object.entries(off)) if (Array.isArray(answer) && typeof answer[0] === "number") expect(answer[0], what).toBe(200);
  expect((off["shot a"] as unknown[])[2]).toBe(1); // the one that never was
});

it("overwrite, delete, rename, and a folder that moves: the picture is right, and the old object waits for 30 days", async () => {
  leave(true);
  const { board, id } = await onePage(), dir = `/boards/${board}`, first = await draw(board, id), [red] = await known(board, "objects");
  const files = (work: (files: any) => void) => inside(board, (o) => o.answer("upload", (engine: any) => { work(o.files); engine.filesChanged([`${dir}/p.png`]); return { status: 200, headers: {}, body: new Uint8Array(0) }; }));
  await put(board, "p.png", BLUE);
  await copied(board);
  const blue = await draw(board, id);
  expect([first.status, blue.status, blue.hash === first.hash, await known(board, "unwanted_files")]).toEqual([200, 200, false, [red]]);
  // As file.write does it: another file takes the name.
  await call("file.write", { path: "p.png", content: Buffer.from(RED).toString("base64"), encoding: "base64" }, { board });
  await copied(board);
  expect((await draw(board, id)).hash).toBe(first.hash);
  const [object] = await known(board, "objects");
  await files((f) => f.rename(`${dir}/p.png`, `${dir}/q.png`));
  expect((await draw(board, id)).hash).not.toBe(first.hash);
  await files((f) => { f.makeDir(`${dir}/in`, 1); f.rename(`${dir}/q.png`, `${dir}/in/p.png`); f.rename(`${dir}/in`, `${dir}/out`); f.rename(`${dir}/out/p.png`, `${dir}/p.png`); });
  await copied(board);
  expect([(await draw(board, id)).hash, await known(board, "objects")]).toEqual([first.hash, [object]]);
  await files((f) => f.remove(`${dir}/p.png`));
  expect([(await draw(board, id)).status, await known(board, "objects"), (await objects(board)).length]).toEqual([200, [], 3]);
  await isTidy(board);
  await sql(board, "UPDATE unwanted_files SET since = since - ?", 29 * 24 * 3600);
  await runDurableObjectAlarm(stub(board));
  expect(await objects(board)).toHaveLength(3);
  await sql(board, "UPDATE unwanted_files SET since = since - ?", 24 * 3600);
  await runDurableObjectAlarm(stub(board));
  expect([await objects(board), await known(board, "unwanted_files")]).toEqual([[], []]);
});

it("a file that is renamed to no image stays in SQLite alone, or in the bucket as long as only that has it", async () => {
  const names = ["a.txt", "a.svg", "kept"], bytes = png(1400, 1100, null); // of several parts
  for (const yes of [false, true]) for (const to of names) {
    leave(yes);
    const board = await newBoard(), dir = `/boards/${board}`, target = to === "kept" ? "/kept/a.png" : `${dir}/${to}`;
    const rename = (from: string, into: string) => inside(board, (o) => o.ctx.storage.transactionSync(() => o.files.rename(from, into)));
    /** Rows in `objects` and `uncopied`, whether SQLite has all bytes, and whether they are somewhere. */
    const state = async (path: string) => {
      const [row] = await sql(board, "SELECT id, (SELECT COUNT(*) FROM objects WHERE file = f.id) AS objects, (SELECT COUNT(*) FROM uncopied WHERE file = f.id) AS uncopied, (SELECT COUNT(*) FROM parts WHERE file = f.id) = (size + 1048575) / 1048576 AS here FROM files f WHERE path = ?", path);
      return [row.objects, row.uncopied, row.here];
    };
    const whole = async (path: string) => {
      const got = await inside(board, async (o) => {
        const entry = o.files.stat(path);
        await o.images.load([entry.id]);
        return Buffer.concat(Array.from({ length: Math.ceil(entry.size / MB) }, (_, i) => Buffer.from(o.files.read(entry, i * MB, MB))));
      });
      expect(got.equals(Buffer.from(bytes))).toBe(true);
    };
    // Before it was copied: the rename and the write are one transaction, so no copy has begun.
    await inside(board, (o) => { o.files.makeDir(dir, 1); o.files.write(`${dir}/a.png`, bytes, 1); o.files.rename(`${dir}/a.png`, target); });
    expect(await state(target)).toEqual([0, 0, 1]);
    // Back, it is an image like any other.
    await rename(target, `${dir}/a.png`);
    await call("board.get", {}, { board });
    await copied(board);
    expect(await state(`${dir}/a.png`)).toEqual([1, 0, yes ? 0 : 1]);
    await rename(`${dir}/a.png`, target);
    expect(await state(target)).toEqual(yes ? [1, 0, 0] : [0, 0, 1]);
    // And back before anybody asked for it.
    await rename(target, `${dir}/a.png`);
    await rename(`${dir}/a.png`, target);
    await evictDurableObject(stub(board));
    await whole(target);
    expect(await state(target)).toEqual([0, 0, 1]);
    await inside(board, (o) => { o.images.trim(); o.images.start(); });
    await copied(board);
    expect(await state(target)).toEqual([0, 0, 1]);
    await rename(target, `${dir}/a.png`);
    await call("board.get", {}, { board });
    await copied(board);
    await whole(`${dir}/a.png`);
    await isTidy(board);
    expect((await sql(board, "SELECT COUNT(*) AS n FROM objects"))[0].n).toBe(1);
  }
});

it("a folder that goes to /kept/ and back loses no image, and one renamed in the middle of its copy leaves no row", async () => {
  for (const yes of [false, true]) {
    leave(yes);
    const board = await newBoard(), dir = `/boards/${board}`, files = (work: (f: any) => void) => inside(board, (o) => o.ctx.storage.transactionSync(() => work(o.files)));
    await put(board, "in/a.png", RED);
    await put(board, "in/b.png", BLUE);
    await copied(board);
    await files((f) => f.rename(`${dir}/in`, "/kept/in"));
    expect((await sql(board, "SELECT COUNT(*) AS n FROM objects"))[0].n).toBe(yes ? 2 : 0);
    await files((f) => f.rename("/kept/in", `${dir}/out`));
    await call("board.get", {}, { board });
    await copied(board);
    expect(await where(board)).toEqual([2, yes ? 0 : 2, 2]);
    expect([Buffer.compare(await read(board, "out/a.png"), RED), Buffer.compare(await read(board, "out/b.png"), BLUE)]).toEqual([0, 0]);
    const slow = through("IMAGES", "put", async (real) => { await sleep(150); return real(); });
    await put(board, "c.png", RED);
    await files((f) => f.rename(`${dir}/c.png`, `${dir}/c.txt`));
    await copied(board);
    slow.mockRestore();
    expect(await sql(board, "SELECT 1 FROM objects JOIN files ON id = file WHERE path GLOB '*.txt' UNION ALL SELECT 1 FROM uncopied")).toEqual([]);
    expect(Buffer.compare(await read(board, "c.txt"), RED)).toBe(0);
    await sleep(300); // the copy that was given up is deleted
    await isTidy(board);
  }
});

it("a board of the version before is put right: what was renamed to no image is no longer to be copied, and loses nothing", async () => {
  leave(false);
  const board = await newBoard(), dir = `/boards/${board}`;
  for (const name of ["here", "gone", "new"]) await put(board, `${name}.png`, name === "gone" ? BLUE : RED);
  await copied(board);
  await inside(board, ({ ctx: { storage } }) => {
    storage.sql.exec("DROP TRIGGER image_named");
    storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE id = 4");
    storage.sql.exec("DELETE FROM parts WHERE file = (SELECT id FROM files WHERE path GLOB '*/gone.png')");
    storage.sql.exec("DELETE FROM objects WHERE file = (SELECT id FROM files WHERE path GLOB '*/new.png')");
    storage.sql.exec("INSERT INTO uncopied (file) SELECT id FROM files WHERE path GLOB '*/new.png'");
    storage.sql.exec("UPDATE files SET path = replace(path, '.png', '.txt') WHERE path GLOB '*.png'");
  });
  await evictDurableObject(stub(board));
  await call("board.get", {}, { board });
  expect(await sql(board, "SELECT path FROM objects JOIN files ON id = file")).toEqual([{ path: `${dir}/gone.txt` }]);
  expect(await sql(board, "SELECT * FROM uncopied")).toEqual([]);
  expect([await read(board, "here.txt"), await read(board, "gone.txt"), await read(board, "new.txt")].map((b, i) => Buffer.compare(b, [RED, BLUE, RED][i]))).toEqual([0, 0, 0]);
  expect(await sql(board, "SELECT * FROM objects")).toEqual([]);
  await isTidy(board);
});

it("an image that changes while it is copied, or while it is fetched, is the new one", async () => {
  leave(true);
  const { board, id } = await onePage(), first = await draw(board, id);
  await forgetPictures(board);
  let edited = 0;
  const during = async (real: () => Promise<any>) => { const got = await real(); if (!edited++) await put(board, "p.png", BLUE); return got; };
  const gets = through("IMAGES", "get", during), now = await draw(board, id);
  gets.mockRestore();
  expect([now.status, now.hash === first.hash, Buffer.compare(await read(board), BLUE)]).toEqual([200, false, 0]);
  edited = 0;
  await put(board, "a.png", RED);
  await copied(board);
  const puts = through("IMAGES", "put", during);
  await put(board, "p.png", RED);
  await copied(board);
  expect(edited).toBeGreaterThan(1);
  puts.mockRestore();
  expect([Buffer.compare(await read(board), BLUE), (await draw(board, id)).hash]).toEqual([0, now.hash]);
  await copied(board);
  expect(await where(board)).toEqual([2, 0, 2]);
  await isTidy(board);
});

it("a bucket that takes nothing, answers late, or keeps other bytes loses no upload", async () => {
  const errors = quiet();
  leave(true);
  const ways: [string, "put" | "get", (real: () => Promise<any>, ...args: any[]) => Promise<any>][] = [
    ["no bucket", "put", async () => { throw new Error("The specified bucket does not exist"); }],
    ["never", "put", () => new Promise(() => {})],
    ["late", "put", async (real) => { const got = await real(); await sleep(400); return got; }],
    ["not to be read back", "get", async () => { throw new Error("down"); }],
    ["nothing there", "get", async () => null],
    ["empty", "get", async () => new Response(new Uint8Array(0).buffer)],
    ["damaged", "get", async () => new Response(BLUE)],
  ];
  for (const [what, method, work] of ways) {
    const board = await newBoard(), failing = through("IMAGES", method, work);
    Images.limitMs = 200;
    await put(board, "p.png", RED);
    await put(board, "a.html", page("<img src=p.png>"));
    await copied(board);
    expect([await where(board), (await draw(board, await idOf(board, "a.html"))).status, (await sql(board, "SELECT * FROM uncopied")).length], what).toEqual([[0, 1, 1], 200, 1]);
    // It wakes up for it, and an object that restarts in between knows of it too.
    const at = await inside(board, (o) => { o.images.trim(); return o.images.workAt(); });
    expect(at, what).toBeGreaterThan(Date.now() + 9 * 60_000);
    failing.mockRestore();
    Images.limitMs = limitMs; // the bucket works again, and may take its time
    await sleep(what === "late" ? 500 : 0);
    await evictDurableObject(stub(board));
    await runDurableObjectAlarm(stub(board));
    expect([await where(board), Buffer.compare(await read(board), RED)], what).toEqual([[1, 0, 1], 0]);
    const there = await objects(board), names = [...(await known(board, "objects")), ...(await known(board, "unwanted_files"))];
    expect(there.filter((key) => !names.includes(key)), what).toEqual([]);
  }
  expect(errors).toHaveBeenCalled();
});

it("an image that the bucket does not take holds up no other, and the owner is told its name", async () => {
  quiet();
  leave(false);
  const board = await newBoard();
  await inside(board, (o) => void (o.images.copyAfter = Date.now() + 1000 * HOUR));
  for (const name of ["a.png", "bad.png", "c.png", "d.png"]) await put(board, name, name === "bad.png" ? BLUE : RED);
  const [bad] = await sql(board, "SELECT id FROM files WHERE path GLOB '*/bad.png'");
  const failing = through("IMAGES", "put", async (real, key: string) => {
    const done = await real(), bytes = await (await env.IMAGES.get(key))!.arrayBuffer();
    if (Buffer.compare(Buffer.from(bytes), BLUE) === 0) throw new Error("too slow");
    return done;
  });
  // In one go: those after it do not wait for the next.
  await inside(board, (o) => { o.images.copyAfter = 0; o.images.start(); });
  await copied(board);
  expect([await where(board), (await sql(board, "SELECT file FROM uncopied")).map((r) => r.file)]).toEqual([[3, 4, 4], [bad.id]]);
  await inside(board, (o) => void (o.images.copyAfter = Date.now() + 1000 * HOUR));
  await put(board, "e.png", RED);
  const said = await call("images.copy", { board });
  expect([said.after, said.images, said.moved, said.mismatches]).toEqual([null, 5, 1, [{ path: expect.stringMatching(/bad\.png$/), why: expect.stringContaining("too slow") }]]);
  failing.mockRestore();
  expect(await call("images.copy", { board })).toMatchObject({ inBoth: 5, moved: 1, mismatches: [] });
  await isTidy(board);
});

it("a board deleted while the owner's command copies leaves nothing in the bucket", async () => {
  quiet();
  leave(false);
  const board = await newBoard();
  await inside(board, (o) => void (o.images.copyAfter = Date.now() + 1000 * HOUR));
  await put(board, "p.png", RED);
  let begun = () => {}, onTheWay = 0;
  const started = new Promise<void>((done) => (begun = done));
  const slow = through("IMAGES", "put", async (real) => { onTheWay++; begun(); await sleep(300); const done = await real(); onTheWay--; return done; });
  await inside(board, async (o) => {
    const walk = o.walkImages("copy", 0).catch(() => {});
    await started;
    await o.destroy();
    // Not later: nobody waits for this object after it is gone.
    expect([onTheWay, await objects(board)]).toEqual([0, []]);
    await walk;
  });
  await sleep(400);
  expect(await objects(board)).toEqual([]);
  slow.mockRestore();
});

it("a board without images in the bucket sets no alarm for them", async () => {
  leave(true);
  const board = await newBoard();
  await call("board.get", {}, { board });
  expect(await inside(board, (o) => o.images.workAt())).toBe(0);
});

it("an image of which SQLite has lost a part comes back from the bucket, and one that is nowhere whole is named", async () => {
  quiet();
  leave(false);
  const board = await newBoard(), noise = png(1000, 900, null), of = (name: string) => `(SELECT id FROM files WHERE path GLOB '*/${name}')`;
  expect(noise.length).toBeGreaterThan(2 * MB);
  for (const name of ["r.png", "s.png", "lost.png"]) { await put(board, name, noise); await copied(board); }
  for (const name of ["r.png", "s.png", "lost.png"]) await sql(board, `DELETE FROM parts WHERE part = 1 AND file = ${of(name)}`);
  await sql(board, `DELETE FROM objects WHERE file = ${of("lost.png")}`);
  expect(Buffer.compare(await read(board, "s.png"), noise)).toBe(0);
  expect(await call("images.copy", { board })).toMatchObject({ images: 3, inBoth: 1, onlyInBucket: 1, mismatches: [{ path: expect.stringMatching(/lost\.png$/), why: expect.stringContaining("cannot be read in SQLite") }] });
  expect(await call("images.back", { board })).toMatchObject({ images: 3, inBoth: 2, onlyInBucket: 0, moved: 1, mismatches: [{ path: expect.stringMatching(/lost\.png$/), why: expect.stringContaining("damaged in SQLite") }] });
  expect(Buffer.compare(await read(board, "r.png"), noise)).toBe(0);
});

it("without its bucket the Worker works from SQLite, and says what is missing", async () => {
  const errors = quiet(), there = env as { IMAGES?: R2Bucket }, { IMAGES } = there;
  leave(true);
  const board = await newBoard();
  delete there.IMAGES;
  try {
    await put(board, "p.png", RED);
    await copied(board);
    expect([await where(board), Buffer.compare(await read(board), RED), errors.mock.calls.join()]).toEqual([[0, 1, 1], 0, expect.stringContaining("tissue-images is not bound as IMAGES: see docs/DEPLOY.md")]);
    expect((await call("images.copy", { board }, { status: 503 })).error).toContain("docs/DEPLOY.md");
    const gone = await newBoard();
    await put(gone, "p.png", RED);
    await call("boards.delete", { board: gone });
    expect(await sql(gone, "SELECT name FROM sqlite_master WHERE name = 'files'")).toEqual([]);
  } finally {
    there.IMAGES = IMAGES;
  }
  await evictDurableObject(stub(board));
  await call("board.get", {}, { board });
  await copied(board);
  expect(await where(board)).toEqual([1, 0, 1]);
});

it("a crash at each step of a copy or a fetch leaves the image whole", async () => {
  leave(true);
  const { board, id } = await onePage(), first = await draw(board, id), restart = async () => { await evictDurableObject(stub(board)); await runDurableObjectAlarm(stub(board)); await copied(board); };
  const [{ file, object }] = await sql(board, "SELECT file, object FROM objects") as [{ file: number; object: string }];
  // While its bytes come from the bucket: half of them are there, under another id.
  await sql(board, "INSERT INTO parts VALUES (?, 0, x'0102')", -file);
  await restart();
  expect(await sql(board, "SELECT * FROM parts WHERE file < 0")).toEqual([]);
  await forgetPictures(board);
  expect((await draw(board, id)).hash).toBe(first.hash);
  // Before the copy; with its key noted and no object; and with the object there but no row.
  for (const step of ["before", "noted", "written"]) {
    await put(board, "p.png", BLUE);
    await put(board, "p.png", RED);
    await copied(board);
    await read(board);
    await inside(board, async (o) => {
      const [{ object }] = o.ctx.storage.sql.exec("SELECT object FROM objects").toArray();
      o.images.copyAfter = Date.now() + 1000 * HOUR;
      o.ctx.storage.transactionSync(() => {
        o.files.write(`/boards/${board}/p.png`, RED, Date.now()); // which notes the key, as before a write
        if (step === "before") o.ctx.storage.sql.exec("DELETE FROM unwanted_files WHERE object = ?", object);
      });
      if (step !== "written") await env.IMAGES.delete(object);
    });
    expect(await where(board), step).toEqual([0, 1, 1]);
    await restart();
    await forgetPictures(board);
    expect([await where(board), (await draw(board, id)).hash], step).toEqual([[1, 0, 1], first.hash]);
    const names = [...(await known(board, "objects")), ...(await known(board, "unwanted_files"))];
    expect((await objects(board)).filter((key) => !names.includes(key)), step).toEqual([]);
  }
  expect(await objects(board)).toContain(object);
});

it("when an image does not come, who needs it is told which one, no wrong picture is kept, and all else goes on", async () => {
  const errors = quiet();
  leave(true);
  const { board, id } = await onePage(), first = await draw(board, id), { url } = await call("share.create", {}, { board }), secret = url.split("/s/")[1];
  const ways: [string, () => Promise<any>, RegExp][] = [
    ["down", async () => { throw new Error("down"); }, /^.*p\.png could not be loaded.*Nothing was changed/],
    ["slow", () => new Promise(() => {}), /p\.png could not be loaded/],
    ["stops", async () => new Response(new ReadableStream({ start: (out) => out.enqueue(RED.slice(0, 9)) })), /p\.png could not be loaded/],
    ["breaks off", async () => new Response(new ReadableStream({ start: (out) => { out.enqueue(RED.slice(0, 9)); out.close(); } })), /p\.png is gone or damaged/],
    ["gone", async () => null, /p\.png is gone or damaged/],
    ["empty", async () => new Response(new Uint8Array(0).buffer), /p\.png is gone or damaged/],
    ["other bytes", async () => new Response(BLUE), /p\.png is gone or damaged/],
    ["too many", async () => new Response(new Uint8Array(9999)), /p\.png is gone or damaged/],
  ];
  for (const [what, work, says] of ways) {
    const failing = through("IMAGES", "get", work);
    await inside(board, (o) => void (o.images.loadAfter = 0));
    await forgetPictures(board);
    Images.limitMs = 200;
    expect(await draw(board, id), what).toMatchObject({ status: 503, text: expect.stringMatching(says) });
    // At once, and for a visitor without the name.
    const visitor = await send(`/render/default/${id}?scale=0.5&board=${secret}`, {}, null);
    expect([visitor.status, await visitor.text()], what).toEqual([503, '{"error":"The picture did not come"}']);
    for (const [op, body] of [["export.pdf", {}], ["file.read", { path: "p.png", encoding: "base64" }], ["artboard.shot", { cardId: id }]] as const) expect((await call(op, body, { board, status: 503 })).error, `${what}, ${op}`).toMatch(says);
    await call("card.add", { kind: "note", text: what }, { board });
    expect((await call("board.get", {}, { board })).cards.length, what).toBeGreaterThan(1);
    expect([(await sql(board, "SELECT * FROM pictures")).length, await sql(board, "SELECT * FROM parts WHERE file < 0")], what).toEqual([0, []]);
    failing.mockRestore();
    Images.limitMs = limitMs;
    await inside(board, (o) => void (o.images.loadAfter = 0));
    expect((await draw(board, id)).hash, what).toBe(first.hash);
  }
  // Lost for good: the way out that the refusal names.
  await env.IMAGES.delete(await objects(board));
  await forgetPictures(board);
  expect((await draw(board, id)).status).toBe(503);
  await put(board, "p.png", RED);
  expect((await draw(board, id)).hash).toBe(first.hash);
  expect(errors).toHaveBeenCalled();
});

it("many at once fetch each image once, a repeated request is done once, and a slow bucket holds up nobody else", async () => {
  leave(true);
  const { board, id } = await onePage(), first = await draw(board, id), gate = { open: false };
  await call("card.add", { kind: "image", image: "p.png" }, { board, id: "warm-request-1" });
  await copied(board);
  await forgetPictures(board);
  const gets = through("IMAGES", "get", async (real) => { while (!gate.open) await sleep(5); return real(); });
  const all = Promise.all([draw(board, id), draw(board, id), read(board), call("artboard.shot", { cardId: id }, { board })]);
  const twice = Promise.all([1, 2].map(() => call("card.add", { kind: "image", image: "p.png" }, { board, id: "same-request-1" })));
  await sleep(100);
  await call("card.add", { kind: "note", text: "meanwhile" }, { board });
  gate.open = true;
  const [one, two, bytes] = await all, [x, y] = await twice;
  expect([one.hash, two.hash, Buffer.compare(bytes, RED), x.id]).toEqual([first.hash, first.hash, 0, y.id]);
  expect(gets.mock.calls.length).toBeLessThanOrEqual(2); // the second for who came after the first was dropped again
  const { cards } = await call("board.get", {}, { board });
  expect(cards.filter((c: any) => c.kind === "image")).toHaveLength(2);
  await isTidy(board);
});

it("a page that comes smaller than asked gets no smaller still when an image has to come from the bucket first", async () => {
  const { board, id } = await onePage();
  // As after a request that was ended before it had a picture at that scale.
  const key = `fits:${createHash("sha256").update(JSON.stringify(["default", id])).digest("hex")}`;
  await inside(board, (o) => { o.closeEngine(); o.ctx.storage.sql.exec("DELETE FROM parts WHERE file IN (SELECT file FROM objects)"); o.ctx.storage.kv.put(key, { scale: 1.5, revision: null, build: BUILD }); });
  const r = await send(`/render/default/${id}?scale=2&board=${board}`);
  expect([r.status, r.headers.get("x-canvas-scale")]).toEqual([200, "1.5"]);
});

it("a large file whose bytes are gone when it is sent is not held for ever", async () => {
  const board = await newBoard();
  await put(board, "p.png", new Uint8Array(5 * MB).fill(7));
  await copied(board);
  await inside(board, async (o) => {
    const { response } = await o.run({ op: "file.read", project: null, agent: null }, new TextEncoder().encode(JSON.stringify({ path: "p.png", encoding: "base64" })));
    o.ctx.storage.sql.exec("DELETE FROM parts WHERE file IN (SELECT file FROM objects)");
    await expect(response.arrayBuffer()).rejects.toThrow("only in the bucket");
    expect([...o.images.held]).toEqual([]);
  });
  expect((await read(board)).length).toBe(5 * MB);
});

it("files of 20 MB go there and back", async () => {
  leave(true);
  const board = await newBoard(), bytes = new Uint8Array(20 * MB);
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  for (const name of ["1.png", "2.png", "3.png"]) await put(board, name, bytes);
  await copied(board);
  expect(await where(board)).toEqual([3, 0, 3]);
  const hash = await sha(bytes);
  for (const got of await Promise.all(["1.png", "2.png", "3.png"].map((name) => read(board, name)))) expect(await sha(new Uint8Array(got))).toBe(hash);
  await isTidy(board);
});

it("SQLite keeps what was used last, up to the limit and for a day", async () => {
  leave(true);
  Images.mostBytes = 2.5 * MB;
  const board = await newBoard(), here = async () => (await sql<{ path: string }>(board, "SELECT path FROM files WHERE path GLOB '*.png' AND id IN (SELECT file FROM parts) ORDER BY path")).map((r) => r.path.split("/").at(-1)), at = (name: string, ago: number) => sql(board, "UPDATE objects SET used = ? WHERE file = (SELECT id FROM files WHERE path GLOB ?)", Date.now() - ago, `*/${name}`);
  for (const name of ["a.png", "b.png", "c.png"]) { await put(board, name, new Uint8Array(MB).fill(1)); await copied(board); await sleep(5); }
  expect(await here()).toEqual(["b.png", "c.png"]);
  await at("b.png", 3 * HOUR);
  await read(board, "b.png"); // used again
  await at("c.png", 2 * HOUR);
  await read(board, "a.png");
  expect(await here()).toEqual(["a.png", "b.png"]);
  // The alarm is set for the oldest, also by an object that has just started.
  await at("a.png", 25 * HOUR);
  await evictDurableObject(stub(board));
  await call("board.get", {}, { board });
  expect(await inside(board, (o) => o.ctx.storage.getAlarm())).toBeLessThan(Date.now() + 5000);
  await runDurableObjectAlarm(stub(board));
  expect(await here()).toEqual(["b.png"]);
  expect(await inside(board, (o) => o.images.workAt())).toBeGreaterThan(Date.now() + 23 * HOUR);
  // An operation that needs more than the limit gets it.
  await put(board, "all.html", page("<img src=a.png><img src=b.png><img src=c.png>"));
  expect((await draw(board, await idOf(board, "all.html"))).status).toBe(200);
  expect((await here()).length).toBe(2);
});

it("a board that is deleted leaves no object, whatever was going on", async () => {
  quiet();
  leave(true);
  const index = env.INDEX.getByName("index"), gone = async (board: string) => expect(await objects(board)).toEqual([]);
  const one = await onePage();
  await put(one.board, "p.png", BLUE);
  await copied(one.board);
  expect(await objects(one.board)).toHaveLength(2);
  await call("boards.delete", { board: one.board });
  await gone(one.board);
  // The bucket deletes nothing at first.
  const two = await onePage(), deletes = through("IMAGES", "delete", async () => { throw new Error("down"); });
  await call("boards.delete", { board: two.board });
  expect(await objects(two.board)).toHaveLength(1);
  deletes.mockRestore();
  await evictDurableObject(stub(two.board));
  await runDurableObjectAlarm(index);
  await gone(two.board);
  // While a command of the owner's works on it.
  const four = await onePage(), slow = through("IMAGES", "get", async (real) => { await sleep(100); return real(); });
  const walked = inside(four.board, (o) => o.walkImages("copy", 0).then(() => "answered", String));
  await sleep(30);
  await call("boards.delete", { board: four.board });
  expect(await walked).toBe("answered");
  slow.mockRestore();
  await gone(four.board);
  // In the middle of a copy, and of a fetch; and one whose object arrives when the board has long gone.
  for (const method of ["put", "get"] as const) {
    const { board, id } = await onePage(), gate = { open: false }, slow = through("IMAGES", method, async (real) => { while (!gate.open) await sleep(5); return real(); });
    await forgetPictures(board);
    const asked = method === "put" ? put(board, "late.png", BLUE) : draw(board, id);
    await sleep(50);
    const deleted = call("boards.delete", { board });
    await sleep(50);
    gate.open = true;
    await deleted;
    if (method === "get") expect((await asked as { status: number }).status).toBe(410);
    slow.mockRestore();
    await gone(board);
  }
  Images.limitMs = 1000;
  const three = await onePage(), gate = { open: false }, late = through("IMAGES", "put", async (real) => { while (!gate.open) await sleep(5); return real(); });
  await put(three.board, "late.png", BLUE);
  while (late.mock.calls.length === 0) await sleep(5);
  await call("boards.delete", { board: three.board });
  await gone(three.board);
  gate.open = true;
  await expect.poll(async () => [late.mock.settledResults.length, await objects(three.board)]).toEqual([1, []]);
});

/** As a board is that the version of 27 December 2026 made: everything of the images is taken away. */
const older = async (board: string) => {
  await inside(board, ({ ctx: { storage } }) => {
    for (const { type, name } of storage.sql.exec("SELECT type, name FROM sqlite_master WHERE name GLOB 'image_*' OR name IN ('objects', 'uncopied', 'unwanted_files') ORDER BY type = 'table'").toArray()) storage.sql.exec(`DROP ${type} IF EXISTS "${name}"`);
    storage.sql.exec("DELETE FROM _sql_schema_migrations WHERE id >= 3");
  });
  await evictDurableObject(stub(board));
};

it("a board from before gets its images copied, keeps its saved pictures, and an older version of the Worker in between is no harm", async () => {
  leave(false);
  const { board, id } = await onePage(), first = await draw(board, id);
  await env.IMAGES.delete(await objects(board));
  const { n } = (await sql(board, "SELECT COUNT(*) AS n FROM pictures"))[0];
  await older(board);
  expect((await draw(board, id)).hash).toBe(first.hash);
  await call("board.get", {}, { board });
  await copied(board);
  expect([await where(board), (await sql(board, "SELECT COUNT(*) AS n FROM pictures"))[0].n]).toEqual([[1, 1, 1], n]);
  // The older code writes with these statements and knows of nothing else.
  const [red] = await known(board, "objects");
  await sql(board, "DELETE FROM parts WHERE file = (SELECT id FROM files WHERE path GLOB '*/p.png')");
  await sql(board, "UPDATE files SET size = ?, changed = ? WHERE path GLOB '*/p.png'", BLUE.length, Date.now());
  await sql(board, "INSERT INTO parts (file, part, data) SELECT id, 0, ? FROM files WHERE path GLOB '*/p.png'", BLUE.buffer);
  await evictDurableObject(stub(board));
  await call("board.get", {}, { board });
  await copied(board);
  expect([await where(board), await known(board, "unwanted_files"), Buffer.compare(await read(board), BLUE)]).toEqual([[1, 1, 1], [red], 0]);
  await isTidy(board);
});

it("the owner's commands copy, compare, repair and bring back, and say what they cannot", async () => {
  quiet();
  leave(false);
  const board = await newBoard(), walk = async (what: "copy" | "back") => {
    const sum = { images: 0, bytes: 0, inBoth: 0, onlyInBucket: 0, moved: 0, movedBytes: 0, mismatches: [] as any[], strays: 0 };
    for (let after: number | null = 0; after !== null; ) {
      const step: any = await call(`images.${what}`, { board, after });
      for (const key of ["images", "bytes", "inBoth", "onlyInBucket", "moved", "movedBytes", "strays"] as const) sum[key] += step[key];
      sum.mismatches.push(...step.mismatches);
      ({ after } = step);
    }
    return sum;
  };
  await put(board, "v.svg", "<svg/>");
  for (const name of ["a.png", "b.png", "c.png"]) await put(board, name, RED);
  await copied(board);
  const size = RED.length, fine = { images: 3, bytes: 3 * size, inBoth: 3, onlyInBucket: 0, moved: 0, movedBytes: 0, mismatches: [], strays: 0 };
  expect(await walk("copy")).toEqual(fine);
  await env.IMAGES.delete(await objects(board));
  await older(board);
  await inside(board, (o) => void (o.images.copyAfter = Date.now() + 1000 * HOUR));
  expect(await walk("copy")).toEqual({ ...fine, moved: 3, movedBytes: 3 * size });
  await inside(board, (o) => void (o.images.copyAfter = 0));
  // One damaged in the bucket, one gone, one damaged in SQLite, and an object that nobody knows.
  const key = async (name: string) => (await sql(board, "SELECT object FROM objects JOIN files ON id = file WHERE path GLOB ?", `*/${name}`))[0].object as string;
  await env.IMAGES.put(await key("a.png"), BLUE);
  await env.IMAGES.delete(await key("b.png"));
  await sql(board, "UPDATE parts SET data = x'00' WHERE file = (SELECT id FROM files WHERE path GLOB '*/c.png')");
  await env.IMAGES.put(`${stub(board).id}/stray`, "x");
  const found = await walk("copy");
  expect(found).toMatchObject({ images: 3, moved: 2, strays: 1 });
  expect(found.mismatches.map((m) => [m.path.split("/").at(-1), m.why])).toEqual([["a.png", expect.stringContaining("copied again")], ["b.png", expect.stringContaining("copied again")], ["c.png", expect.stringContaining("SQLite has other bytes")]]);
  await put(board, "c.png", RED);
  await copied(board);
  expect(await walk("copy")).toEqual(fine);
  // Out of SQLite, and back before an older version comes.
  leave(true);
  await evictDurableObject(stub(board));
  await call("board.get", {}, { board });
  await runDurableObjectAlarm(stub(board));
  expect([await where(board), await walk("copy")]).toEqual([[3, 0, 3], { ...fine, inBoth: 0, onlyInBucket: 3 }]);
  expect((await call("images.back", { board }, { status: 409 })).error).toContain("IMAGES_LEAVE_SQLITE");
  leave(false);
  await evictDurableObject(stub(board));
  const down = through("IMAGES", "get", async () => { throw new Error("down"); });
  expect((await call("images.back", { board }, { status: 503 })).error).toMatch(/down.*a\.png/);
  expect((await walk("copy")).mismatches.map((m) => m.why)).toEqual(Array(3).fill(expect.stringContaining("down")));
  down.mockRestore();
  await inside(board, (o) => void (o.images.loadAfter = 0));
  await env.IMAGES.delete(await key("b.png"));
  expect(await walk("back")).toMatchObject({ images: 3, inBoth: 2, onlyInBucket: 1, moved: 2, movedBytes: 2 * size, mismatches: [{ why: expect.stringContaining("b.png is gone or damaged") }] });
  expect(await walk("copy")).toMatchObject({ inBoth: 2, onlyInBucket: 1, mismatches: [{ why: "it is gone or damaged in the bucket, and SQLite does not have it" }] });
  await put(board, "b.png", RED);
  await copied(board);
  expect(await walk("back")).toEqual(fine);
  await evictDurableObject(stub(board));
  expect(Buffer.compare(await read(board, "a.png"), RED)).toBe(0);
  // What boards that are not there any more have left.
  await env.IMAGES.put("nobody/x", "x");
  const { noBoard } = await call("images.copy", {});
  expect([noBoard.includes("nobody/"), noBoard.includes(`${stub(board).id}/`)]).toEqual([true, false]);
  await env.IMAGES.delete("nobody/x");
  for (const body of [{ board, after: -1 }, { board, after: "x" }]) await call("images.copy", body, { status: 400 });
  expect((await send("/api/images.copy", { method: "POST", body: JSON.stringify({ board }) }, null)).status).toBe(401);
  // All that is left is known. Some was deleted above, behind the board's back.
  const names = [...(await known(board, "objects")), ...(await known(board, "unwanted_files"))];
  expect((await objects(board)).filter((key) => !names.includes(key))).toEqual([]);
});

it("the switch can be on for single boards", async () => {
  const one = await newBoard(), two = await newBoard();
  Images.mostBytes = 0;
  (env as { IMAGES_LEAVE_SQLITE: string }).IMAGES_LEAVE_SQLITE = `x, ${one}`;
  for (const board of [one, two]) {
    await put(board, "p.png", RED);
    await copied(board);
  }
  expect([await where(one), await where(two)]).toEqual([[1, 0, 1], [1, 1, 1]]);
});
