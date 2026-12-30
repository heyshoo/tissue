// A change that brings its new picture with it (src/edit-picture.ts), on the real wasm.
import { afterEach, expect, it, vi } from "vitest";
import { Board } from "../src/board";
import { EDIT_PICTURE } from "../src/edit-picture";
import { Engine } from "../src/engine";
import { call, newBoard, send, sleep } from "./helpers";
import { idOf, inside, page, put, through } from "./pages";
import { countRows } from "./rows";

afterEach(() => vi.restoreAllMocks());

const utf8 = new TextEncoder();
type Parsed = { json: any; meta: { status: number; etag: string | null; type: string | null; size: number }; picture: Uint8Array };
function parse(bytes: Uint8Array): Parsed {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const first = view.getUint32(0);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + first)));
  const at = 4 + first, second = view.getUint32(at);
  const line = new TextDecoder().decode(bytes.subarray(at + 4, at + 4 + second));
  return { json, meta: JSON.parse(line), picture: bytes.subarray(at + 4 + second) };
}
async function editOf(r: Response): Promise<Parsed> {
  expect(r.headers.get("content-type")).toBe(EDIT_PICTURE);
  return parse(new Uint8Array(await r.arrayBuffer()));
}
const patch = (board: string, id: string, text: string, query = "") =>
  send(`/api/artboard.patch?board=${board}&project=default${query}`, { method: "POST", body: JSON.stringify({ cardId: id, selector: "h1", text }) });
const render = (board: string, id: string, scale = "1", tag = "") =>
  send(`/render/default/${id}?scale=${scale}&board=${board}`, { headers: tag ? { "if-none-match": tag } : {} });
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const settled = (board: string) => inside(board, async (o) => {
  await Promise.all([...o.pictures.writing.values()].map((w: any) => w.done));
  while (o.images.copying) await o.images.copying;
});
async function onePage() {
  const board = await newBoard();
  await put(board, "a.html", page("<h1>Hello</h1>"));
  return { board, id: await idOf(board, "a.html") };
}
function sameAnswer(got: any, plain: any, a: { board: string; id: string }, b: { board: string; id: string }) {
  expect(Object.keys(got).sort()).toEqual(Object.keys(plain).sort());
  for (const key of Object.keys(plain)) {
    if (key === "cardId") expect([got.cardId, plain.cardId]).toEqual([a.id, b.id]);
    else if (key === "file") expect([got.file, plain.file]).toEqual([`/boards/${a.board}/a.html`, `/boards/${b.board}/a.html`]);
    else expect(got[key], key).toEqual(plain[key]);
  }
}

it("the picture with the answer is the one GET render gives afterwards, at each scale", async () => {
  const { board, id } = await onePage();
  for (const scale of ["0.25", "0.5", "1", "2"]) {
    const r = await patch(board, id, `at ${scale}`, `&picture=${id}&scale=${scale}`);
    expect(r.status).toBe(200);
    const e = await editOf(r);
    expect([e.meta.status, e.meta.type, e.meta.size]).toEqual([200, "image/png", e.picture.length]);
    const got = await render(board, id, scale);
    expect(got.status).toBe(200);
    const bytes = new Uint8Array(await got.arrayBuffer());
    expect(sameBytes(e.picture, bytes), scale).toBe(true);
    expect(e.meta.etag).toBe(got.headers.get("etag"));
    expect((await render(board, id, scale, e.meta.etag!)).status).toBe(304);
  }
});

it("the JSON part is exactly the answer of the same change without picture", async () => {
  const [a, b] = [await newBoard(), await newBoard()];
  for (const board of [a, b]) await put(board, "a.html", page("<h1>Hello</h1>"));
  const [idA, idB] = [await idOf(a, "a.html"), await idOf(b, "a.html")];
  const withPicture = await patch(a, idA, "Changed", `&picture=${idA}&scale=1`);
  const e = await editOf(withPicture);
  const plain = await patch(b, idB, "Changed");
  expect([plain.status, plain.headers.get("content-type")]).toEqual([200, "application/json"]);
  sameAnswer(e.json, await plain.json(), { board: a, id: idA }, { board: b, id: idB });
});

