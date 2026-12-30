// The real wasm in gen/ (npm run test:real): what the stand-in cannot say.
import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { Board, opened } from "../src/board";
import { call, newBoard, Page, send, stub } from "./helpers";
import { inside } from "./pages";

const digest = async (r: Response) => {
  if (r.status !== 200) throw new Error(`${r.status} ${await r.text()}`);
  return Buffer.from(await crypto.subtle.digest("SHA-256", await r.arrayBuffer())).toString("hex");
};

afterEach(() => void vi.restoreAllMocks());
/** As if the boards of the other tests were gone: none counts as open, and no alarm opens one in the middle of this test. */
const noOthers = () => { opened.clear(); vi.spyOn(Board.prototype, "alarm").mockResolvedValue(); };

/** So that the next ones are drawn. */
const forgetPictures = (board: string) => runInDurableObject(stub(board), (_, { storage }) => void storage.sql.exec("DELETE FROM pictures"));

it("a board made, drawn and changed is the same after the object left memory", async () => {
  const board = await newBoard(), as = { board, agent: "ada" }, page = await Page.open(board);
  expect((await page.take(3)).map((e) => e.type)).toEqual(["board", "presence", "selection"]);
  const card = await call("artboard.create", { path: "01.html", title: "One", viewport: "slide", body: "<h1>Hello</h1><p>World</p>" }, as);
  await call("card.add", { kind: "note", text: "a note for @bo", x: 10, y: 10 }, as);
  await call("agent.claim", { targetId: card.code, ttlSeconds: 600 }, as);
  await call("selection.set", { cardIds: [card.id] }, as);
  await call("agent.broadcast", { text: "hi" }, as);
  const look = async () => ({
    // Without an agent's name nobody's `last seen` moves.
    board: await call("board.get", {}, { board }), agents: await call("agents.list", {}, { board }), selection: await call("selection.get", { shot: false }, { board }),
    events: await call("events.wait", { since: 0, seconds: 0 }, { board }), picture: await digest(await send(`/render/default/${card.id}?scale=1&board=${board}`)),
  });
  const before = await look();
  expect(before.board.cards.length).toBe(2);
  await evictDurableObject(stub(board));
  expect(await look()).toEqual(before);
  await runDurableObjectAlarm(stub(board));
  expect(await look()).toEqual(before);
  expect((await call("mention.wait", { seconds: 5 }, { board, agent: "bo" })).mentions.length).toBe(1);
  await page.close();
});

it("goes on drawing after more pictures than one instance can make", async () => {
  const board = await newBoard(), ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push((await call("artboard.create", { path: `p${i}.html`, title: `P${i}`, viewport: "slide", body: `<h1>${i}</h1>` }, { board })).id);
  // With 12 pages none is in the cache when its turn comes again. Without a new instance picture 1006 failed (engine/wasm/ABI.md, nw_boxes_made).
  for (let n = 0; n < 1100; n += 12) {
    await forgetPictures(board);
    const all = await Promise.all(ids.map(async (id) => { const r = await send(`/render/default/${id}?scale=0.5&board=${board}`); await r.arrayBuffer(); return r.status; }));
    expect(all).toEqual(ids.map(() => 200));
  }
}); // about 1100 drawings, each saved with its preview

it("an uploaded page becomes a card, and a repeated request one card", async () => {
  const board = await newBoard();
  expect((await send(`/files/default/deck/up.html?board=${board}`, { method: "PUT", body: "<!doctype html><h1>Up</h1>" })).status).toBe(200);
  expect((await call("board.get", {}, { board })).cards.length).toBe(1);
  for (let i = 0; i < 2; i++) await call("card.add", { kind: "note", text: "once" }, { board, id: "real-request-1" });
  expect((await call("board.get", {}, { board })).cards.length).toBe(2);
});

