import { abortAllDurableObjects, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { call, newBoard, Page, send, sleep, stub } from "./helpers";

const add = (board: string, text: string) => call("card.add", { text }, { board });
const sockets = (board: string) => runInDurableObject(stub(board), (_, s) => s.getWebSockets().length);

it("two pages see the same changes, also when the object sleeps in between", async () => {
  const board = await newBoard(), pages = [await Page.open(board), await Page.open(board)];
  for (const page of pages) {
    expect(page.response.headers.get("content-type")).toBe("text/event-stream");
    expect((await page.take(3)).map((e) => e.type)).toEqual(["board", "presence", "selection"]);
  }
  for (const text of ["one", "two"]) {
    await add(board, text);
    for (const page of pages) expect(JSON.stringify(await page.next())).toContain(`"text":"${text}"`);
    await evictDurableObject(stub(board)); // sockets sleep along
  }
  await pages[0]!.close();
  await add(board, "three");
  expect(JSON.stringify(await pages[1]!.next())).toContain("three");
  await vi.waitFor(async () => expect(await sockets(board)).toBe(1), 30_000);
  await pages[1]!.close();
});

it("a page that comes back gets what it missed, or the board when that is gone", async () => {
  const board = await newBoard(), page = await Page.open(board);
  const [snapshot] = await page.take(3);
  await page.close();
  for (const text of ["a", "b", "c"]) await call("agent.broadcast", { text }, { board });
  const back = await Page.open(board, snapshot!.id), missed = await back.take(3);
  expect(missed.map((e) => (e.data as { text: string }).text)).toEqual(["a", "b", "c"]);
  expect(missed.map((e) => e.id)).toEqual([1, 2, 3].map((n) => snapshot!.id + n));
  await call("agent.broadcast", { text: "d" }, { board });
  expect((await back.next())!.id).toBe(snapshot!.id + 4); // nothing twice, nothing lost
  await back.close();
  for (let i = 0; i < 30; i++) await call("agent.broadcast", { text: `${i}` }, { board });
  const late = await Page.open(board, snapshot!.id);
  expect((await late.take(3)).map((e) => e.type)).toEqual(["board", "presence", "selection"]);
  await late.close();
});

it("the page's stream ends with the object's socket, so that it connects again", async () => {
  for (const cut of ["evict", "abort", "delete", "trap"] as const) {
    const board = await newBoard(), page = await Page.open(board);
    await page.take(3);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    if (cut === "evict") await evictDurableObject(stub(board), { webSockets: "close" });
    if (cut === "abort") await abortAllDurableObjects();
    if (cut === "delete") await call("boards.delete", { board });
    if (cut === "trap") {
      // The operation itself is fine, only telling the pages fails.
      await runInDurableObject(stub(board), (o) => {
        const engine = (o as any).engine;
        engine.events = () => { throw new Error("trap"); };
      });
      await add(board, "x");
    }
    expect(await page.next(), cut).toBeNull();
    errors.mockRestore();
    const again = await send(`/api/events?board=${board}`);
    expect(again.status, cut).toBe(cut === "delete" ? 410 : 200);
    await again.body?.cancel();
  }
});

it("a stream of a project with a bad name is a refusal, not a stream", async () => {
  const r = await send(`/api/events?project=a%20b&board=${await newBoard()}`);
  expect(r.status).toBe(400);
  await r.body?.cancel();
});

it("events.wait: what is there already, what comes, and nothing", async () => {
  const board = await newBoard();
  await add(board, "x");
  expect((await call("events.wait", { since: 0 }, { board })).events.length).toBe(1);
  const waiting = call("events.wait", { seconds: 20, types: ["broadcast"] }, { board });
  await sleep(200);
  await add(board, "not this");
  await sleep(50);
  await evictDurableObject(stub(board));
  await call("agent.broadcast", { text: "this" }, { board });
  const heard = await waiting;
  expect(heard.timedOut).toBe(false);
  expect(heard.events.map((e: { text: string }) => e.text)).toEqual(["this"]);
  const from = Date.now(), late = await call("events.wait", { seconds: 1 }, { board });
  expect(late).toEqual({ events: [], next: heard.next, timedOut: true });
  expect(Date.now() - from).toBeGreaterThan(900);
  await call("events.wait", { seconds: "soon" }, { board, status: 400 });
});

it("mention.wait goes on when its connection is lost, and gets the note", async () => {
  const board = await newBoard();
  const waiting = call("mention.wait", { seconds: 20 }, { board, agent: "ada" });
  await sleep(200);
  await evictDurableObject(stub(board), { webSockets: "close" });
  await sleep(50);
  await abortAllDurableObjects();
  await add(board, "hello @ada");
  const { mentions } = await waiting;
  expect(mentions.map((m: { text: string }) => m.text)).toEqual(["hello @ada"]);
  await vi.waitFor(async () => expect(await sockets(board)).toBe(0), 30_000);
});

it("a wait ends when its board is deleted", async () => {
  const board = await newBoard();
  const from = Date.now(), waiting = call("mention.wait", { seconds: 20 }, { board, agent: "ada" });
  await sleep(200);
  await call("boards.delete", { board });
  expect(await waiting).toMatchObject({ mentions: [], timedOut: true }); // its answer had begun
  expect(Date.now() - from).toBeLessThan(19_000); // not after the 20 s it was to wait
  expect((await call("mention.wait", { seconds: 20 }, { board, agent: "ada", status: 410 })).error).toContain("was deleted");
});

it("a caller that hangs up while it waits is noticed without its signal, and takes no note", async () => {
  const board = await newBoard();
  const r = await send("/api/mention.wait", { method: "POST", body: '{"seconds":20}', headers: { "x-canvas-board": board, "x-canvas-agent": "ada" } });
  const reader = r.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(" ");
  await reader.cancel();
  await vi.waitFor(async () => expect(await sockets(board)).toBe(0), 30_000);
  await add(board, "look @ada");
  expect((await call("board.get", {}, { board })).cards[0].picked).toBeUndefined();
});
