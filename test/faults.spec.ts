// One test for each fault that a review of the Worker found, by its number there.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Board } from "../src/board";
import { fetchFonts } from "../src/fonts";
import { call, newBoard, Page, send, sleep, stub, texts, TOKEN } from "./helpers";
import { inside } from "./pages";

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

/** The next `times` calls of `method` on a board's object fail as if it had restarted, after the work was done or before. */
function breaking(method: "run" | "fetch" | "draw", times: number, when: "before" | "after" = "before", more: () => void = () => {}) {
  const real = env.BOARD.getByName.bind(env.BOARD);
  let left = times;
  return vi.spyOn(env.BOARD, "getByName").mockImplementation((name) => {
    const object = real(name);
    return new Proxy(object, {
      get(_, key) {
        const value = (object as any)[key];
        if (key !== method) return typeof value === "function" ? (...args: unknown[]) => (object as any)[key](...args) : value;
        return async (...args: unknown[]) => {
          if (left-- <= 0) return (object as any)[key](...args);
          more();
          if (when === "after") {
            const { response } = await (object as any)[key](...args);
            await response?.body?.cancel();
          }
          throw Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true });
        };
      },
    });
  });
}

it("1: a page gets all of a large board, and stays", async () => {
  const board = await newBoard();
  await call("card.add", { text: "x".repeat(1_100_000) }, { board });
  const page = await Page.open(board);
  expect((await page.take(3)).map((e) => e.type)).toEqual(["board", "presence", "selection"]);
  await call("card.add", { text: "small" }, { board, agent: "ada" }); // two events
  expect((await page.take(2)).map((e) => e.type).sort()).toEqual(["board", "presence"]);
  await page.close();
});

it("2: a restart of the object fails no call, and no change is made twice", async () => {
  const board = await newBoard();
  const { id } = await call("card.add", { text: "one" }, { board });
  for (const when of ["before", "after"] as const) {
    breaking("run", 2, when);
    await call("card.add", { text: when }, { board });
    vi.mocked(env.BOARD.getByName).mockRestore();
  }
  expect(await texts(board)).toEqual(["one", "before", "after"]);
  breaking("run", 2);
  await call("board.get", {}, { board });
  await call("mention.wait", { seconds: 0 }, { board, agent: "ada" });
  vi.mocked(env.BOARD.getByName).mockRestore();
  breaking("draw", 2);
  const r = await send(`/render/default/${id}?board=${board}`);
  expect([r.status, await r.text()]).toEqual([200, `render of ${id} at 1`]);
  vi.mocked(env.BOARD.getByName).mockRestore();
  breaking("fetch", 2);
  await (await Page.open(board)).close();
});

it("3: whoever has gone takes no note", async () => {
  for (const when of ["set up", "pause", "waiting"] as const) {
    const board = await newBoard(), gone = new AbortController();
    if (when === "set up") breaking("fetch", 0, "before");
    const real = env.BOARD.getByName.bind(env.BOARD);
    if (when === "set up") {
      vi.mocked(env.BOARD.getByName).mockImplementation((name) => {
        gone.abort();
        return real(name);
      });
    }
    if (when === "pause") breaking("fetch", 1, "before", () => setTimeout(() => gone.abort(), 20));
    // The handler itself, as a request through `exports` does not hand its signal on.
    const { default: app } = await import("../src/worker");
    const request = new Request(`https://board.test/api/mention.wait?board=${board}`, { method: "POST", body: '{"seconds":3}', signal: gone.signal, headers: { authorization: `Bearer ${TOKEN}`, "x-canvas-agent": "dead" } });
    const dead = app.fetch!(request as never, env) as Promise<Response>;
    if (when === "waiting") void dead.then(() => gone.abort());
    await sleep(400);
    vi.mocked(env.BOARD.getByName).mockRestore?.();
    await call("card.add", { text: "look @dead" }, { board });
    // In the last case the answer had begun.
    const answer = await dead;
    expect(answer.status, when).toBe(when === "waiting" ? 200 : 499);
    await answer.body?.cancel();
    expect((await call("board.get", {}, { board })).cards[0].picked, when).toBeUndefined();
  }
});

it("4: a board that cannot answer stays on the list, and the others too", async () => {
  const [well, sick] = [await newBoard(), await newBoard()];
  await call("board.get", {}, { board: well, agent: "ada" });
  await runInDurableObject(stub(sick), (o: Board) => {
    (o as any).engine = null;
    (o as any).open = () => { throw new Error("damaged"); };
  });
  const { boards } = await call("boards.list");
  expect(boards.find((b: { id: string }) => b.id === sick)).toMatchObject({ agents: [], folder: `/boards/${sick}` });
  expect(boards.find((b: { id: string }) => b.id === well)).toMatchObject({ agents: ["ada"] });
});