it("a changed stylesheet reaches open pages, in the board's own folder and in a project", async () => {
  for (const project of ["default", "deck"]) {
    const board = await newBoard();
    const put = async (path: string, body: string) => expect((await send(`/files/${project}/${path}?board=${board}`, { method: "PUT", body })).status).toBe(200);
    await call("projects.create", { name: "deck" }, { board });
    await put("look.css", "h1 { color: red }");
    await put("a.html", "<!doctype html><link rel=stylesheet href=look.css><h1>Hello</h1>");
    await put("plain.html", "<!doctype html><h1>Hello</h1>");
    for (const path of ["a.html", "plain.html"]) await call("artboard.open", { path }, { board, project });
    const cards = (await call("board.get", {}, { board, project })).cards as { id: string; htmlPath: string; revision: string }[];
    const a = cards.find((c) => c.htmlPath.endsWith("/a.html"))!, plain = cards.find((c) => c.htmlPath.endsWith("/plain.html"))!;
    const get = (card: { id: string; revision: string }, tag = "") => send(`/render/${project}/${card.id}?scale=1&rev=${card.revision}&board=${board}`, { headers: tag ? { "if-none-match": tag } : {} });
    expect((await get(plain)).headers.get("cache-control")).toBe("private, no-cache");
    let last = await get(a);
    for (const how of ["upload", "file.write"]) {
      const tag = last.headers.get("etag")!, before = await digest(last);
      expect(last.headers.get("cache-control")).toBe("private, no-cache");
      expect((await get(a, tag)).status).toBe(304);
      const { next } = await call("events.wait", { since: 0, seconds: 0 }, { board, project });
      const css = `h1 { color: ${how === "upload" ? "green" : "blue"} }`;
      if (how === "upload") await put("look.css", css);
      else await call("file.write", { path: "look.css", content: css }, { board, project });
      const { events } = await call("events.wait", { since: next, types: ["artboard_reloaded"], seconds: 0 }, { board, project });
      expect(events.map((e: { card_id: string }) => e.card_id), `${project}, ${how}`).toEqual([a.id]);
      last = await get(a, tag);
      expect(last.status).toBe(200);
      expect(last.headers.get("etag")).not.toBe(tag);
      const now = await get(a);
      expect(await digest(now)).not.toBe(before);
    }
    await last.body?.cancel();
  }
});

it("an agent that goes to another board is off the old one, and so are its claims", async () => {
  const from = await newBoard(), to = await newBoard();
  const card = await call("card.add", { kind: "note", text: "x" }, { board: from, agent: "ada" });
  await call("agent.claim", { targetId: card.id }, { board: from, agent: "ada" });
  await call("board.use", { board: to }, { board: from, agent: "ada" });
  const left = await call("agents.list", {}, { board: from });
  expect([left.agents, left.claims]).toEqual([[], []]);
  expect((await call("agents.list", {}, { board: to })).agents.map((a: { name: string }) => a.name)).toEqual(["ada"]);
});

it("an agent that goes on waiting is announced once", async () => {
  const board = await newBoard(), wait = call("mention.wait", { seconds: 20 }, { board, agent: "bo" });
  await scheduler.wait(500);
  await call("card.add", { kind: "note", text: "not for anybody" }, { board });
  await scheduler.wait(500);
  await call("card.add", { kind: "note", text: "for @bo" }, { board });
  expect((await wait).mentions.length).toBe(1);
  const { events } = await call("events.wait", { since: 0, types: ["presence"], seconds: 0 }, { board });
  expect(events.length).toBe(1);
});

