import { createHash } from "node:crypto";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { call, newBoard, send, stub, TOKEN, URL_ } from "./helpers";

afterEach(() => vi.restoreAllMocks());
const post = (path: string, body: BodyInit = "{}", headers: Record<string, string> = {}, token: string | null = TOKEN) => send(path, { method: "POST", body, headers }, token);

it("without the token everything but the page and the sign-in is 401", async () => {
  const closed: [string, string][] = [
    ["GET", "/api/events"], ["GET", "/render/default/1A"], ["GET", "/media/default/a.png"], ["GET", "/export/default/a.pdf"], ["GET", "/nothing"], ["GET", "/app.js/"],
    ["POST", "/api/nothing"], ["PUT", "/files/default/a.html"], ["POST", "/api/boards.create"], ["POST", "/api/boards.delete"],
    ...["boards.list", "board.use", "board.get", "file.read", "mention.wait"].map((op) => ["POST", `/api/${op}`] as [string, string]),
  ];
  for (const [method, path] of closed) {
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }, { "x-canvas-token": `${TOKEN}x` }, { cookie: `canvas_session=${TOKEN}` }, { cookie: "canvas_session=" }] as Record<string, string>[]) {
      const r = await send(path, { method, headers, body: method === "GET" ? undefined : "{}" }, null);
      expect(r.status, `${method} ${path} ${JSON.stringify(headers)}`).toBe(401);
      expect(await r.json()).toEqual({ authRequired: true, error: "Authentication required" });
    }
  }
  for (const path of ["/", "/app.css", "/app.js", "/health", "/api/auth/me"]) {
    const r = await send(path, {}, null);
    expect(r.status, path).toBe(200);
    await r.body?.cancel();
  }
});

