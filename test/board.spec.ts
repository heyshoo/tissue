import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { Board } from "../src/board";
import { call, newBoard, send, stub, texts } from "./helpers";

afterEach(() => void vi.useRealTimers());
const count = (board: string, what: string) => runInDurableObject(stub(board), (_, s) => s.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${what}`).one().n);
const replies = (board: string) => runInDurableObject(stub(board), (_, s) => [...s.storage.kv.list({ prefix: "reply:" })].length);
const hasEngine = (board: string) => runInDurableObject(stub(board), (o: Board) => (o as unknown as { engine: unknown }).engine !== null);

it("everything is still there when the object leaves memory after any operation", async () => {
  const board = await newBoard();
  const steps: [string, object][] = [
    ["card.add", { text: "one" }], ["selection.set", { cardIds: ["x"] }], ["agent.claim", { targetId: "x" }], ["agent.broadcast", { text: "hello" }], ["card.add", { text: "two" }],
  ];
  const look = async () => ({
    board: await call("board.get", {}, { board }),
    selection: await call("selection.get", {}, { board }),
    agents: (await call("agents.list", {}, { board })),
    events: await call("events.wait", { since: 0, seconds: 0 }, { board }),
  });
  for (const [op, body] of steps) {
    await call(op, body, { board, agent: "ada" });
    const before = await look();
    await evictDurableObject(stub(board));
    expect(await hasEngine(board)).toBe(false);
    expect(await look()).toEqual(before);
  }
  expect(await texts(board)).toEqual(["one", "two"]);
});

it("a trap in the middle of an operation leaves nothing written, and the next call works", async () => {
  const board = await newBoard();
  await call("card.add", { text: "kept" }, { board });
  const before = [await count(board, "files"), (await call("events.wait", { since: 0, seconds: 0 }, { board })).next];
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const { error } = await call("card.add", { text: "TRAP" }, { board, status: 500 });
  expect(error).toBe("Tissue stopped during card.add. Nothing was changed.");
  expect(errors).toHaveBeenCalledOnce();
  errors.mockRestore();
  expect(await hasEngine(board)).toBe(false);
  expect(await texts(board)).toEqual(["kept"]);
  expect([await count(board, "files"), (await call("events.wait", { since: 0, seconds: 0 }, { board })).next]).toEqual(before);
  await call("card.add", { text: "after" }, { board });
  expect(await texts(board)).toEqual(["kept", "after"]);
});

it("a refusal commits what was done before it, as natively", async () => {
  const board = await newBoard();
  await call("card.add", {}, { board, agent: "bo", status: 400 });
  await evictDurableObject(stub(board));
  expect((await call("agents.list", {}, { board })).agents.map((a: { name: string }) => a.name)).toEqual(["bo"]);
});

it("objects that die during a run cost no call, and no call is done twice", async () => {
  const board = await newBoard(), sent = Array.from({ length: 40 }, (_, i) => `${i}`);
  const run = (async () => {
    for (const text of sent) await call("card.add", { text }, { board });
  })();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 15));
    await abortAllDurableObjects();
  }
  await run;
  errors.mockRestore();
  expect(await texts(board)).toEqual(sent);
});

it("a repeated request with the same key changes nothing and gets the same answer", async () => {
  const board = await newBoard(), id = "request-0001";
  const first = await call("card.add", { text: "once" }, { board, id });
  await evictDurableObject(stub(board));
  expect(await call("card.add", { text: "once" }, { board, id })).toEqual(first);
  expect(await texts(board)).toEqual(["once"]);
  await call("card.add", { text: "other" }, { board, id, status: 409 });
  await call("card.add", { text: "x" }, { board, id: "../../etc", status: 400 });
  vi.spyOn(console, "error").mockImplementationOnce(() => {});
  await call("card.add", { text: "TRAP" }, { board, id: "request-0002", status: 500 });
  expect(await replies(board)).toBe(1);
});

it("the alarm drops what has expired, and rings again for the rest", async () => {
  const board = await newBoard();
  const alarmAt = () => runInDurableObject(stub(board), (_, s) => s.storage.getAlarm());
  expect(await alarmAt()).toBeNull();
  await call("agent.claim", { targetId: "short", ttlSeconds: 1 }, { board, agent: "ada" });
  const first = (await alarmAt())!;
  expect(first - Date.now()).toBeLessThanOrEqual(1100);
  await call("agent.claim", { targetId: "long", ttlSeconds: 500 }, { board, agent: "ada" });
  expect(await alarmAt()).toBe(first);
  await new Promise((r) => setTimeout(r, 1050));
  await runDurableObjectAlarm(stub(board)); // or it rang by itself
  expect((await call("agents.list", {}, { board })).claims.map((c: { target: string }) => c.target)).toEqual(["long"]);
  const second = (await alarmAt())!;
  expect(second).toBeGreaterThan(Date.now() + 400_000);
  // At-least-once: a second ring at a time when nothing is due.
  await evictDurableObject(stub(board));
  expect(await runDurableObjectAlarm(stub(board))).toBe(true);
  expect((await alarmAt())! - second).toBeLessThan(1000);
  expect((await call("agents.list", {}, { board })).claims.length).toBe(1);
});

it("answers kept for repeated requests go after an hour", async () => {
  const board = await newBoard(), HOUR = 3_600_000, hour = Math.floor(Date.now() / HOUR);
  for (const id of ["request-old", "request-an-hour", "request-new"]) await call("card.add", { text: id }, { board, id });
  await runInDurableObject(stub(board), (o, { storage: { kv, sql } }) => {
    for (const [key, reply] of [...kv.list({ prefix: "reply:" })] as [string, any][]) {
      const id = key.split(":")[2]!, ago = { "request-old": 2, "request-an-hour": 1 }[id];
      if (ago) kv.delete(key), kv.put(`reply:${hour - ago}:${id}`, reply);
    }
    // As older versions kept them.
    for (const [id, changed] of [["file-old", Date.now() - HOUR], ["file-new", Date.now()]] as const) {
      const whole = `${JSON.stringify({ of: "x", status: 200, headers: {} })}\n{}`;
      (o as any).files.write(`/kept/replies/${id}`, new TextEncoder().encode(whole), changed);
    }
    void sql;
  });
  expect(await runDurableObjectAlarm(stub(board))).toBe(true);
  expect([await replies(board), await count(board, "files WHERE parent = '/kept/replies'")]).toEqual([2, 1]);
  await call("card.add", { text: "other" }, { board, id: "file-new", status: 409 }); // it is known
  expect((await call("card.add", { text: "request-an-hour" }, { board, id: "request-an-hour" })).text).toBe("request-an-hour");
  await runInDurableObject(stub(board), async (_, s) => expect(await s.storage.getAlarm()).toBeGreaterThan(Date.now() + 3_500_000));
  expect((await call("card.add", { text: "request-new" }, { board, id: "request-new" })).text).toBe("request-new");
  expect(await texts(board)).toEqual(["request-old", "request-an-hour", "request-new"]);
});

it("a large answer is kept too, and the saved hub has blanks at its end that nobody sees", async () => {
  const board = await newBoard(), text = "x".repeat(2_500_000), id = "request-large";
  const first = await call("card.add", { text }, { board, id });
  await evictDurableObject(stub(board));
  expect(await call("card.add", { text }, { board, id })).toEqual(first);
  expect([await replies(board), (await texts(board)).length]).toEqual([0, 1]);
  const saved = () => runInDurableObject(stub(board), (o) => { const { files } = o as any, { entry } = files.find("/kept/hub.json"); return { ...entry, text: new TextDecoder().decode(files.read(entry)) as string }; });
  const before = await saved();
  await call("agent.claim", { targetId: "x" }, { board, agent: "ada" });
  const after = await saved();
  expect([before.size % 4096, after.size, after.changed, after.text === before.text]).toEqual([0, before.size, before.changed, false]);
  expect(JSON.parse(after.text).default.claims).toHaveLength(1);
});

it("starts the wasm anew between calls when its memory is large", async () => {
  const board = await newBoard();
  await call("card.add", { text: "small" }, { board });
  expect(await hasEngine(board)).toBe(true);
  await call("card.add", { text: "GROW" }, { board });
  expect(await hasEngine(board)).toBe(false);
  expect(await texts(board)).toEqual(["small", "GROW"]);
});

it("a deleted board is empty, and nobody gets to it", async () => {
  const board = await newBoard();
  await call("card.add", { text: "x" }, { board, agent: "ada" });
  expect(await call("boards.delete", { board })).toEqual({ deleted: board });
  expect((await call("board.get", {}, { board, status: 410 })).error).toContain("was deleted");
  await runInDurableObject(stub(board), async (_, s) => {
    expect(s.storage.sql.databaseSize).toBeLessThan(20_000);
    expect(await s.storage.getAlarm()).toBeNull();
  });
  // Somebody who had found the board before it went
  expect((await stub(board).run({ op: "board.get", project: null, agent: null }, new Uint8Array(0))).response.status).toBe(410);
  expect(await call("boards.delete", { board })).toEqual({ deleted: board });
});

it("the fonts are on the disk that Napkin sees", async () => {
  expect((await call("fonts.list", {}, { board: await newBoard() })).fonts).toContain("Inter-Variable.ttf");
});

it("an alarm that could not be set is set by the next call that wants one", async () => {
  const board = await newBoard();
  await runInDurableObject(stub(board), async (o, { storage }) => {
    const wakeAt = (at: number) => (o as any).wakeAt(at) as Promise<void>, at = Date.now() + 60_000;
    vi.spyOn(storage, "setAlarm").mockRejectedValueOnce(new Error("no alarm"));
    await expect(wakeAt(at)).rejects.toThrow("no alarm");
    await wakeAt(at + 1000);
    expect(await storage.getAlarm()).toBe(at + 1000);
  });
});

it("a large file that is read is let go of when the reading fails in the middle", async () => {
  const board = await newBoard();
  expect((await send(`/files/default/a.pdf?board=${board}`, { method: "PUT", body: new Uint8Array(5 * 1024 * 1024) })).status).toBe(200);
  await runInDurableObject(stub(board), async (o, { storage }) => {
    const { response } = await (o as Board).run({ op: "file.read", project: null, agent: null }, new TextEncoder().encode('{"path":"a.pdf","encoding":"base64"}'));
    const reader = response.body!.getReader(), held = () => (o as any).images.held.size;
    await reader.read();
    expect(held()).toBe(1);
    storage.sql.exec("DELETE FROM parts WHERE part = 3");
    await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow("is damaged");
    expect(held()).toBe(0);
  });
});