it("takes a file of exactly 20 MB, and not one byte more", async () => {
  const board = await newBoard(), bytes = new Uint8Array(20 * 1024 * 1024).fill(7);
  const put = (body: Uint8Array<ArrayBuffer>) => send(`/files/deck/big.png?board=${board}`, { method: "PUT", body });
  const r = await put(bytes);
  expect([r.status, await r.json()]).toEqual([200, { bytes: bytes.length, path: "big.png", revision: Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex") }]);
  expect((await put(new Uint8Array(bytes.length + 1))).status).toBe(413);
  const small = await call("file.write", { path: "a.txt", content: "x" }, { board, project: "deck" });
  expect(Object.keys(small).sort()).toEqual(["bytes", "path", "revision"]);
});

it("stays small through 50 mixed operations", async () => {
  const board = await newBoard(), as = { board, agent: "ada" }, sizes: number[] = [];
  const page = (n: number) => call("artboard.create", { path: `${n}.html`, viewport: "slide", body: `<h1 class="t">Page ${n}</h1>` }, as);
  const { id } = await page(0);
  for (let i = 1; i <= 50; i++) {
    if (i % 10 === 0) await page(i);
    else if (i % 10 === 5) await call("export.pdf", {}, as);
    else if (i % 5 === 1) await call("artboard.patch", { cardId: id, selector: "h1", text: `Now ${i}` }, as);
    else if (i % 5 === 2) await digest(await send(`/render/default/${id}?scale=1&board=${board}`));
    else if (i % 5 === 3) await call("card.add", { kind: "note", text: `note ${i}`, x: i * 10, y: 0 }, as);
    else await call("artboard.shot", { cardId: id, scale: 2 }, as);
    // Nothing when it was dropped after the call for being large.
    await runInDurableObject(stub(board), (o) => void sizes.push(((o as any).engine?.memoryBytes ?? 0) / 1048576));
  }
  console.log(`memory after 1, 10, 25 and 50 operations: ${[0, 9, 24, 49].map((i) => sizes[i]!.toFixed(1)).join(", ")} MB; dropped ${sizes.filter((s) => s === 0).length} times`);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(64);
});

it("draws 60 times without its memory growing out of bounds", async () => {
  const board = await newBoard();
  const { id } = await call("artboard.create", { path: "a.html", viewport: "slide", body: "<h1>Hello</h1>" }, { board });
  let most = 0;
  for (let i = 0; i < 60; i++) {
    await forgetPictures(board);
    await digest(await send(`/render/default/${id}?scale=${1 + (i % 4) / 4}&board=${board}`));
    await runInDurableObject(stub(board), (o) => void (most = Math.max(most, (o as any).engine?.memoryBytes ?? 0)));
  }
  console.log(`largest memory between calls: ${(most / 1048576).toFixed(1)} MB`);
  expect(most).toBeLessThanOrEqual(64 * 1024 * 1024);
});

/** Every operation that matters when a board is in trouble. */
const isUsable = async (board: string, what: string) => {
  const seen = [];
  for (const [op, body] of [["board.get", {}], ["agent.release", {}], ["card.add", { kind: "note", text: "z" }]] as const) seen.push((await send(`/api/${op}?board=${board}`, { method: "POST", body: JSON.stringify(body), headers: { "x-canvas-agent": "ada" } })).status);
  expect(seen, what).toEqual([200, 200, 200]);
};
const refusal = async (op: string, body: object, board: string, agent = "bot") => {
  const r = await send(`/api/${op}?board=${board}`, { method: "POST", body: JSON.stringify(body), headers: { "x-canvas-agent": agent } });
  return r.status === 200 ? (await r.body?.cancel(), null) : `${r.status} ${await r.text()}`;
};

it("claims with long notes never lock a board", async () => {
  const board = await newBoard();
  await call("card.add", { kind: "note", text: "precious" }, { board });
  expect(await refusal("agent.claim", { targetId: "c", note: "n".repeat(1e5), ttlSeconds: 60 }, board)).toContain("413");
  let n = 0, no: string | null = null;
  while (n < 200 && !no) if (!(no = await refusal("agent.claim", { targetId: `c${n}`, note: "n".repeat(6e4), ttlSeconds: 3600 }, board))) n++;
  expect(n).toBeGreaterThan(10);
  expect(no).toMatch(/^413 .*agent_release/);
  await isUsable(board, "when full");
  await evictDurableObject(stub(board));
  await isUsable(board, "after a restart");
  // The way out that the refusal names.
  expect((await call("agent.release", {}, { board, agent: "bot" })).released).toBe(n);
  expect(await refusal("agent.claim", { targetId: "c", note: "n".repeat(6e4) }, board)).toBe(null);
});

it("a board that was locked by its saved claims opens again, with its cards", async () => {
  for (const notes of [50, 90]) { // too large to work with, too large to try
    const board = await newBoard();
    await call("card.add", { kind: "note", text: "precious" }, { board, agent: "ada" });
    const page = await Page.open(board), id = (await page.take(3))[0]!.id;
    await page.close();
    await runInDurableObject(stub(board), (o) => {
      const hub = JSON.parse((o as any).hub), one = hub.hubs[0];
      one.claims = Array.from({ length: notes }, (_, i) => ({ targetId: `c${i}`, agent: "bot", note: "n".repeat(1e5), expiresAtMs: Date.now() + 3e6 }));
      one.events.push({ seq: ++one.seq, event: null });
      (o as any).files.write("/kept/hub.json", new TextEncoder().encode(JSON.stringify(hub)), Date.now());
    });
    await evictDurableObject(stub(board));
    await isUsable(board, `${notes} notes`);
    expect((await call("board.get", {}, { board })).cards.map((c: { text: string }) => c.text)).toEqual(["precious", "z"]);
    const again = await Page.open(board, id);
    expect((await again.next())!.id).toBeGreaterThan(id);
    await again.close();
    await evictDurableObject(stub(board));
    await isUsable(board, `${notes} notes, later`);
  }
});

it("a board opens with its cards when its saved hub is damaged, also when that did not have the last moves", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const hub of ["{", '{"hubs":{}}', "null"]) for (const moved of [false, true]) {
    const board = await newBoard();
    await call("card.add", { kind: "note", text: "precious" }, { board });
    await runInDurableObject(stub(board), (o, { storage }) => {
      (o as any).files.write("/kept/hub.json", new TextEncoder().encode(hub), Date.now());
      if (moved) storage.kv.put("moved", true);
    });
    await evictDurableObject(stub(board));
    expect((await call("board.get", {}, { board })).cards.map((c: { text: string }) => c.text), `${hub}, ${moved}`).toEqual(["precious"]);
  }
});

it("what the hub keeps stays small, however much is said in however many projects", async () => {
  const board = await newBoard(), text = "\u{1F600}".repeat(1000), sizes: number[] = [];
  for (const project of ["p0", "p1", "p2"]) {
    await call("projects.create", { name: project }, { board });
    for (let i = 0; i < 640; i += 16) await Promise.all(Array.from({ length: 16 }, () => call("agent.broadcast", { text }, { board, project, agent: "ada" })));
    sizes.push(await runInDurableObject(stub(board), (o) => new TextEncoder().encode((o as any).hub).length));
  }
  const started = Date.now();
  await call("agents.list", {}, { board, project: "p0" });
  console.log(`hub after 1, 2 and 3 projects of 640 long messages: ${sizes.map((s) => (s / 1048576).toFixed(1)).join(", ")} MB; then agents.list took ${Date.now() - started} ms`);
  expect(Math.max(...sizes)).toBeLessThan(2.3 * 1024 * 1024);
  // Newest first to stay, and who missed too much is told so.
  const { events, next } = await call("events.wait", { since: 0, seconds: 0, types: ["broadcast"] }, { board, project: "p2" });
  expect(events.length).toBeGreaterThan(50);
  expect(next).toBeGreaterThanOrEqual(640);
  await evictDurableObject(stub(board));
  expect((await call("events.wait", { since: 0, seconds: 0, types: ["broadcast"] }, { board, project: "p2" })).events.length).toBe(events.length);
});

it("projects that were only asked for leave nothing behind", async () => {
  const board = await newBoard();
  await call("board.get", {}, { board });
  const before = await runInDurableObject(stub(board), (o) => (o as any).hub as string);
  for (let i = 0; i < 300; i++) await call("agents.list", {}, { board, project: `p${i}` });
  expect(await runInDurableObject(stub(board), (o) => (o as any).hub as string)).toBe(before);
});

it("a board with too much text says so, and goes on", async () => {
  const board = await newBoard(), text = "n".repeat(1e5), ids: string[] = [];
  let no: string | null = null;
  while (ids.length < 200 && !no) {
    const r = await send(`/api/card.add?board=${board}`, { method: "POST", body: JSON.stringify({ kind: "note", text }) });
    if (r.status === 200) ids.push((await r.json<{ id: string }>()).id);
    else no = `${r.status} ${await r.text()}`;
  }
  console.log(`${ids.length} notes of 100 KB, then ${no}`);
  expect(no).toMatch(/^413 .*Delete cards/);
  for (let i = 0; i < 1100; i += 10) await Promise.all(Array.from({ length: 10 }, () => call("agent.broadcast", { text: "x".repeat(1000) }, { board, agent: "ada" })));
  for (const when of ["full", "after a restart"]) {
    await isUsable(board, when);
    const page = await Page.open(board);
    expect((await page.take(3)).map((e) => e.type)).toEqual(["board", "presence", "selection"]);
    await page.close();
    expect(await refusal("card.add", { kind: "note", text }, board)).toMatch(/^413/);
    await evictDurableObject(stub(board));
  }
  for (const id of ids.slice(0, 3)) await call("card.delete", { id }, { board });
  expect(await refusal("card.add", { kind: "note", text }, board)).toBe(null);
});

it("reads back every size of file it takes", async () => {
  const board = await newBoard(), bytes = new Uint8Array(20 * 1024 * 1024);
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  for (const mb of [1, 4, 8, 12, 14, 20]) {
    const body = bytes.subarray(0, mb * 1024 * 1024);
    const { revision } = await (await send(`/files/default/p.png?board=${board}`, { method: "PUT", body })).json<{ revision: string }>();
    const got = await call("file.read", { path: "p.png", encoding: "base64" }, { board, agent: "ada" });
    expect({ ...got, content: 0 }, `${mb} MB`).toEqual({ path: "p.png", encoding: "base64", bytes: body.length, revision, content: 0 });
    expect(Buffer.from(got.content, "base64").equals(body), `${mb} MB`).toBe(true);
  }
});

it("a page nested too deeply is named, also in the PDF of the whole board", async () => {
  for (const depth of [5000, 20000]) {
    const board = await newBoard();
    const put = async (name: string, body: string) => expect((await send(`/files/default/${name}?board=${board}`, { method: "PUT", body: `<!doctype html><body>${body}` })).status).toBe(200);
    await put("a.html", "<p>good</p>");
    await put("z.html", "<p>good</p>");
    const pdf = () => send(`/export/default/a.pdf?board=${board}`);
    await digest(await pdf());
    await put("deep.html", `${"<div>".repeat(depth)}x`);
    const r = await pdf(), said = await r.text();
    expect([r.status, said], `${depth} deep`).toEqual([500, expect.stringContaining("It had come to deep.html:")]);
    await isUsable(board, "after it");
  }
});

it("a page too large for scale 2 is drawn smaller for the board, and refused for an agent that asks for scale 2", async () => {
  const board = await newBoard();
  for (const [w, h, most] of [[1440, 4760, 1], [1600, 1500, 1.5], [1280, 2300, 1.5]] as const) {
    const name = `tall-${h}.html`;
    expect((await send(`/files/default/${name}?board=${board}`, { method: "PUT", body: `<!doctype html><meta name="viewport" content="width=${w}, height=${h}"><h1>Tall</h1>` })).status).toBe(200);
    const { id } = await call("artboard.open", { path: name }, { board });
    for (const visit of ["first", "second"]) {
      const r = await send(`/render/default/${id}?scale=2&board=${board}`), bytes = await r.arrayBuffer();
      expect([r.status, r.headers.get("x-canvas-scale")], `${name}, ${visit}`).toEqual([200, String(most)]);
      expect(new DataView(bytes).getUint32(16)).toBe(w * most);
    }
    expect(await refusal("artboard.shot", { cardId: id, scale: 2 }, board)).toMatch(/^400 .*million pixels is too large here/);
  }
});

it("a page with a blur as large as itself is drawn as large as asked, also for an agent", async () => {
  // The blur's layer is the page and 3 sigma around it, 2090 x 3490 at scale 2 or 28 MB. Before patches 25 and 26 the filter made four more pictures of about that size.
  const blurred = (sigma: number) => `<!doctype html><meta name="viewport" content="width=900, height=1600"><style>*{margin:0}body{background:#246}</style>
    <svg width="900" height="1600" viewBox="0 0 900 1600"><filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${sigma}"/></filter>
    <g fill="#fff" filter="url(#soft)"><circle cx="60" cy="90" r="50"/><circle cx="840" cy="1500" r="50"/></g></svg><p id="small" style="position:absolute;left:400px;top:700px;width:100px;height:100px;background:#fc0"></p>`;
  const board = await newBoard(), put = async (body: string) => expect((await send(`/files/default/haze.html?board=${board}`, { method: "PUT", body })).status).toBe(200);
  await put(blurred(24));
  const { id } = await call("artboard.open", { path: "haze.html" }, { board });
  const draw = async (scale: number) => {
    const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`);
    const bytes = await r.arrayBuffer();
    if (r.status !== 200) throw new Error(`${r.status} ${new TextDecoder().decode(bytes)}`);
    return { drawn: r.headers.get("x-canvas-scale"), width: new DataView(bytes).getUint32(16) }; // of the PNG
  };
  expect(await draw(2)).toEqual({ drawn: null, width: 1800 });
  expect(await draw(1)).toEqual({ drawn: null, width: 900 });
  expect((await call("artboard.shot", { cardId: id, scale: 2 }, { board })).width).toBe(1800);
  expect((await call("artboard.shot", { cardId: id, scale: 2, selector: "#small" }, { board })).width).toBe(200);
  await isUsable(board, "after it");
  await put("<!doctype html><meta name=viewport content='width=900, height=1600'><h1>No blur</h1>");
  expect(await draw(2)).toEqual({ drawn: null, width: 1800 });
});

it("on a lone board one memory serves one instance after another, and each draws as in a new one", async () => {
  const { Instance } = WebAssembly, used = new Set<unknown>();
  let made = 0;
  WebAssembly.Instance = class extends Instance {
    constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
      super(module, imports);
      made++;
      used.add(this.exports.memory);
    }
  };
  try {
    const pages = {
      // At scale 2 there is no memory for the first in one go, so instances stop in the middle of their work, and it is drawn in strips.
      "heavy.html": '<!doctype html><style>*{margin:0}body{background:#fff}div{position:absolute;inset:0}</style><div style="opacity:.9;mix-blend-mode:multiply"><div style="opacity:.8;isolation:isolate"><div style="background:radial-gradient(circle at 30% 30%,#f80a,#08f6);filter:blur(10px)"></div><div style="background:#0f02;filter:blur(8px)">Words</div></div></div>',
      "plain.html": "<!doctype html><h1>Plain</h1><p style='opacity:.5;filter:blur(3px)'>and a little soft</p>",
    };
    const first: Record<string, string> = {};
    noOthers();
    for (let round = 0; round < 3; round++) {
      const board = await newBoard();
      for (const [path, body] of Object.entries(pages)) {
        const { id } = await call("artboard.create", { path, viewport: [900, 1600], html: body }, { board });
        for (const scale of [2, 0.5]) {
          const now = await digest(await send(`/render/default/${id}?scale=${scale}&board=${board}`));
          expect(now, `${path} at ${scale}, round ${round}`).toBe((first[`${path} ${scale}`] ??= now));
        }
      }
      await inside(board, (o) => o.closeEngine());
    }
    console.log(`${made} instances in ${used.size} memories`);
    expect(made).toBeGreaterThan(6);
    expect(used.size).toBe(1);
  } finally {
    WebAssembly.Instance = Instance;
  }
});

it("a lone board stays in the large memory of a drawing, and leaves it when another opens", async () => {
  const MB = 1024 * 1024, memory = (board: string) => inside<WebAssembly.Memory | undefined>(board, (o) => o.engine?.wasm.memory);
  // The blur alone fits into 40 MB since patches 25 and 26; each group around it takes the page's 23 MB more.
  const heavy = '<!doctype html><style>*{margin:0}body{background:#fff}div{position:absolute;inset:0;mix-blend-mode:multiply}</style><div><p>1</p><div><p>2</p><svg width="900" height="1600"><filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="16"/></filter><circle cx="450" cy="800" r="400" filter="url(#soft)"/></svg></div></div>';
  const boards: string[] = [], hashes = new Set<string>(), draw = async (board: string, id: string, scale: number) => digest(await send(`/render/default/${id}?scale=${scale}&board=${board}`));
  noOthers();
  for (let i = 0; i < 4; i++) {
    const board = await newBoard(), { id } = await call("artboard.create", { path: "haze.html", viewport: [900, 1600], html: heavy }, { board });
    hashes.add(await draw(board, id, 2));
    await call("board.get", {}, { board });
    const large = await memory(board);
    if (i === 0) {
      expect(large!.buffer.byteLength).toBeGreaterThan(64 * MB);
      await call("card.add", { kind: "note", text: "n" }, { board });
      expect(await memory(board)).toBe(large);
    }
    boards.push(board);
  }
  const held = async () => Promise.all(boards.map(async (board) => Math.round(((await memory(board))?.buffer.byteLength ?? 0) / MB)));
  console.log(`MB held by four boards after a heavy picture each: ${await held()}`);
  expect((await held()).reduce((a, b) => a + b)).toBeLessThan(128);
  // Each goes on in a small memory of its own, and none is closed for another any more.
  for (const board of boards) await call("board.get", {}, { board });
  const now = await Promise.all(boards.map(memory));
  for (const board of boards) expect((await call("board.get", {}, { board })).cards.length).toBeGreaterThan(0);
  expect((await Promise.all(boards.map(memory))).map((m, i) => m !== undefined && m === now[i])).toEqual([true, true, true, true]);
  expect([Math.max(...(await held())) < 32, hashes.size]).toEqual([true, 1]);
});

it("a board that is full in every way still works", async () => {
  const board = await newBoard(), text = "n".repeat(3e5), fits: number[] = [];
  for (const project of ["default", "p1", "p2", "p3"]) {
    if (project !== "default") await call("projects.create", { name: project }, { board });
    let n = 0;
    for (; n < 30; n++) {
      const r = await send(`/api/card.add?board=${board}&project=${project}`, { method: "POST", body: JSON.stringify({ kind: "note", text }) });
      const said = await r.text();
      if (r.status === 200) continue;
      expect(said, `${project}, note ${n}`).toContain("Delete cards");
      break;
    }
    fits.push(n);
  }
  let claims = 0;
  while (claims < 200 && !(await refusal("agent.claim", { targetId: `c${claims}`, note: "n".repeat(6e4), ttlSeconds: 3600 }, board))) claims++;
  console.log(`notes of 300 KB in each project: ${fits}; then ${claims} claims`);
  for (const when of ["full", "after a restart"]) {
    for (const project of ["default", "p1", "p2", "p3"]) {
      const { cards } = await call("board.get", {}, { board, project });
      if (cards[0]) await call("card.delete", { id: cards[0].id }, { board, project });
      await call("card.add", { kind: "note", text: "z" }, { board, project, agent: "ada" });
    }
    await evictDurableObject(stub(board));
  }
  expect((await call("agents.list", {}, { board })).claims.length).toBe(claims);
});

it("cursors that only move are hardly ever stored, and nothing else is stored later than it was", async () => {
  const names = ["Ada", "Bruno", "Cleo", "Dev", "Esme", "Finn", "Gita", "Hugo", "Iris", "Juno"], rows: number[] = [];
  for (const stored of [true, false]) {
    const board = await newBoard();
    for (const agent of names) await call("agent.join", {}, { board, agent });
    await call("agent.cursor", { x: 1, y: 1 }, { board, agent: "Ada" });
    const cursors: SqlStorageCursor<any>[] = [];
    await runInDurableObject(stub(board), (o, { storage }) => {
      const sql = { exec: (...said: Parameters<SqlStorage["exec"]>) => (cursors.push(storage.sql.exec(...said)), cursors.at(-1)) };
      for (const part of ["files", "pictures"]) (o as any)[part].sql = sql;
      if (stored) (o as any).movers.get = () => undefined; // as it was before
    });
    const count = () => runInDurableObject(stub(board), () => cursors.splice(0).reduce((sum, c) => sum + c.rowsWritten, 0));
    const move = (i: number) => call("agent.cursor", { x: i, y: i, status: "editing" }, { board, agent: names[i % 10] });
    for (let i = 0; i < 10; i++) await move(i); // the first of each is stored
    await count();
    for (let i = 10; i < 210; i++) await move(i);
    rows.push(await count());
    // As in the minute of the 100 designs: 2100 moves and 330 files.
    for (let i = 0; i < 210; i++) {
      await move(i);
      if (i % 7 === 0) await call("file.write", { path: `f${i % 10}.txt`, content: `${i}` }, { board, agent: names[i % 10] });
    }
    rows.push(await count());
  }
  console.log(`rows written, each move stored -> now: 200 moves ${rows[0]} -> ${rows[2]}; 210 moves and 30 files ${rows[1]} -> ${rows[3]}`);
  expect(rows[2]).toBeLessThan(rows[0]! / 20);
  expect(rows[3]).toBeLessThan(rows[1]! / 2);
});

it("whoever moves cursors under ever new names does not fill the memory, and nothing is lost by that", async () => {
  const board = await newBoard(), ada = { board, agent: "ada" };
  const movers = () => runInDurableObject(stub(board), (o) => [...((o as any).movers as Map<string, { says: string }>)].map(([who, { says }]) => who.length + says.length));
  await call("agent.cursor", { x: 1, y: 1 }, ada);
  for (let i = 0; i < 260; i++) await call("agent.cursor", { x: i, y: i, agent: `a${i}`, project: `p${i}` }, ada);
  expect((await movers()).length).toBe(200);
  await call("agent.cursor", { x: 2, y: 2, note: "n".repeat(5000) }, ada);
  expect(Math.max(...(await movers()))).toBeLessThan(200);
  await call("agent.cursor", { x: 3, y: 3 }, ada);
  await evictDurableObject(stub(board));
  expect((await call("agents.list", {}, { board })).agents.find((a: { name: string }) => a.name === "ada").cursor).toEqual({ x: 3, y: 3 });
});

it("the first cursor after an agent was off the board, or said something else, is stored at once", async () => {
  const board = await newBoard(), ada = { board, agent: "ada" }, move = (x: number) => call("agent.cursor", { x, y: x, status: "editing", note: "at work" }, ada);
  const saved = () => runInDurableObject(stub(board), (o) => { const { files } = o as any; return JSON.parse(new TextDecoder().decode(files.read(files.find("/kept/hub.json").entry))).hubs[0]?.agents.find((a: { name: string }) => a.name === "ada"); });
  let x = 0;
  const first = async (what: string) => {
    await move(++x);
    expect(await saved(), what).toMatchObject({ cursor: { x }, status: "editing", note: "at work" });
    await move(++x);
    expect((await saved()).cursor, `the second after ${what}`).toEqual({ x: x - 1, y: x - 1 });
  };
  await first("it came");
  await stub(board).leave("ada");
  expect(await saved()).toBeUndefined();
  await first("it left");
  await call("agent.join", { status: "idle", note: "back" }, ada);
  await first("it joined");
  const at = Date.now() + 601_000;
  vi.spyOn(Date, "now").mockImplementation(() => at);
  await call("board.get", {}, { board });
  await runDurableObjectAlarm(stub(board));
  expect(await saved()).toBeUndefined();
  await first("ten minutes");
});

it("a claim can be given up when cursors that are not stored yet made the hub too large", async () => {
  const board = await newBoard(), names = Array.from({ length: 10 }, (_, i) => `a${i}`), most = 4_000_000;
  const move = async (at: number) => { for (const agent of names) await call("agent.cursor", { x: at, y: at }, { board, agent }); };
  await call("agent.claim", { targetId: "mine" }, { board, agent: "a1" });
  await move(1);
  await runInDurableObject(stub(board), (o) => {
    const { hub, files } = o as any, all = JSON.parse(hub), [one] = all.hubs, { claims } = one;
    Object.assign(one, { events: [], lost: one.seq }); // which Napkin drops first
    claims.push({ ...claims[0], targetId: "large", agent: "bot", note: "" });
    claims[1].note = "n".repeat(most - 20 - JSON.stringify(all).length);
    files.write("/kept/hub.json", new TextEncoder().encode(JSON.stringify(all)), Date.now());
    (o as any).closeEngine();
  });
  await move(123456789012);
  const sizes = () => runInDurableObject(stub(board), (o) => [(o as any).hub.length, (o as any).moved?.length ?? 0] as number[]);
  const [stored, moved] = await sizes();
  expect([stored! < most, moved! > most]).toEqual([true, true]);
  await call("agent.release", { targetId: "mine" }, { board, agent: "a1" });
  expect((await sizes())[0]).toBeGreaterThan(stored!); // or this says nothing
  expect((await call("agents.list", {}, { board })).claims.map((c: { targetId: string }) => c.targetId)).toEqual(["large"]);
});

it("a file that a page lacked is in what an agent sees next, also when Napkin's own list of a page's files leaves it out", async () => {
  const board = await newBoard(), as = { board, agent: "ada" };
  await call("file.write", { path: "a.html", content: "<h1 style=\"height:300px;background:image-set('x.svg' 1x)\">a</h1>" }, as);
  const id = (await call("board.get", {}, { board })).cards[0].id;
  await call("selection.set", { cardIds: [id], activeArtboardId: id }, { board });
  const asks: Record<string, () => Promise<unknown>> = {
    "artboard.shot": async () => (await call("artboard.shot", { cardId: id }, as)).pngBase64,
    "artboard.inspect": async () => (await call("artboard.inspect", { cardId: id }, as)).netFailures,
    "selection.get": async () => (await call("selection.get", { shot: true }, as)).shot.pngBase64,
    "/export": async () => { const r = await send(`/export/default/out.pdf?board=${board}`); expect(r.status).toBe(200); return (await r.arrayBuffer()).byteLength; },
  };
  for (const [what, ask] of Object.entries(asks)) {
    const without = await ask();
    await call("file.write", { path: "x.svg", content: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>' }, as);
    expect(await ask(), what).not.toEqual(without);
    await inside(board, (o) => o.operate(() => o.files.remove(o.fileOf("default", "x.svg"))));
    await inside(board, (o) => o.closeEngine());
  }
});

it("a card that moves costs an agent's next look no new engine, and a file or the card's size is seen in it", async () => {
  const board = await newBoard(), as = { board, agent: "ada" };
  await call("file.write", { path: "a.html", content: "<h1>a</h1>" }, as);
  const { id } = (await call("board.get", {}, { board })).cards[0];
  const shot = async () => (await call("artboard.shot", { cardId: id }, as)).pngBase64 as string;
  /** Whether that took a new engine, and what it says. */
  const next = async () => {
    const before = await inside(board, (o) => o.engine), png = await shot();
    return { png, anew: (await inside(board, (o) => o.engine)) !== before };
  };
  const first = await shot();
  await call("card.update", { id, x: 700, y: 10 }, as);
  await call("card.add", { kind: "note", text: "a note", x: 10, y: 10 }, as);
  expect(await next()).toEqual({ png: first, anew: false });
  await call("card.update", { id, viewport: [900, 600] }, as);
  const small = await next();
  expect([small.anew, small.png === first]).toEqual([false, false]);
  await inside(board, (o) => o.closeEngine());
  expect(await shot()).toBe(small.png);
  await call("file.write", { path: "a.html", content: "<h1>b</h1>" }, as);
  const other = await next();
  expect([other.anew, other.png === small.png]).toEqual([true, false]);
});

it("what is said with a cursor, joins and claims are stored at once; moves after a while, and are lost only when the object is", async () => {
  const board = await newBoard(), ada = { board, agent: "ada" };
  const card = await call("card.add", { kind: "note", text: "work" }, { board });
  const saved = () => runInDurableObject(stub(board), (o) => { const { files } = o as any; return new TextDecoder().decode(files.read(files.find("/kept/hub.json").entry)); });
  const at = async () => (await call("agents.list", {}, { board })).agents.find((a: { name: string }) => a.name === "ada")?.cursor;
  await call("agent.cursor", { x: 11, y: 11 }, ada);
  expect(await saved()).toContain('"ada"'); // who is new
  await call("agent.cursor", { x: 22, y: 22 }, ada);
  expect(await at()).toEqual({ x: 22, y: 22 });
  expect(await saved()).not.toContain('"x":22');
  await call("agent.cursor", { x: 33, y: 33, note: "on it" }, ada);
  expect(await saved()).toContain("on it");
  // So is a status or a card that is new, and the same again is only a move.
  await call("agent.cursor", { x: 34, y: 34, status: "rendering" }, ada);
  expect(await saved()).toMatch(/"x":34[^]*"rendering"|"rendering"[^]*"x":34/);
  await call("agent.cursor", { x: 35, y: 35, status: "rendering" }, ada);
  expect(await saved()).not.toContain('"x":35');
  await call("agent.cursor", { cardId: card.id, status: "rendering" }, ada);
  expect(await saved()).toMatch(new RegExp(`"ada"[^{}]*({[^{}]*}[^{}]*)*"${card.id}"`));
  await call("agent.cursor", { x: 43, y: 43 }, ada);
  await call("agent.cursor", { x: 44, y: 44 }, ada);
  await call("agent.claim", { targetId: "hero", ttlSeconds: 600 }, ada);
  expect(await saved()).toMatch(/"x":44[^]*hero|hero[^]*"x":44/);
  await call("agent.cursor", { x: 55, y: 55 }, ada);
  // What only looks neither stores the moves nor loses them, and a new instance of the wasm goes on from them.
  await call("board.get", {}, { board });
  await runInDurableObject(stub(board), (o) => void ((o as any).engine = null));
  expect(await at()).toEqual({ x: 55, y: 55 });
  expect(await saved()).not.toContain('"x":55');
  await new Promise((done) => setTimeout(done, 5500));
  expect(await saved()).toContain('"x":55');
  const page = await Page.open(board), last = (await page.take(3)).at(-1)!.id;
  await call("agent.cursor", { x: 66, y: 66 }, ada);
  const seen = (await page.next())!;
  expect(seen.id).toBeGreaterThan(last);
  // Restarted before that was stored: the cursor is where it was, but no number of an event comes twice.
  await abortAllDurableObjects();
  await page.close();
  expect(await at()).toEqual({ x: 55, y: 55 });
  expect((await call("agents.list", {}, { board })).claims.length).toBe(1);
  await call("card.add", { kind: "note", text: "after" }, { board });
  const back = await Page.open(board, seen.id), events = await back.take(3);
  expect(events.map((e) => e.type)).toEqual(["board", "presence", "selection"]);
  expect(JSON.stringify(events[0])).toContain("after");
  await back.close();
});