it("signs in with a cookie that is not the token", async () => {
  const wrong = await post("/api/auth/login", '{"token":"nope"}', {}, null);
  expect([wrong.status, await wrong.json(), wrong.headers.get("set-cookie")]).toEqual([401, { authRequired: true, error: "Invalid token" }, null]);
  for (const bad of ["null", "", "{", '{"token":5}', '{"token":null}']) expect((await post("/api/auth/login", bad, {}, null)).status, bad).toBe(400);

  const good = await post("/api/auth/login", JSON.stringify({ token: ` ${TOKEN} ` }), {}, null);
  expect([good.status, await good.json()]).toEqual([200, { authRequired: true, authenticated: true, ok: true }]);
  const cookie = good.headers.get("set-cookie")!;
  expect(cookie).toMatch(/^canvas_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  expect(cookie).not.toContain(TOKEN);
  const me = (headers = {}) => send("/api/auth/me", { headers }, null).then((r) => r.json());
  expect(await me()).toEqual({ authRequired: true, authenticated: false, defaultProject: "default", ok: true, publicUrl: null });
  expect(await me({ cookie: `a=b; ${cookie.split(";")[0]}` })).toMatchObject({ authenticated: true, board: expect.stringMatching(/^[0-9a-f]{12}$/) });
  expect((await post("/api/board.get", "{}", { cookie: cookie.split(";")[0]! }, null)).status).toBe(200);
  expect((await post("/api/board.get", "{}", { "x-canvas-token": TOKEN }, null)).status).toBe(200);
  const plain = await exports.default.fetch("http://localhost:8787/api/auth/login", { method: "POST", body: JSON.stringify({ token: TOKEN }) });
  expect(plain.headers.get("set-cookie")).not.toContain("Secure");
  expect((await post("/api/auth/logout", "", {}, null)).headers.get("set-cookie")).toContain("Max-Age=0");
});

it("another site's page may not ask, with or without the cookie", async () => {
  for (const origin of ["https://evil.example", "null", "https://board.test.evil.example", "https://board.test:444"]) expect((await post("/api/board.get", "{}", { origin })).status, origin).toBe(403);
  expect((await post("/api/board.get", "{}", { origin: URL_ })).status).toBe(200);
  const preflight = await send("/api/board.get", { method: "OPTIONS", headers: { origin: URL_ } }, null);
  expect([preflight.status, preflight.headers.get("access-control-allow-origin")]).toEqual([204, null]);
});

it("serves the page with its headers", async () => {
  const page = await send("/", {}, null), body = await page.text();
  expect(body).toContain("<!");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  for (const [path, type] of [["/", "text/html"], ["/app.css", "text/css"], ["/app.js", "text/javascript"]]) {
    const r = await send(path!, { method: "HEAD" }, null);
    expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options"), r.headers.get("cache-control"), await r.text()]).toEqual([200, `${type}; charset=utf-8`, "nosniff", "no-cache", ""]);
  }
  const wrong = await send("/", { method: "DELETE" });
  expect([wrong.status, wrong.headers.get("allow")]).toEqual([405, "GET,HEAD"]);
  expect((await send("/api/board.get")).headers.get("allow")).toBe("POST");
});

it("a request names its board by address, header, name or folder", async () => {
  const id = await newBoard(), { boards } = await call("boards.list", {}, { board: id });
  const mine = boards.find((b: { id: string }) => b.id === id);
  expect(mine).toEqual({ agents: [], folder: `/boards/${id}`, id, inFront: false, name: mine.name, project: "default", yours: true });
  const front = boards.find((b: { inFront: boolean }) => b.inFront).id;
  const from = async (path: string, headers = {}) => {
    const r = await post(path, "{}", headers);
    await r.body?.cancel();
    return r.headers.get("x-canvas-board");
  };
  expect(await from("/api/board.get")).toBe(front);
  expect(await from("/api/board.get", { "x-canvas-board": id })).toBe(id);
  expect(await from(`/api/board.get?board=${id}`, { "x-canvas-board": front })).toBe(id);
  expect(await from("/api/board.get", { "x-canvas-board": mine.name.toUpperCase() })).toBe(id);
  expect(await from("/api/board.get", { "x-canvas-board": `/boards/${id}/` })).toBe(id);
  expect(await from("/api/board.get", { "x-canvas-board": `${URL_}/?board=${id}` })).toBe(id);
  expect((await call("board.get", {}, { board: "nobody", status: 410 })).error).toContain('"nobody" is not open');
});

it("board.use takes the agent along", async () => {
  const [a, b] = [await newBoard(), await newBoard()];
  await call("board.get", {}, { board: a, agent: "ada" });
  const r = await post("/api/board.use", JSON.stringify({ board: b }), { "x-canvas-board": a, "x-canvas-agent": "ada" });
  expect(r.headers.get("x-canvas-board")).toBe(b);
  expect(await r.json()).toMatchObject({ board: { id: b, agents: ["ada"] } });
  expect((await call("agents.list", {}, { board: a })).agents).toEqual([]);
  await call("board.use", { board: " " }, { status: 400 });
  await call("board.use", { board: "nobody" }, { status: 410 });
});

it("boards are made, renamed, put in front and deleted", async () => {
  const before = (await call("boards.list")).boards.find((b: { inFront: boolean }) => b.inFront).id;
  const { board } = await call("boards.create", { name: " Plan B " });
  expect(board).toMatchObject({ name: "Plan B", inFront: false });
  await call("boards.create", { name: "plan b" }, { status: 409 });
  for (const name of ["", " ", "a/b", "x".repeat(81), "a\nb"]) await call("boards.create", { name }, { status: 400 });
  expect((await call("boards.rename", { board: board.id, name: "Plan C" })).board.name).toBe("Plan C");
  expect((await call("boards.front", { board: "plan c" })).board.inFront).toBe(true);
  await call("boards.delete", { board: board.id });
  expect((await call("boards.list")).boards.find((b: { inFront: boolean }) => b.inFront).id).toBe(before);
});

it("no path leads out of a folder", async () => {
  const bad = [
    "/media/default/..%2f..%2fboard.json", "/media/default/%2e%2e%2fboard.json", "/media/default/..%5cx", "/media/default/a%00.png", "/media/default/.hidden", `/media/default/${"a".repeat(256)}`,
    "/export/default/..%2fx.pdf",
  ];
  for (const path of bad) expect((await send(path)).status, path).toBe(400);
  // As natively, a card's name is looked up on the board, whatever it is, and no folder has such a name.
  for (const path of [`/render/default/${"a".repeat(3000)}`, "/render/default/a%00b", "/render/default/..%2f..%2fboard.json", `/media/${"p".repeat(65)}/a.png`]) expect((await send(path)).status, path).toBe(404);
  // These are settled by the URL itself, before anybody looks: they name no route.
  for (const path of ["/media/default/../board.json", "/media/default/%2e%2e/board.json", "/media/%2E%2e/%2e%2e/etc/passwd"]) expect((await send(path)).status, path).toBe(404);
  const utf8 = await send("/media/default/%ff.png");
  expect([utf8.status, await utf8.text()]).toEqual([400, "Invalid URL: Invalid UTF-8 in `file`"]);
  expect((await send("/media/a%20b/x.png")).status).toBe(400);
  for (const path of ["..%2fx.html", ".canvas-data/x.html", "a/.hidden/x.html", "a%00.html", "a%5cb.html", "board.json", "x.exe", "x", "a//b.html", `${"é".repeat(130)}.html`, "a/%2e%2e%2fb.html", `${"a/".repeat(17)}b.html`]) {
    expect((await send(`/files/default/${path}`, { method: "PUT", body: "x" })).status, path).toBe(400);
  }
});

it("uploads become files, and pages become cards", async () => {
  const board = await newBoard(), put = (path: string, body: BodyInit) => send(`/files/default/${path}?board=${board}`, { method: "PUT", body });
  expect(await (await put("deck/a%20b.html", "<p>hi")).json()).toEqual({ bytes: 5, path: "deck/a b.html", revision: createHash("sha256").update("<p>hi").digest("hex") });
  expect((await call("board.get", {}, { board })).cards.map((c: { text: string }) => c.text)).toEqual([`/boards/${board}/deck/a b.html`]);
  expect((await put("deck/a%20b.html/x.html", "x")).status).toBe(400);
  expect((await put("big.png", new Uint8Array(3_000_000))).status).toBe(200);
  expect(await call("file.read", { path: "big.png" }, { board })).toEqual({ bytes: 3_000_000, path: "big.png" });
});

it("bodies that are too large never reach a board", async () => {
  const board = await newBoard(), run = vi.spyOn(env.BOARD, "getByName");
  const stream = (n: number) => new ReadableStream({ start(c) { for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } });
  for (const body of [new Uint8Array(8 * 1024 * 1024 + 1), stream(9)]) {
    const r = await post(`/api/card.add?board=${board}`, body);
    expect([r.status, await r.text()]).toEqual([413, "Failed to buffer the request body: length limit exceeded"]);
  }
  expect((await send(`/files/default/a.png?board=${board}`, { method: "PUT", body: stream(21) })).status).toBe(413);
  expect((await post("/api/auth/login", stream(1), {}, null)).status).toBe(413);
  expect(run).not.toHaveBeenCalled();
});

it("wrong requests are refused in the Worker", async () => {
  expect((await call("nothing", {}, { status: 404 })).error).toContain("Unknown operation `nothing`. Operations: boards.list, board.use");
  await call("board.get", {}, { project: "p".repeat(65), status: 400 });
  expect((await send("/api/a/b")).status).toBe(404);
  expect((await post("/api/board.get", "[1", {})).status).toBe(400);
  const agent = await post("/api/board.get", "{}", { "x-canvas-agent": "h\u00e9" });
  expect([agent.status, await agent.json()]).toEqual([400, { error: "The X-Canvas-Agent header must be plain ASCII" }]);
  const twice = await send("/export/default/a.pdf?cardIds=1&cardIds=2");
  expect([twice.status, await twice.text()]).toEqual([400, "Failed to deserialize query string: duplicate field `cardIds`"]);
});

it("pictures keep their headers and answer 304", async () => {
  const board = await newBoard(), { id } = await call("card.add", { text: "x" }, { board });
  const path = `/render/default/${id}?scale=2&board=${board}`, r = await send(path);
  expect([r.status, r.headers.get("content-type"), await r.text()]).toEqual([200, "image/png", `render of ${id} at 2`]);
  const again = await send(path, { headers: { "if-none-match": r.headers.get("etag")! } });
  expect([again.status, await again.text()]).toEqual([304, ""]);
  expect((await send("/media/default/none.png")).status).toBe(404);
});

it("fonts come from Google and from nowhere else", async () => {
  const asked: string[] = [];
  const answers: Record<string, () => Response> = {
    "https://fonts.googleapis.com/css2?family=Good": () => new Response("a{src:url(https://fonts.gstatic.com/1.ttf)}b{src:url(https://fonts.gstatic.com/2.ttf)}"),
    "https://fonts.googleapis.com/css2?family=Evil": () => new Response("a{src:url(https://evil.example/1.ttf)}b{src:url(http://fonts.gstatic.com/1.ttf)}"),
    "https://fonts.googleapis.com/css2?family=Away": () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    "https://fonts.googleapis.com/css2?family=Huge": () => new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
    "https://fonts.googleapis.com/css2?family=None": () => new Response("no", { status: 400 }),
    "https://fonts.gstatic.com/1.ttf": () => new Response(null, { status: 302, headers: { location: "/moved.ttf" } }),
    "https://fonts.gstatic.com/moved.ttf": () => new Response("12345"),
    "https://fonts.gstatic.com/2.ttf": () => new Response("123"),
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    asked.push(url);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    return answers[url]?.() ?? new Response("?", { status: 599 });
  });
  const board = await newBoard();
  expect(await call("font.install", { family: "Good" }, { board })).toEqual({ family: "Good", files: [5, 3] });
  await call("font.install", { family: "None" }, { board, status: 404 });
  for (const family of ["Evil", "Away", "Huge"]) await call("font.install", { family }, { board, status: 500 });
  expect(asked.filter((u) => !/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(u))).toEqual([]);
});

