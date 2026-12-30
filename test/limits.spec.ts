// What a stranger learns, and how much one caller may ask for. On the stand-in; test/real.spec.ts has what only the real wasm can show.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { call, newBoard, send, stub, TOKEN } from "./helpers";

const said = async (r: Response) => [r.status, r.headers.get("x-canvas-board"), await r.text()];

it("a stranger does not learn which boards there are", async () => {
  const { board } = await call("boards.create", { name: "Secret Client" });
  for (const [path, headers] of [["/", {}], ["/?board=secret%20client", {}], ["/health", { "x-canvas-board": "Secret Client" }], ["/?board=nonesuch", {}], ["/licenses", {}]] as [string, Record<string, string>][]) {
    const init = { method: "POST", headers };
    expect(await said(await send(path, init, null)), path).toEqual([405, null, ""]);
    expect(await said(await send(path, init, "a-wrong-token-of-24-letters")), path).toEqual([405, null, ""]);
  }
  expect((await send("/?board=secret%20client", { method: "POST" })).headers.get("x-canvas-board")).toBe(board.id);
});

it("what agents say about themselves is at most 64 KB", async () => {
  const board = await newBoard(), text = "n".repeat(65536);
  for (const op of ["agent.join", "agent.cursor", "agent.claim", "agent.broadcast", "selection.set"]) {
    expect((await send(`/api/${op}?board=${board}`, { method: "POST", body: JSON.stringify({ note: text }) })).status, op).toBe(413);
  }
  await call("card.add", { text }, { board });
});

it("a file.read of a large file does not go through the wasm", async () => {
  const board = await newBoard(), bytes = new Uint8Array(20 * 1024 * 1024).map((_, i) => (i * 7 + (i >> 11)) & 255);
  for (const [size, project] of [[4 * 1024 * 1024, "default"], [12 * 1024 * 1024 + 1, "deck"], [bytes.length, "deck"]] as const) {
    const put = await send(`/files/${project}/img/a b.png?board=${board}`, { method: "PUT", body: bytes.subarray(0, size) });
    const { revision } = await put.json<{ revision: string }>();
    const got = await call("file.read", { path: "img/a b.png", encoding: "base64", project }, { board });
    expect({ ...got, content: 0 }).toEqual({ path: "img/a b.png", encoding: "base64", bytes: size, revision, content: 0 });
    expect(Buffer.from(got.content, "base64").equals(bytes.subarray(0, size))).toBe(true);
  }
});

it("only so many sign-ins in a minute from one address", async () => {
  const from = (ip: string, token: string) => send("/api/auth/login", { method: "POST", body: JSON.stringify({ token }), headers: { "cf-connecting-ip": ip } }, null);
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => from("192.0.2.1", `guess ${i}`)));
  expect(all.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(20);
  // The right one is refused too, or a guess would still show.
  expect((await from("192.0.2.1", TOKEN)).status).toBe(429);
  expect((await from("192.0.2.2", TOKEN)).status).toBe(200);
});

it("a token that is too short is refused", async () => {
  const { default: app } = await import("../src/worker");
  const status = async (TISSUE_TOKEN: string) => (await (app.fetch!(new Request("https://board.test/health") as never, { ...env, TISSUE_TOKEN } as never) as Promise<Response>)).status;
  expect([await status("a".repeat(23)), await status("a".repeat(24))]).toEqual([503, 200]);
});

it("the licences are there for everybody, and the page's files say where", async () => {
  const r = await send("/licenses", {}, null), text = await r.text();
  expect([r.status, r.headers.get("content-type")]).toEqual([200, "text/plain; charset=utf-8"]);
  for (const part of ["Copyright (c) 2026 The napkin-canvas contributors", "Copyright (c) 2026 Anomaly", "HarfBuzz", "FreeType", "SIL OPEN FONT LICENSE", "The Inter Project Authors", "UNICODE LICENSE V3"]) expect(text, part).toContain(part);
  for (const path of ["/", "/app.js", "/app.css"]) expect((await (await send(path, {}, null)).text()).slice(0, 200), path).toContain("/licenses");
});

it("a board whose saved hub does not open is not lost for a hub that opens", async () => {
  // Any other reason still fails, and drops nothing.
  const board = await newBoard();
  await call("agent.broadcast", { text: "kept" }, { board });
  const kept = await runInDurableObject(stub(board), (o) => (o as any).hub as string);
  await runInDurableObject(stub(board), (o) => {
    (o as any).engine = null;
    (o as any).files.read = () => { throw new Error("no disk"); };
  });
  expect((await send(`/api/board.get?board=${board}`, { method: "POST" })).status).toBe(500);
  await runInDurableObject(stub(board), (o) => void delete (o as any).files.read);
  await call("board.get", {}, { board });
  expect(await runInDurableObject(stub(board), (o) => (o as any).hub)).toBe(kept);
});