it("without the parameters, with a bad scale, or on another operation, the answer is plain JSON, also over MCP", async () => {
  const { board, id } = await onePage();
  const plain = async (path: string, body: object) => {
    const r = await send(path, { method: "POST", body: JSON.stringify(body) });
    expect(r.status, path).toBe(200);
    expect(r.headers.get("content-type"), path).toBe("application/json");
    return r;
  };
  await plain(`/api/artboard.patch?board=${board}`, { cardId: id, selector: "h1", text: "none" });
  for (const only of [`project=default`, `picture=${id}`, `scale=1`]) {
    await plain(`/api/artboard.patch?board=${board}&${only}`, { cardId: id, selector: "h1", text: only });
  }
  for (const scale of ["3", "abc"]) {
    await plain(`/api/artboard.patch?board=${board}&project=default&picture=${id}&scale=${scale}`, { cardId: id, selector: "h1", text: scale });
  }
  await plain(`/api/artboard.inspect?board=${board}&project=default&picture=${id}&scale=1`, { cardId: id });
  const mcp = await send(`/mcp?board=${board}`, {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: {
        name: "artboard_patch",
        arguments: { cardId: id, selector: "h1", text: "over mcp" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        },
      },
    }),
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "artboard_patch",
    },
  });
  expect(mcp.status).toBe(200);
  expect(mcp.headers.get("content-type")).toBe("application/json");
  const said = await mcp.json() as { result?: { isError?: boolean } };
  expect(said.result?.isError).toBe(false);
});

it("a refused change stays plain JSON with its status and draws nothing", async () => {
  const { board, id } = await onePage();
  const before = await call("artboard.inspect", { cardId: id }, { board });
  const revision = before.revision as string;
  expect((await patch(board, id, "First")).status).toBe(200);
  const renders = vi.spyOn(Engine.prototype, "get");
  const oldRevision = { cardId: id, selector: "h1", text: "Old", revision };
  // The same body, now with the old revision, without and with picture.
  const oldBody = JSON.stringify(oldRevision);
  const refusedPlain = await send(`/api/artboard.patch?board=${board}&project=default`, { method: "POST", body: oldBody });
  const refusedPicture = await send(`/api/artboard.patch?board=${board}&project=default&picture=${id}&scale=1`, { method: "POST", body: oldBody });
  expect([refusedPlain.status, refusedPlain.headers.get("content-type")]).toEqual([409, "application/json"]);
  expect([refusedPicture.status, refusedPicture.headers.get("content-type")]).toEqual([409, "application/json"]);
  expect(await refusedPicture.json()).toEqual(await refusedPlain.json());
  const unknown = { cardId: id, selector: "#not-there", text: "Nope" };
  const unknownPlain = await send(`/api/artboard.patch?board=${board}&project=default`, { method: "POST", body: JSON.stringify(unknown) });
  const unknownPicture = await send(`/api/artboard.patch?board=${board}&project=default&picture=${id}&scale=1`, { method: "POST", body: JSON.stringify(unknown) });
  expect(unknownPlain.status).not.toBe(200);
  expect([unknownPicture.status, unknownPicture.headers.get("content-type")]).toEqual([unknownPlain.status, "application/json"]);
  expect(await unknownPicture.json()).toEqual(await unknownPlain.json());
  expect(renders.mock.calls.filter(([kind]) => kind === "render")).toHaveLength(0);
});

it("a picture that fails to draw does not fail the saved change", async () => {
  const { board, id } = await onePage();
  const other = await onePage();
  const r = await patch(board, id, "Saved", `&picture=no-such-card&scale=1`);
  expect(r.status).toBe(200);
  const e = await editOf(r);
  expect(e.meta.status).not.toBe(200);
  expect(e.meta.size).toBe(0);
  expect(e.picture).toHaveLength(0);
  const plain = await patch(other.board, other.id, "Saved");
  expect([plain.status, plain.headers.get("content-type")]).toEqual([200, "application/json"]);
  sameAnswer(e.json, await plain.json(), { board, id }, other);
  expect((await call("file.read", { path: "a.html" }, { board })).content).toContain("Saved");
});

it("a drawing that throws does not fail the saved change either", async () => {
  const { board, id } = await onePage();
  vi.spyOn(Board.prototype, "draw").mockImplementation(async () => { throw new Error("the board stopped"); });
  const e = await editOf(await patch(board, id, "Saved", `&picture=${id}&scale=1`));
  expect([e.meta.status, e.meta.size, e.picture.length]).toEqual([503, 0, 0]);
  const { content, revision } = await call("file.read", { path: "a.html" }, { board });
  expect([content.includes("Saved"), revision]).toEqual([true, e.json.revision]);
});

