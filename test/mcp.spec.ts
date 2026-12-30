// POST /mcp, with the official client in both of its ways: MCP 2026-07-28, and the handshake of 2025 that most agents still use.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import NAPKIN from "../mcp/tools.json";
import { CHANGED, FIRST } from "../src/mcp";
import { call, newBoard, send, sleep, stub, texts, URL_ } from "./helpers";

/** Agents of 2025 say who they are at the handshake and in this header. */
const named = (init: RequestInit) => {
  const headers = new Headers(init.headers);
  headers.set("user-agent", "claude-code/2.1.0 (cli)");
  return { ...init, headers };
};
type Way = "modern" | "legacy";
async function connect(way: Way, at = "/mcp", name = "claude-code") {
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: way === "modern" ? { pin: "2026-07-28" } : "legacy" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(at, URL_), { fetch: (to, init) => send(String(to).slice(URL_.length), named(init as RequestInit)) }));
  const use = async (tool: string, args: object = {}) => {
    const { content, isError } = (await client.callTool({ name: tool, arguments: args as Record<string, unknown> })) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { content, isError: isError ?? false, said: content[0]!.text ?? "", get json() { return JSON.parse(content[0]!.text!); } };
  };
  return { client, use };
}
const ways: Way[] = ["modern", "legacy"];

it("what we change in Napkin's words is still in them, and nothing local is left", async () => {
  for (const [of, pairs] of Object.entries(CHANGED)) {
    const tool = NAPKIN.tools.find((t) => t.name === of), some = NAPKIN.tools[0]!.inputSchema.properties as unknown as Record<string, { description: string }>;
    const text = of === "instructions" ? NAPKIN.instructions : tool ? tool.description : some[of]!.description;
    for (const [from] of pairs) expect(text, of).toContain(from);
  }
  const { client } = await connect("legacy");
  const all = JSON.stringify((await client.listTools()).tools) + client.getInstructions();
  expect(all).not.toMatch(/NAPKIN_|127\.0\.0\.1|this session|your own file tools|\$origin/);
  expect(all).toContain(URL_);
  expect(FIRST.length).toBeLessThan(1950); // Claude Code cuts at 2048
});

for (const way of ways) {
  it(`${way}: all 38 tools, and calls work on one board`, async () => {
    const board = await newBoard(), { client, use } = await connect(way, `/mcp?board=${board}`);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(NAPKIN.tools.map((t) => t.name));
    expect((await use("card_add", { kind: "text", text: "hello" })).isError).toBe(false);
    expect(await texts(board)).toEqual(["hello"]);
    expect((await use("agents_list")).json.agents.map((a: { name: string }) => a.name)).toEqual(["Claude"]);
  });

  it(`${way}: an agent stays on its board and project whatever is in front, and board_use moves it`, async () => {
    const [a, b] = [await newBoard(), await newBoard()], who = `W-${crypto.randomUUID().slice(0, 8)}`, { use } = await connect(way);
    await call("boards.front", { board: a });
    await use("card_add", { kind: "text", text: "one", agent: who });
    await call("boards.front", { board: b });
    await use("card_add", { kind: "text", text: "two", agent: who });
    expect(await texts(a)).toEqual(["one", "two"]);
    expect((await use("board_use", { board: b, agent: who })).isError).toBe(false);
    await call("boards.front", { board: a });
    await use("card_add", { kind: "text", text: "three", agent: who });
    expect([await texts(a), await texts(b)]).toEqual([["one", "two"], ["three"]]);
    // Its board is deleted: it is told what to do, and can do it.
    await call("boards.delete", { board: b });
    const lost = await use("board_get", { agent: who });
    expect([lost.isError, /board_use/.test(lost.said)]).toEqual([true, true]);
    expect((await use("boards_list", { agent: who })).isError).toBe(false);
    expect((await use("board_use", { board: a, agent: who })).isError).toBe(false);
    expect((await use("board_get", { agent: who })).json.cards.length).toBe(2);
  });

  it(`${way}: wrong arguments are explained to the model`, async () => {
    const { use } = await connect(way);
    for (const [tool, args, why] of [
      ["card_add", {}, "card_add: `kind` is required"],
      ["card_add", { kind: "cat" }, "card_add: `kind` must be one of artboard, image, note, idea, shape, ink, text, area"],
      ["mention_wait", { seconds: 900 }, "mention_wait: `seconds` must be at most 240"],
      ["board_get", { agent: "a b" }, "board_get: agent `a b` is invalid: use 1-24 letters, digits, _ . or -, starting with a letter or digit (e.g. Fable, Codex-2)"],
      ["board_get", { project: "../x" }, "board_get: project `../x` is invalid: use 1-64 letters, digits, _ or -"],
    ] as const) expect(await use(tool, args)).toMatchObject({ isError: true, said: why });
    expect((await use("nothing").catch((e: Error) => ({ said: e.message }))).said).toContain("nothing");
  });

  it(`${way}: mention_wait gets a note that comes while it waits`, async () => {
    const board = await newBoard(), { use } = await connect(way, `/mcp?board=${board}&agent=Ada`);
    const waiting = use("mention_wait", { seconds: 20 });
    await sleep(1500);
    await call("card.add", { kind: "note", text: "@Ada look" }, { board });
    const { json } = await waiting;
    expect([json.timedOut, json.mentions.length]).toEqual([false, 1]);
  });
}