it("5: an upload goes to its project and says its revision", async () => {
  const board = await newBoard();
  const r = await send(`/files/deck/img/cover.png?board=${board}`, { method: "PUT", body: "x" });
  expect([r.status, await r.json()]).toEqual([200, { bytes: 1, path: "img/cover.png", revision: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" }]);
  await runInDurableObject(stub(board), (_, s) => {
    expect(s.storage.sql.exec("SELECT path FROM files WHERE path LIKE '%cover.png'").toArray()).toEqual([{ path: `/boards/${board}/.canvas-data/projects/deck/img/cover.png` }]);
  });
  for (const project of ["a%20b", "..%2f..", "%2e%2e%2fkept", "p".repeat(65)]) expect((await send(`/files/${project}/a.png?board=${board}`, { method: "PUT", body: "x" })).status, project).toBe(400);
});

it("6: a font family is loaded two files at a time, and never more than the limit", async () => {
  let running = 0, most = 0, bytes = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    most = Math.max(most, ++running);
    let n = 0;
    return new Response(new ReadableStream({
      async pull(c) {
        await sleep(1);
        if (n++ === 10) {
          running--;
          return c.close();
        }
        bytes += 1 << 20;
        c.enqueue(new Uint8Array(1 << 20));
      },
      cancel: () => void running--,
    }, { highWaterMark: 0 }));
  });
  const urls = Array.from({ length: 9 }, (_, i) => `https://fonts.gstatic.com/${i}.ttf`), got = await fetchFonts(urls);
  expect(most).toBe(2);
  expect(bytes).toBeLessThanOrEqual(27 << 20);
  expect(Object.keys(got).sort()).toEqual(urls);
  expect(Object.values(got).filter((v) => typeof v === "object").length).toBe(2);
});

it("7: a socket that cannot be written to disturbs nobody else", async () => {
  const board = await newBoard(), pages = [await Page.open(board), await Page.open(board), await Page.open(board)];
  for (const page of pages) await page.take(3);
  await runInDurableObject(stub(board), (o: Board, s) => {
    const all = s.getWebSockets();
    all[1]!.send = () => { throw new TypeError("Can't call WebSocket send() after close()."); };
    (o as any).ctx = new Proxy(s, { get: (_, key) => (key === "getWebSockets" ? () => all : typeof (s as any)[key] === "function" ? (s as any)[key].bind(s) : (s as any)[key]) });
  });
  await call("card.add", { text: "x" }, { board });
  const heard = await Promise.all(pages.map((p) => p.next()));
  expect(heard.filter((e) => e?.type === "board").length).toBe(2);
  expect(heard.filter((e) => e === null).length).toBe(1);
});

it("8: a call that only looks writes little, however large the board is", async () => {
  const board = await newBoard();
  await call("card.add", { text: "x".repeat(900_000) }, { board });
  await call("agents.list", {}, { board, agent: "ada" });
  const size = () => runInDurableObject(stub(board), (_, s) => s.storage.sql.exec<{ size: number }>("SELECT size FROM files WHERE path = '/kept/hub.json'").one().size);
  expect(await size()).toBeLessThan(5000);
  await evictDurableObject(stub(board));
  // The event is whole again when somebody asks for it.
  const { events } = await call("events.wait", { since: 0, seconds: 0, types: ["board"] }, { board });
  expect(events[0].board.cards[0].text.length).toBe(900_000);
});

it("9: a call that comes after the delete does not bring the board back", async () => {
  const board = await newBoard();
  await call("card.add", { text: "x" }, { board });
  await call("boards.delete", { board });
  await evictDurableObject(stub(board));
  const { response } = await stub(board).run({ op: "card.add", project: null, agent: null }, new TextEncoder().encode('{"text":"late"}'));
  expect(response.status).toBe(410);
  await response.body?.cancel();
  await runInDurableObject(stub(board), (_, s) => {
    expect(s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('files', 'parts')").toArray()).toEqual([]);
  });
});

it("10: a delete that is interrupted ends by itself, and may be repeated by name", async () => {
  const { board } = await call("boards.create", { name: "Old plan" });
  await call("card.add", { text: "x" }, { board: board.id });
  const index = env.INDEX.getByName("index");
  const mend = await runInDurableObject(index, (o) => {
    const real = (o as any).env;
    (o as any).env = { BOARD: { getByName: () => ({ destroy: async () => { throw new Error("the object was restarted"); } }) } };
    return () => void ((o as any).env = real);
  });
  for (let i = 0; i < 2; i++) expect(await call("boards.delete", { board: "old plan" })).toEqual({ deleted: board.id });
  await runInDurableObject(index, mend);
  const files = () => runInDurableObject(stub(board.id), (_, s) => s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'files'").toArray().length);
  expect(await files()).toBe(1);
  expect(await runDurableObjectAlarm(index)).toBe(true);
  expect(await files()).toBe(0);
});

it("also: every refusal names the board, plain http is refused, and so is a token one can guess", async () => {
  const board = await newBoard();
  for (const [path, init] of [["/api/nothing", { method: "POST" }], ["/api/board.get", {}], ["/media/default/.x", {}], ["/render/default/none", {}]] as const) {
    const r = await send(`${path}?board=${board}`, init);
    expect([r.status >= 400, r.headers.get("x-canvas-board")], path).toEqual([true, board]);
    await r.body?.cancel();
  }
  expect((await exports.default.fetch("http://board.test/health")).status).toBe(403);
  const { default: app } = await import("../src/worker");
  for (const TISSUE_TOKEN of [undefined, "", "1234", "   1234567890   "]) {
    expect((await (app.fetch!(new Request("https://board.test/api/boards.list", { method: "POST", headers: { authorization: `Bearer ${TISSUE_TOKEN?.trim()}` } }) as never, { ...env, TISSUE_TOKEN } as never) as Promise<Response>)).status).toBe(503);
  }
});

it("an alarm that could not be set is set the next time", async () => {
  const board = await newBoard();
  await call("board.get", {}, { board });
  await inside(board, async (o) => {
    const { storage } = o.ctx;
    await storage.deleteAlarm();
    o.alarmAt = null;
    const { setAlarm } = storage, soon = Date.now() + 60_000;
    storage.setAlarm = async () => { throw new Error("no"); };
    await expect(o.wakeAt(soon)).rejects.toThrow("no");
    storage.setAlarm = setAlarm;
    await o.wakeAt(soon + 1000);
    expect(await storage.getAlarm()).toBe(soon + 1000);
  });
});
