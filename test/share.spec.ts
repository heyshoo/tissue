// View-only share links, as docs/SHARE-LINKS.md describes them, on the stand-in.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { OPERATIONS } from "../src/worker";
import { call, newBoard, send, sleep, stub } from "./helpers";
import { Board } from "../src/board";
import { inside } from "./pages";

/** With the token, a link of one board; the secret is the one and only time it is shown. */
async function link(board: string, project?: string) {
  const { share, url } = await call("share.create", {}, { board, ...(project && { project }) });
  return { share, secret: url.split("/s/")[1]! };
}
const asVisitor = (path: string, init: RequestInit = {}) => send(path, init, null);
const post = (path: string, body: object = {}) => asVisitor(path, { method: "POST", body: JSON.stringify(body) });
const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "0" ? "1" : "0") + s.slice(i + 1);

it("a link shows one board, and is dead once withdrawn", async () => {
  const board = await newBoard();
  await call("card.add", { kind: "text", text: "hello" }, { board });
  const { share, secret } = await link(board);
  const me = await asVisitor(`/api/auth/me?board=${secret}`);
  expect([me.status, await me.json()]).toEqual([200, { authRequired: false, authenticated: true, board: secret, defaultProject: "default", ok: true, publicUrl: null }]);
  const got = await post(`/api/board.get?board=${secret}`);
  expect([got.status, (await got.json() as { cards: { text: string }[] }).cards.map((c) => c.text)]).toEqual([200, ["hello"]]);
  await call("share.withdraw", { id: share.id }, { board });
  expect((await asVisitor(`/api/auth/me?board=${secret}`)).status).toBe(404);
  expect((await post(`/api/board.get?board=${secret}`)).status).toBe(404);
  // Withdrawing again is the same answer; an unknown id is 404.
  expect((await call("share.withdraw", { id: share.id }, { board })).withdrawn).toBe(share.id);
  await call("share.withdraw", { id: "nobody" }, { board, status: 404 });
});

it("a guessed secret opens nothing", async () => {
  const board = await newBoard();
  const { secret } = await link(board);
  for (const guess of [flip(secret, 0), flip(secret, 63), "a".repeat(64), secret.slice(0, 63), `${secret}0`, secret.slice(0, 32), secret.slice(0, 8)]) {
    const answer = await asVisitor(`/api/auth/me?board=${guess}`);
    const json = await answer.json() as { authenticated?: boolean; board?: string };
    expect(answer.status === 404 || (json.authenticated === false && !json.board), guess).toBe(true);
  }
});

it("a link stays on its board and in its project", async () => {
  const mine = await newBoard(), other = await newBoard();
  await call("card.add", { kind: "text", text: "mine" }, { board: mine });
  const theirs = await call("card.add", { kind: "text", text: "theirs" }, { board: other });
  const { secret } = await link(mine);
  // Another board in the address, the body or the header does not move the link.
  for (const answer of [
    await post(`/api/board.get?board=${secret}&board=${other}`),
    await asVisitor(`/api/board.get?board=${secret}`, { method: "POST", body: JSON.stringify({ board: other }), headers: { "x-canvas-board": other } }),
  ]) {
    const json = await answer.json() as { cards: { id: string; text: string }[] };
    expect(answer.status).toBe(200);
    expect(json.cards.map((c) => c.text)).toEqual(["mine"]);
    expect(json.cards.some((c) => c.id === theirs.id)).toBe(false);
  }
  // The link's own board id is not a token, and another board is not a link.
  expect((await post(`/api/board.get?board=${other}`)).status).toBe(401);
  expect((await asVisitor(`/render/default/${theirs.id}?board=${secret}`)).status).toBe(404);
  // Another project is refused; a project in the body is ignored.
  expect((await post(`/api/board.get?project=second&board=${secret}`)).status).toBe(403);
  expect((await asVisitor(`/render/second/${theirs.id}?board=${secret}`)).status).toBe(403);
  expect((await post(`/api/board.get?board=${secret}`, { project: "second" })).status).toBe(200);
});