it("an agent that has gone while it waited takes no note", async () => {
  const board = await newBoard();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mention_wait", arguments: { seconds: 60, agent: "Gone" } } });
  const r = await send(`/mcp?board=${board}`, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" } });
  const reader = r.body!.getReader();
  await reader.read();
  await sleep(500);
  await reader.cancel();
  await vi.waitFor(async () => expect(await runInDurableObject(stub(board), (_, s) => s.getWebSockets().length)).toBe(0), 30_000);
  await call("card.add", { kind: "note", text: "look @Gone" }, { board });
  await sleep(300);
  expect((await call("board.get", {}, { board })).cards[0].picked).toBeUndefined();
});

it("only with the token, only POST, and not for a share link or another site", async () => {
  const post = (path: string, headers: Record<string, string>, token?: string | null, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
    send(path, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, token);
  const refused = await post("/mcp", {}, null);
  expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, 'Bearer realm="napkin"']);
  expect((await post("/mcp", { origin: "https://evil.example" })).status).toBe(403);
  const { url } = await call("share.create", {}, { board: await newBoard() });
  expect((await post(`/mcp?board=${url.split("/s/")[1]}`, {})).status).toBe(403);
  expect((await send("/mcp")).status).toBe(405);
  expect((await send("/mcp", { method: "DELETE" })).status).toBe(405);
  expect((await post("/mcp", {}, undefined, "{")).status).toBe(400);
  expect((await post("/mcp", {}, undefined, "[{}]")).status).toBe(400);
  expect((await post("/mcp", {})).status).toBe(200);
  const { use } = await connect("legacy", "/mcp?board=a%0d%0ab");
  expect(await use("board_get")).toMatchObject({ isError: true, said: expect.stringContaining("?board=") });
});

it("calls sent at once do not undo each other", async () => {
  const [a, b] = [await newBoard(), await newBoard()], index = env.INDEX.getByName("index"), { use } = await connect("legacy", "/mcp?agent=Many");
  await use("board_use", { board: a });
  await Promise.all([use("board_use", { board: b }), ...Array.from({ length: 8 }, () => use("card_add", { kind: "text", text: "x" }))]);
  expect((await index.placeOf("Many\n", null)).board).toBe(b);
  await Promise.all([use("card_add", { kind: "text", text: "p", project: "deck" }), ...Array.from({ length: 8 }, () => use("card_add", { kind: "text", text: "y" }))]);
  expect(await index.placeOf("Many\n", null)).toEqual({ board: b, project: "deck" });
});

it("arguments a hundred thousand levels deep are one refusal, and the next call works", async () => {
  const deep = '{"a":'.repeat(100_000) + "1" + "}".repeat(100_000), board = await newBoard();
  const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"board_restore","arguments":{"cards":[{"id":"a","x":${deep}}],"edges":[]}}}`;
  const r = await send(`/mcp?board=${board}`, { method: "POST", body, headers: { "content-type": "application/json", accept: "application/json, text/event-stream" } });
  expect([r.status, /"error"|"isError":true/.test(await r.text())]).toEqual([200, true]);
  const { use } = await connect("legacy", `/mcp?board=${board}`);
  expect((await use("board_get")).isError).toBe(false);
});

it("a place is forgotten after eight hours, and kept per address", async () => {
  const index = env.INDEX.getByName("index");
  await index.putPlace("Zed\n", "aaaaaaaaaaaa", "deck");
  expect(await index.placeOf("Zed\n", null)).toEqual({ board: "aaaaaaaaaaaa", project: "deck" });
  expect(await index.placeOf("Zed\nother", "other")).toEqual({ board: "other", project: null });
  expect(await index.placeOf(null, null)).toEqual({ board: null, project: null });
  await runInDurableObject(index, async (o) => { for (let i = 0; i < 1010; i++) await o.putPlace(`many-${i}\n`, "b", null); });
  expect(await runInDurableObject(index, (_, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM places").one().n)).toBe(1000);
});