it("a slow drawing does not hold the JSON part up, and the picture comes later", async () => {
  const { board, id } = await onePage();
  const original = Board.prototype.draw;
  vi.spyOn(Board.prototype, "draw").mockImplementation(async function (this: Board, ...args: any[]) {
    await sleep(1500);
    return original.apply(this, args as Parameters<Board["draw"]>);
  } as any);
  const from = Date.now();
  const r = await patch(board, id, "Slow", `&picture=${id}&scale=1`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe(EDIT_PICTURE);
  const reader = r.body!.getReader();
  let all = new Uint8Array(0), jsonAt = 0;
  const add = (chunk: Uint8Array) => {
    const next = new Uint8Array(all.length + chunk.length);
    next.set(all);
    next.set(chunk, all.length);
    all = next;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    add(value);
    if (!jsonAt && all.length >= 4) {
      const len = new DataView(all.buffer).getUint32(0);
      if (all.length >= 4 + len) jsonAt = Date.now() - from;
    }
    if (jsonAt) break;
  }
  expect(jsonAt).toBeGreaterThan(0);
  expect(jsonAt).toBeLessThan(700);
  const len = new DataView(all.buffer).getUint32(0);
  expect(JSON.parse(new TextDecoder().decode(all.subarray(4, 4 + len))).revision).toBeTypeOf("string");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    add(value);
  }
  expect(Date.now() - from).toBeGreaterThan(jsonAt + 700);
  const e = parse(all);
  expect([e.meta.status, e.meta.size]).toEqual([200, e.picture.length]);
  expect(e.picture.length).toBeGreaterThan(0);
});

it("the picture is drawn once with the change and then served from the store", async () => {
  const [a, b] = [await newBoard(), await newBoard()];
  for (const board of [a, b]) await put(board, "a.html", page("<h1>Hello</h1>"));
  const [idA, idB] = [await idOf(a, "a.html"), await idOf(b, "a.html")];
  const gets = vi.spyOn(Engine.prototype, "get");
  const withPicture = await patch(a, idA, "Changed", `&picture=${idA}&scale=1`);
  await editOf(withPicture);
  const ga = await render(a, idA);
  expect(ga.status).toBe(200);
  await ga.arrayBuffer();
  const drawnWith = gets.mock.calls.filter(([kind]) => kind === "render").length;
  gets.mockClear();
  const withoutPicture = await patch(b, idB, "Changed");
  await withoutPicture.arrayBuffer();
  const gb = await render(b, idB);
  expect(gb.status).toBe(200);
  await gb.arrayBuffer();
  const drawnWithout = gets.mock.calls.filter(([kind]) => kind === "render").length;
  expect(drawnWith).toBeGreaterThan(0);
  expect(drawnWith).toBe(drawnWithout);
});

it("the change with picture writes no more rows and puts no more objects than the one without", async () => {
  const [a, b] = [await newBoard(), await newBoard()];
  for (const board of [a, b]) await put(board, "a.html", page("<h1>Hello</h1>"));
  const measure = async (board: string, id: string, withPicture: boolean) => {
    const rows = await countRows(board);
    await rows.take();
    let puts = 0;
    const putSpy = through("PICTURES", "put", async (real) => {
      puts++;
      return real();
    });
    const r = await patch(board, id, "Changed", withPicture ? `&picture=${id}&scale=1` : "");
    expect(r.status).toBe(200);
    if (withPicture) await editOf(r);
    else await r.arrayBuffer();
    const g = await render(board, id);
    expect(g.status).toBe(200);
    await g.arrayBuffer();
    await settled(board);
    const written = (await rows.take()).written;
    rows.stop();
    putSpy.mockRestore();
    return { written, puts };
  };
  const idA = await idOf(a, "a.html"), idB = await idOf(b, "a.html");
  const withPicture = await measure(a, idA, true);
  const without = await measure(b, idB, false);
  expect(withPicture.written).toBeLessThanOrEqual(without.written);
  expect(withPicture.puts).toBeLessThanOrEqual(without.puts);
});

it("a visitor's link cannot use picture", async () => {
  const { board, id } = await onePage();
  const { url } = await call("share.create", {}, { board });
  const secret = url.split("/s/")[1] as string;
  const r = await send(`/api/artboard.patch?board=${secret}&project=default&picture=${id}&scale=1`, {
    method: "POST",
    body: JSON.stringify({ cardId: id, selector: "h1", text: "Nope" }),
  }, null);
  expect(r.status).toBe(403);
  expect(r.headers.get("content-type")).toBe("application/json");
});

it("file.write with picture also brings the same picture as GET render at scale 1", async () => {
  const { board, id } = await onePage();
  const body = page("<h1>Written</h1>");
  const r = await send(`/api/file.write?board=${board}&project=default&picture=${id}&scale=1`, {
    method: "POST",
    body: JSON.stringify({ path: "a.html", content: body }),
  });
  expect(r.status).toBe(200);
  const e = await editOf(r);
  expect([e.meta.status, e.meta.type, e.meta.size]).toEqual([200, "image/png", e.picture.length]);
  expect(e.json.revision).toBeTypeOf("string");
  const got = await render(board, id, "1");
  expect(got.status).toBe(200);
  expect(sameBytes(e.picture, new Uint8Array(await got.arrayBuffer()))).toBe(true);
  expect(e.meta.etag).toBe(got.headers.get("etag"));
  expect((await render(board, id, "1", e.meta.etag!)).status).toBe(304);
  expect((await call("file.read", { path: "a.html" }, { board })).content).toContain("Written");
});