it("every operation but board.get is refused", async () => {
  const board = await newBoard();
  const { secret } = await link(board);
  for (const op of [...OPERATIONS.filter((one) => one !== "board.get"), "share.create", "share.list", "share.withdraw", "boards.delete", "no.such.operation"]) {
    expect((await post(`/api/${op}?board=${secret}`)).status, op).toBe(403);
  }
});

it("notes, paths and agent names are absent from every answer", async () => {
  const board = await newBoard();
  const text = await call("card.add", { kind: "text", text: "visible" }, { board });
  const art = await call("card.add", { kind: "artboard", text: "art", htmlPath: "/boards/x/secret-folder/page.html", revision: "rev", updatedBy: "secretagent" }, { board });
  const note = await call("card.add", { kind: "note", text: "@secretagent notehush", picked: "secretagent", answered: ["secretagent"] }, { board, agent: "secretagent" });
  const idea = await call("card.add", { kind: "idea", text: "@secretagent ideahush" }, { board });
  const image = await call("card.add", { kind: "image", text: "dot", image: "/boards/x/secret-folder/pic.png" }, { board });
  await call("connect", { from: text.id, to: art.id }, { board });
  await call("connect", { from: note.id, to: text.id }, { board });
  const { secret } = await link(board);
  const answer = await post(`/api/board.get?board=${secret}`);
  const said = await answer.text();
  for (const word of ["secret-folder", "secretagent", "notehush", "ideahush", "htmlPath", "updatedBy", "picked", "answered", "notes", "mentions"]) expect(said, word).not.toContain(word);
  const json = JSON.parse(said) as { cards: { id: string; image?: string }[]; edges: object[]; agents?: unknown };
  expect(json.cards.map((c) => c.id).sort()).toEqual([text.id, art.id, image.id].sort());
  expect(json.cards.find((c) => c.id === image.id)!.image).toBe("picture.png");
  expect(json.edges).toEqual([{ id: expect.any(String), from: text.id, to: art.id }]);
  expect(json.agents).toBeUndefined();
  expect([note.id, idea.id].some((id) => said.includes(id))).toBe(false);
});

it("a picture that failed says whether to ask again, and not why", async () => {
  const board = await newBoard(), { secret } = await link(board);
  const { id } = await call("card.add", { kind: "artboard", text: "art" }, { board });
  for (const [status, theirs] of [[500, 503], [503, 503], [422, 404], [400, 404]]) {
    await runInDurableObject(stub(board), (o) => { (o as any).draw = async () => new Response(JSON.stringify({ error: "in /boards/secret-folder" }), { status }); });
    const got = await asVisitor(`/render/default/${id}?scale=1&board=${secret}`);
    expect([got.status, (await got.text()).includes("secret-folder")], `${status}`).toEqual([theirs, false]);
  }
});

it("a visitor may ask again when the board could not say which cards there are, and not for one that is hidden or gone", async () => {
  const board = await newBoard(), { secret } = await link(board);
  const { id } = await call("card.add", { kind: "artboard", text: "art" }, { board }), note = await call("card.add", { kind: "note", text: "hush" }, { board });
  const status = async (card: string) => (await asVisitor(`/render/default/${card}?scale=1&board=${secret}`)).status;
  await runInDurableObject(stub(board), (o) => {
    const it = o as any;
    it.draw = async () => new Response("png");
    it.shown = null;
    it.run = async () => ({ response: new Response(JSON.stringify({ error: "in /boards/secret-folder" }), { status: it.fails }), wants: [] });
  });
  for (const [fails, theirs] of [[500, 503], [503, 503], [410, 404], [404, 404]]) {
    await runInDurableObject(stub(board), (o) => { (o as any).fails = fails; });
    expect(await status(id), `${fails}`).toBe(theirs);
  }
  await runInDurableObject(stub(board), (o) => { delete (o as any).run; });
  expect([await status(id), await status(note.id), await status("nobody")]).toEqual([200, 404, 404]);
});

