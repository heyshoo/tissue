// A picture that there is no memory for at the scale asked for. On the stand-in; test/real.spec.ts has a real page of that kind.
import { createHash } from "node:crypto";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BUILD } from "../gen/build";
import { call, newBoard, send, stub } from "./helpers";

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (errors = vi.spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => vi.restoreAllMocks());

/** A page that says about itself how large it can be drawn (test/stand-in.ts). */
async function newPage(says: object | string) {
  const board = await newBoard();
  const write = async (text: object | string) => expect((await send(`/files/default/page.json?board=${board}`, { method: "PUT", body: typeof text === "string" ? text : JSON.stringify(text) })).status).toBe(200);
  await write(says);
  const { id } = await call("card.add", { text: "page", file: "page.json" }, { board });
  const draw = async (scale: number | string, tag = "") => {
    const r = await send(`/render/default/${id}?scale=${scale}&board=${board}`, { headers: tag ? { "if-none-match": tag } : {} });
    return { status: r.status, body: await r.text(), scale: r.headers.get("x-canvas-scale"), cache: r.headers.get("cache-control"), tag: r.headers.get("etag")! };
  };
  /** How often drawing stopped since this was last asked. */
  const stops = () => {
    const n = errors.mock.calls.length;
    errors.mockClear();
    return n;
  };
  return { board, id, write, draw, stops };
}

it("is drawn at the largest scale that works, says so, and is not tried larger again", async () => {
  const { board, draw, stops } = await newPage({ fits: 1.3 });
  const first = await draw(2);
  expect(first).toMatchObject({ status: 200, body: "page.json at 1.25", scale: "1.25", cache: "private, no-cache" });
  expect(stops()).toBe(2); // at 2 and 1.5
  expect(await draw(2)).toEqual(first);
  await evictDurableObject(stub(board));
  expect(await draw(2)).toEqual(first);
  expect(await draw(2, first.tag)).toMatchObject({ status: 304, scale: "1.25" });
  // What fits is as it was.
  expect(await draw(1)).toMatchObject({ status: 200, body: "page.json at 1", scale: null, cache: "private, no-cache" });
  expect(stops()).toBe(0);
});

it("is tried again as asked when the page has changed", async () => {
  const { draw, write, stops } = await newPage({ fits: 1 });
  expect((await draw(2)).scale).toBe("1");
  await write({ fits: 2 });
  expect(await draw(2)).toMatchObject({ body: "page.json at 2", scale: null });
  await write({ fits: 0.5 });
  expect((await draw(2)).scale).toBe("0.5");
  await write({ fits: 0.3 });
  expect((await draw(2)).scale).toBe("0.25");
  await write({ fits: 0.1 });
  stops();
  expect((await draw(2)).status).toBe(422);
  expect(stops()).toBe(1);
  await write({ fits: 1.5 });
  expect((await draw(2)).scale).toBe("1.5");
});

it("fails when no scale works, for the reason that is true, and is then tried once a time", async () => {
  const { board, draw, stops } = await newPage({ fits: 0 });
  const error = "Tissue stopped during render. The drawing engine needed more than the 96 MB of memory it can have. What costs most are effects as large as the page: blur, backdrop-filter, and opacity or blend groups inside each other. To make it lighter, put the blur on a smaller element, use one glass layer instead of two, or a gradient instead of a blurred shape. Nothing was changed.";
  const r = await draw(2);
  expect([r.status, JSON.parse(r.body)]).toEqual([422, { error }]);
  expect(stops()).toBe(7);
  expect((await draw(2)).status).toBe(422); // a page does not ask again for that
  expect(stops()).toBe(1);
  await call("board.get", {}, { board });

  const deep = await newPage("DEEP");
  const no = await deep.draw(2);
  expect([no.status, JSON.parse(no.body).error]).toEqual([422, "Tissue stopped during render. Too many elements are nested in one another. Nothing was changed."]);
  expect(deep.stops()).toBe(1);
});

it("goes on from the next scale when the object restarts between two tries", async () => {
  const { board, draw, stops } = await newPage({ fits: 1 });
  await draw(2);
  // As it is kept after the first stop, before a picture was made.
  await runInDurableObject(stub(board), (_, { storage }) => {
    const [[key]] = [...storage.kv.list({ prefix: "fits:" })] as [[string, unknown]];
    storage.kv.put(key, { ...storage.kv.get<object>(key), scale: 1.5, revision: null });
  });
  stops();
  expect((await draw(2)).scale).toBe("1");
  expect(stops()).toBe(2); // 1.5 and 1.25
});

it("the last scale is a picture when it works after all", async () => {
  const { board, id, draw } = await newPage({ fits: 2 });
  // As after strips at that scale, which this page cannot be drawn in.
  const key = `fits:${createHash("sha256").update(JSON.stringify(["default", id])).digest("hex")}`;
  // This stand-in's card names no file, so there is no stamp of one.
  await runInDurableObject(stub(board), (_, { storage }) => storage.kv.put(key, { scale: 0.25, revision: null, strips: { looks: 0, page: "", asked: 2 }, build: BUILD }));
  expect(await draw(2)).toMatchObject({ status: 200, body: "page.json at 0.25", scale: "0.25" });
});

it("forgets what another engine found, which may have needed more", async () => {
  const { board, draw } = await newPage({ fits: 1 });
  await draw(2);
  await runInDurableObject(stub(board), (_, { storage }) => {
    const [[key, fits]] = [...storage.kv.list({ prefix: "fits:" })] as [[string, object]];
    storage.kv.put(key, { ...fits, scale: 0.5, build: "an older one" });
    storage.sql.exec("DELETE FROM pictures");
  });
  expect((await draw(2)).scale).toBe("1");
});

it("is first tried again in a new instance, which has more room", async () => {
  const { board, id, draw, stops } = await newPage({ fits: 2, later: 1 });
  await draw(1);
  expect(await draw(2)).toMatchObject({ body: "page.json at 2", scale: null });
  expect(await call("artboard.shot", { cardId: id, scale: 2 }, { board })).toMatchObject({ scale: 2 });
  expect(stops()).toBe(0);
});

it("an agent that asks for a scale gets that scale, or is told why not", async () => {
  const { board, id, draw } = await newPage({ fits: 1 });
  await draw(2);
  const { error } = await call("artboard.shot", { cardId: id, scale: 2 }, { board, status: 500 });
  expect(error).toBe("Tissue stopped during artboard.shot. The drawing engine needed more than the 96 MB of memory it can have. A smaller `scale` needs less, and so does one part of the page with `selector`. Nothing was changed.");
  expect(await call("artboard.shot", { cardId: id, scale: 1 }, { board })).toMatchObject({ scale: 1 });
});

it("a scale that Napkin has to refuse goes to Napkin as it is", async () => {
  const { draw } = await newPage({ fits: 2 });
  expect((await draw("large")).body).toBe("page.json at large");
});