it("the token is in no answer, no log and no board", async () => {
  const logs: string[] = [];
  for (const level of ["log", "error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation((...said) => void logs.push(said.join(" ")));
  const board = await newBoard();
  const answers = [
    await post("/api/auth/login", JSON.stringify({ token: TOKEN }), {}, null), await send("/api/auth/me"), await send("/health"), await post("/api/boards.list"),
    await post(`/api/card.add?board=${board}`, '{"text":"TRAP"}'), await post("/api/nothing"), await send(`/media/default/x.png?board=${board}`),
  ];
  vi.spyOn(env.BOARD, "getByName").mockImplementation(() => { throw new Error("broken"); });
  const broken = await post(`/api/board.get?board=${board}`);
  expect([broken.status, await broken.clone().json()]).toEqual([503, { error: "The board did not answer. Look at it before you repeat a change." }]);
  vi.mocked(env.BOARD.getByName).mockRestore();
  const said = (await Promise.all([...answers, broken].map(async (r) => JSON.stringify([...r.headers]) + (await r.text())))).join("\n");
  expect(said + logs.join("\n")).not.toContain(TOKEN);
  expect(logs.length).toBeGreaterThan(1);
  await runInDurableObject(stub(board), (_, s) => {
    const stored = s.storage.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM parts").toArray().map((r) => new TextDecoder().decode(r.data)).join("");
    expect(stored).not.toContain(TOKEN);
  });
});