it("a link still works when its board could not be read for a moment", async () => {
  const board = await newBoard(), { secret } = await link(board);
  const status = async () => (await asVisitor(`/api/board.get?board=${secret}`, { method: "POST", body: "{}" })).status;
  const run = Board.prototype.run;
  try {
    for (const [fails, theirs] of [[500, 503], [410, 404]] as const) {
      Board.prototype.run = async () => ({ response: new Response(JSON.stringify({ error: "in /boards/secret-folder" }), { status: fails }), wants: [] }) as any;
      expect(await status(), `${fails}`).toBe(theirs);
    }
  } finally {
    Board.prototype.run = run;
  }
  expect(await status()).toBe(200);
});

it("another file on an image card is another revision, which tells nothing of the file", async () => {
  const board = await newBoard(), { secret } = await link(board);
  const { id } = await call("card.add", { kind: "image", text: "dot", image: "/boards/x/secret-folder/pic.png" }, { board });
  const seen = async () => (await (await post(`/api/board.get?board=${secret}`)).json() as { cards: { id: string; revision?: string }[] }).cards.find((c) => c.id === id)!.revision;
  const before = await seen();
  await inside(board, (o) => void (o.pictures.looks = () => ({ [id]: 1 }))); // the stand-in's cards have no pictures
  expect([before, await seen()]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
  expect(await seen()).not.toBe(before);
});

it("withdrawing a link ends its stream, and only its own", async () => {
  const board = await newBoard();
  await call("card.add", { kind: "text", text: "x" }, { board });
  const first = await link(board), second = await link(board);
  const a = await asVisitor(`/api/events?project=default&board=${first.secret}`), b = await asVisitor(`/api/events?project=default&board=${second.secret}`);
  expect([a.status, b.status]).toEqual([200, 200]);
  const ra = a.body!.getReader(), rb = b.body!.getReader();
  expect(new TextDecoder().decode((await ra.read()).value)).toContain("event: board");
  await rb.read();
  await call("share.withdraw", { id: second.share.id }, { board });
  const ended = await Promise.race([(async () => { for (;;) if ((await rb.read()).done) return true; })(), sleep(5000).then(() => false)]);
  expect(ended).toBe(true);
  expect(await Promise.race([ra.read().then(() => true), sleep(300).then(() => false)])).toBe(false);
  await ra.cancel();
});

it("a deleted board ends its links", async () => {
  const board = await newBoard();
  const { secret } = await link(board);
  expect((await post(`/api/board.get?board=${secret}`)).status).toBe(200);
  await call("boards.delete", { board });
  expect((await post(`/api/board.get?board=${secret}`)).status).toBe(404);
  expect((await call("share.list")).shares.some((s: { board: string }) => s.board === board)).toBe(false);
});

it("the link's page hides the controls, and a name cannot look like a link", async () => {
  const { secret } = await link(await newBoard());
  const start = await asVisitor(`/s/${secret}`, { redirect: "manual" }), page = await asVisitor(`/s?board=${secret}`);
  expect([start.status, start.headers.get("location")]).toEqual([303, `/s?board=${secret}`]);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("/app.js");
  expect(html).toContain("/view.css");
  for (const r of [start, page]) {
    expect(r.headers.get("x-robots-tag")).toContain("noindex");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toContain("no-store");
  }
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const css = await asVisitor("/view.css");
  expect([css.status, css.headers.get("content-type")]).toEqual([200, "text/css; charset=utf-8"]);
  const style = await css.text();
  expect(style).toContain("pointer-events");
  expect(style).toMatch(/\.artboard-retry[^{]*\{ display: none/); // it could not be pressed
  expect((await call("boards.create", { name: "a".repeat(64) }, { status: 400 })).error).toContain("64 hexadecimal");
});

/** What the page brings along, or null. */
const startIn = (html: string) => { const text = /<script type="application\/json" id="start">([^<]*)<\/script>/.exec(html)?.[1]; return text === undefined ? null : JSON.parse(text); };

it("the link's page brings the first answers along, the same as when it asks", async () => {
  const board = await newBoard(), { secret } = await link(board);
  await call("card.add", { kind: "text", text: "</script><!--<script>alert(1)</script>" }, { board });
  await call("card.add", { kind: "note", text: "notehush" }, { board });
  const html = await (await asVisitor(`/s?board=${secret}`)).text(), start = startIn(html);
  expect(start).toEqual({ me: await (await asVisitor(`/api/auth/me?board=${secret}`)).json(), board: await (await post(`/api/board.get?board=${secret}`)).json() });
  expect(start.board.cards.map((c: { text: string }) => c.text)).toEqual(["</script><!--<script>alert(1)</script>"]);
  expect(html).not.toContain("alert(1)</script>");
  expect(html).not.toContain("notehush");
  expect(html.trimEnd().endsWith("</html>")).toBe(true);
  // A board that does not answer: the page comes without, and asks by itself.
  await runInDurableObject(stub(board), (o) => { (o as any).answer = async () => new Response("{}", { status: 500 }); });
  const plain = await asVisitor(`/s?board=${secret}`), rest = await plain.text();
  expect([plain.status, startIn(rest), rest.trimEnd().endsWith("</html>")]).toEqual([200, null, true]);
  await evictDurableObject(stub(board));
  // One that is slow holds the page up only for a while: until it ends, the page does not start.
  await runInDurableObject(stub(board), (o) => { const { answer } = o as any; (o as any).answer = async (...all: unknown[]) => { await sleep(4000); return answer.apply(o, all); }; });
  const began = Date.now(), late = await (await asVisitor(`/s?board=${secret}`)).text();
  expect([startIn(late), late.trimEnd().endsWith("</html>"), Date.now() - began < 3500]).toEqual([null, true, true]);
  await evictDurableObject(stub(board));
  // Who only wants to know whether it is there.
  expect((await asVisitor(`/s?board=${secret}`, { method: "HEAD" })).status).toBe(200);
});

it("the page allows pictures from the other Worker only when there is one, and says where it is", async () => {
  const { secret } = await link(await newBoard()), there = env as { PICTURES_URL?: string };
  const csp = async () => (await asVisitor(`/s?board=${secret}`)).headers.get("content-security-policy")!;
  expect(await csp()).toContain("img-src 'self' data: blob:;");
  try {
    there.PICTURES_URL = "https://pictures.test/";
    expect(await csp()).toContain("img-src 'self' data: blob: https://pictures.test;");
    const html = await (await asVisitor(`/s?board=${secret}`)).text();
    expect(html).toContain('<link rel="preconnect" href="https://pictures.test">');
    expect(startIn(html).me.picturesAt).toBe("https://pictures.test");
    // The owner's page has nothing to do with it.
    expect((await send("/")).headers.get("content-security-policy")).not.toContain("pictures.test");
  } finally {
    delete there.PICTURES_URL;
  }
});

it("a stranger gets no board id from POST /", async () => {
  const answer = await asVisitor("/", { method: "POST" });
  expect([answer.status, answer.headers.get("x-canvas-board")]).toEqual([405, null]);
});

it("a visitor hears nothing of what only the owner sees", async () => {
  const board = await newBoard(), { secret } = await link(board);
  const watch = await asVisitor(`/api/events?board=${secret}`), reader = watch.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";
  const until = async (word: string) => { while (!seen.includes(word)) seen += (await reader.read()).value; };
  await until("event: board");
  await call("card.add", { kind: "note", text: "for me" }, { board });
  await call("card.add", { kind: "text", text: "for all" }, { board });
  await until("for all");
  expect(seen.match(/event: board/g)!.length).toBe(2);
  await reader.cancel();
});

it("share.create takes the board and project in its body, and no other project names", async () => {
  const mine = await newBoard(), other = await newBoard();
  const { share } = await call("share.create", { board: other, project: "deck" }, { board: mine });
  expect([share.board, share.project]).toEqual([other, "deck"]);
  expect((await send("/api/share.create", { method: "POST", body: JSON.stringify({ project: "../.." }), headers: { "x-canvas-board": mine } })).status).toBe(400);
});
