// What each operation costs in rows, on the real wasm, and that it stays so. ROWS=1 also prints the statements.
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { Pictures } from "../src/pictures";
import { call, newBoard, send, stub } from "./helpers";
import { cardsOf, inside, page, png, put } from "./pages";
import { countRows, readers, writers, type Rows } from "./rows";

/** Until the pictures and images that were on their way are in their buckets. */
const settled = (board: string) => inside(board, async (o) => { await Promise.all([...o.pictures.writing.values()].map((w: any) => w.done)); while (o.images.copying) await o.images.copying; });

it("rows per operation, on a board of 20 pages", async () => {
  const board = await newBoard(), as = { board, agent: "ada" }, html = (text: string) => page(`<h1>${text}</h1><img src=p.png><p>${"Some words. ".repeat(150)}</p>`, "<link rel=stylesheet href=look.css>");
  await put(board, "p.png", png(40, 30, [255, 0, 0]));
  await put(board, "look.css", "h1{color:#234}");
  for (let i = 0; i < 20; i++) await put(board, `s${i}.html`, html(`Page ${i}`));
  const cards = (await cardsOf(board)).filter((c) => c.htmlPath), ids = cards.map((c) => c.id);
  const draw = async (id: string, scale = 0.5) => { const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`); await r.arrayBuffer(); expect(r.status).toBe(200); };
  for (const id of ids) await draw(id);
  const id = cards.find((c) => c.htmlPath!.endsWith("/s7.html"))!.id;
  await call("agent.join", { note: "at work" }, as);
  await call("agent.cursor", { x: 1, y: 2 }, as);
  await settled(board);
  const rows = await countRows(board), out: Record<string, Rows> = {};
  const measure = async (what: string, work: () => Promise<unknown>) => {
    await rows.take();
    await work();
    await settled(board);
    out[what] = await rows.take();
  };
  const write = (text: string) => call("file.write", { path: "s7.html", content: html(text) }, as);
  await write("warm");
  await draw(id);
  for (const [n, text] of ["first", "second"].entries()) {
    await measure(`file.write ${n + 1}`, () => write(text));
    await measure(`its redraw ${n + 1}`, () => draw(id));
  }
  await measure("10 edits with their redraws", async () => { for (let i = 0; i < 10; i++) { await write(`Edit ${i}`); await draw(id); } });
  // The last picture of a page that is being worked on is stored once the page rests.
  Pictures.restMs = 100;
  await measure("an edit with its redraw, and the rest after it", async () => { await write("rest"); await draw(id); });
  Pictures.restMs = 0;
  await measure("file.write of a new page", () => call("file.write", { path: "new.html", content: html("New") }, as));
  await measure("file.write of a stylesheet for 20 pages", () => call("file.write", { path: "look.css", content: "h1{color:#345}" }, as));
  await measure("PUT /files", () => put(board, "s7.html", html("Put")));
  await measure("artboard.patch", () => call("artboard.patch", { cardId: id, selector: "h1", text: "Patched" }, as));
  await measure("card.update", () => call("card.update", { id, x: 700, y: 10 }, as));
  await measure("card.add", () => call("card.add", { kind: "note", text: "a note", x: 10, y: 10 }, as));
  await measure("agent.cursor", () => call("agent.cursor", { x: 5, y: 6 }, as));
  await measure("agent.claim", () => call("agent.claim", { targetId: id }, as));
  await measure("board.get", () => call("board.get", {}, { board }));
  await measure("file.read", () => call("file.read", { path: "s7.html" }, { board }));
  await measure("a saved picture", () => draw(ids[3]!));
  // What is left over goes later: the keys of old pictures after 10 minutes, kept answers after an hour or two.
  const from = Date.now(), clock = vi.spyOn(Date, "now"), answers = await inside(board, (o) => [...o.ctx.storage.kv.list({ prefix: "reply:" })].length);
  for (const minutes of [11, 125]) {
    clock.mockImplementation(() => from + minutes * 60_000);
    await measure(`the alarm after ${minutes} minutes`, async () => void (await runDurableObjectAlarm(stub(board))));
  }
  clock.mockRestore();
  rows.stop();
  console.log(Object.entries(out).map(([what, r]) => `${String(r.written).padStart(5)} written ${String(r.read).padStart(6)} read  ${what}${(env as any).ROWS ? `\n${[...writers(r), "    -- read", ...readers(r).slice(0, 8)].join("\n")}` : ""}`).join("\n"));
  // IMAGES=yes has each image leave SQLite as soon as it can, which is not until a day has gone by (test/setup.ts), so each drawing brings it back.
  if ((env.IMAGES_LEAVE_SQLITE as string) === "yes") return;
  // Before 27 December 2026 these were 37 + 7, 440, 32, 21, 27, 23, 23 and 5.
  const written = (what: string) => out[what]!.written;
  expect(written("file.write 2") + written("its redraw 2")).toBeLessThanOrEqual(8);
  expect(written("10 edits with their redraws")).toBeLessThanOrEqual(82);
  expect(written("an edit with its redraw, and the rest after it")).toBeLessThanOrEqual(9);
  // One for each answer, one for each of the 20 pictures (the stylesheet changed all), what the board knows, and the alarm.
  const left = written("the alarm after 11 minutes") + written("the alarm after 125 minutes") - answers;
  expect([answers > 15, left > 0, left <= 25]).toEqual([true, true, true]);
  for (const [what, most] of [["file.write of a new page", 10], ["PUT /files", 6], ["artboard.patch", 6], ["card.update", 5], ["card.add", 5], ["agent.claim", 2], ["agent.cursor", 1], ["board.get", 0], ["file.read", 0]] as const) expect(written(what), what).toBeLessThanOrEqual(most);
  expect(out["file.write 2"]!.read + out["its redraw 2"]!.read).toBeLessThan(500);
});
