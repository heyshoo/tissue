import { CLIENT_INFO_META_KEY, createMcpHandler, Server, type CallToolResult, type Tool } from "@modelcontextprotocol/server";
import NAPKIN from "../mcp/tools.json";
import { again } from "./again";
import { readBody } from "./body";
import { log } from "./engine";
import { isObject, withSizes, wrong, type Schema } from "./mcp-check";
import { failure } from "./reply";

/*
 * `POST /mcp`: Napkin's MCP server without a program to install. An agent needs this address and the token as a header. The tools, their
 * words and their checks are those of `napkin mcp` (upstream/pkg/mcp); every call becomes one of the operations under /api.
 *
 * `napkin mcp` lives as long as its agent and remembers the agent's name, board and project. Here every request stands alone, as in
 * MCP 2026-07-28: the name comes with the call, or is the client's own, and the index object keeps the board and project of each name.
 */

type Json = Record<string, unknown>;
/** One operation, as `POST /api/{op}` does it. */
export type Operate = (op: string, project: string, agent: string | null, board: string | null, input: Json, signal: AbortSignal) => Promise<Response>;

const MAX_BODY = 8 * 1024 * 1024;
/** An answer is in memory several times on its way, and no model reads so much. */
const MAX_ANSWER = 8 * 1024 * 1024;
const BEAT_MS = 1000, PROGRESS_MS = 10_000;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,23}$/, PROJECT = /^[A-Za-z0-9_-]{1,64}$/;

/** Napkin's own instructions are 5 KB, and Claude Code shows a model only the first 2 KB: what an agent cannot do without comes first. */
export const FIRST = `A shared design board: you make HTML/CSS designs ("artboards"), a person sees them live at $origin, points and comments. In short:
1. Pass agent (your name on the board, such as Claude or Codex-2) on EVERY call, always the same. It keeps you on your board and project, and the person tags you with it (@Name).
2. The files are on the board, not on your machine: write them with file_write, read them with file_read, or make a design in one call with artboard_create {path, viewport, body}. Presets: slide 1920x1080, desktop, tablet, phone, a4, square, or [w, h]. A card's w and h are its size on the board; viewport is the design's own size.
3. No JavaScript runs and no remote URL loads. Put images, styles and fonts on the board (font_install for Google Fonts) and use relative paths.
4. After each visible change call artboard_shot; look at the picture, overflows and netFailures. artboard_patch makes small edits.
5. Others may work here too: agent_join once, agent_claim before you edit, agent_release after.
6. The person says "1B" for a card (board_get lists the codes) and "this" for what is selected (selection_get).
7. When you are done, or idle, call mention_wait: it returns when the person tags you, else timedOut:true, and then you call it again. Do what the note asks, then mention_reply or mention_done.

The details:

`;

/** `[what Napkin says, what is true here]`. A test checks that each is still in Napkin's words. */
export const CHANGED: Record<string, [string, string][]> = {
  instructions: [
    ["These tools drive the canvas server already running at http://127.0.0.1:9.", "The board is a web page at $origin: the person opens it there. It is not on your machine, and neither are its files."],
    ["you work on the board that was in front at your first call and stay on it, whatever they look at.", "under one name you work on the board that was in front at your first call and stay on it, whatever they look at (after 8 hours without a call it is again the one in front)."],
    ["(default default; sticky once you pass it)", "(default: the one you last passed under this name, else default)"],
    ["Pass agent on every call: it", "Pass agent on every call, always the same: nothing else tells you from other agents. It"],
    ["OPEN & FILE-FIRST. Files on disk are the source of truth, and", "OPEN & FILE-FIRST. The board's files are the source of truth, and"],
    ["Create and edit plain .html, .css, .svg or image files directly—the canvas watches them and repaints artboards right after each save, with no MCP call. Use MCP to place", "Create and edit the board's .html, .css, .svg and image files with file_write and file_read (UTF-8, or base64 for images and fonts): artboards repaint right after. Where a tool says \"on disk\" or \"edit the file\" it means these files; a path on your own machine means nothing here. Use the other tools to place"],
    ["When napkin-canvas is hosted remotely (NAPKIN_URL + NAPKIN_TOKEN), file_read, file_write (UTF-8 or base64 for images, fonts and SVGs), artboard_create and artboard_patch let you read and write project files directly without SSH, and projects_list / project_create manage several projects of a board. Optional starter recipes live in recipes/.", "projects_list and project_create manage several projects of a board. The person downloads a PDF with the PDF button of the page."],
  ],
  project: [["Defaults to the project you last passed in this session, else NAPKIN_PROJECT, else default.", "Defaults to the project you last passed under this agent name, else default."]],
  agent: [["pass it on every call (it is remembered for this session once given).", "pass it on every call: it also says which board and project you are on."]],
  board_use: [["every later call of this session goes there.", "every later call with the same agent name goes there."]],
  card_update: [["edit its .html/.css on disk instead", "edit its .html/.css with file_write instead"]],
  show: [["given as a file path (absolute or project-relative)", "given as a path in the project (write the file first with file_write)"]],
  artboard_open: [["path is absolute or relative to the project folder and must exist: write the file first with your own file tools.", "path is relative to the project folder and must exist: write the file first with file_write."]],
  artboard_patch: [["edit the file directly.", "rewrite the file with file_write."]],
  file_read: [["Useful when napkin-canvas is hosted remotely and you do not have direct local disk access.", "Files of more than about 5 MB are too large for this tool."]],
};
const changed = (of: string, text: string) => (CHANGED[of] ?? []).reduce((t, [from, to]) => t.replace(from, () => to), text);

type Listed = { name: string; title: string; description: string; inputSchema: Schema; annotations: Json };
const TOOLS = (NAPKIN.tools as unknown as Listed[]).map((tool): Listed => {
  const { properties } = tool.inputSchema;
  const say = (name: string) => ({ ...properties![name]!, description: changed(name, properties![name]!.description!) });
  return { ...tool, description: changed(tool.name, tool.description), inputSchema: { ...tool.inputSchema, properties: { ...properties, project: say("project"), agent: say("agent") } } };
});
const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
/** `project_create` is `projects.create`; all others have the same name with a dot. */
const operationOf = (tool: string) => (tool === "project_create" ? "projects.create" : tool.replace("_", "."));

export async function mcp(request: Request, env: Env, url: URL, operate: Operate): Promise<Response> {
  let said: unknown;
  if (request.method === "POST") {
    const body = await readBody(request, MAX_BODY);
    if (!body) return failure(413, "The request is larger than 8 MB");
    try {
      said = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
    }
  }
  const caller = new AbortController();
  request.signal.addEventListener("abort", () => caller.abort());
  if (request.signal.aborted) caller.abort();
  // One message a request, as MCP has had it since 2025-06-18: a list could ask for any amount of work at once.
  if (Array.isArray(said)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one message, not a list" } }, { status: 400 });
  const params = isObject(said) && isObject(said.params) ? said.params : {}, waits = isObject(said) && said.method === "tools/call" && /_wait$/.test(String(params.name));
  // The SDK keeps this to itself. Before 2026-07-28 a client says its name only once, at the handshake, which is another request.
  const byDefault = nameOf(isObject(params._meta) ? params._meta[CLIENT_INFO_META_KEY] : undefined, request, url);

  const { fetch } = createMcpHandler(() => serverFor(env, url, operate, byDefault, caller.signal), {
    responseMode: waits ? "sse" : "auto",
    maxRequestBodySize: MAX_BODY,
    onerror: (e) => log("mcp", { error: String(e).slice(0, 300) }),
  });
  const response = await fetch(new Request(url, { method: request.method, headers: request.headers, signal: caller.signal }), { parsedBody: said });
  return waits && response.body && response.headers.get("content-type")?.startsWith("text/event-stream") ? watched(response, caller) : response;
}

function serverFor(env: Env, url: URL, operate: Operate, byDefault: string | null, gone: AbortSignal): Server {
  const server = new Server(
    { name: "tissue", title: "Tissue: a design canvas for you and your agents", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } }, instructions: (FIRST + changed("instructions", NAPKIN.instructions)).replaceAll("$origin", url.origin) },
  );
  server.setRequestHandler("tools/list", () => ({ tools: TOOLS as unknown as Tool[] }));
  server.setRequestHandler("tools/call", async ({ params }, ctx) => {
    const token = ctx.mcpReq._meta?.progressToken ?? undefined, began = Date.now();
    const beat = !/_wait$/.test(params.name) || token === undefined ? undefined : setInterval(() => {
      const message = params.name === "mention_wait" ? "Waiting for a tag" : "Waiting for board events";
      ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: (Date.now() - began) / 1000, message } }).catch(() => {});
    }, PROGRESS_MS);
    try {
      return await callTool(env, url, operate, params.name, params.arguments ?? {}, byDefault, AbortSignal.any([gone, ctx.mcpReq.signal]));
    } finally {
      clearInterval(beat);
    }
  });
  return server;
}

/** What the agent is called when a call does not say: `?agent=` of the address, else after the client, as `claude-code` is Claude. */
function nameOf(client: unknown, request: Request, url: URL): string | null {
  const given = url.searchParams.get("agent")?.trim();
  if (given && AGENT.test(given)) return given;
  const known = isObject(client) && typeof client.name === "string" ? client.name : /^(claude|codex|opencode|cursor|gemini)/i.exec(request.headers.get("user-agent") ?? "")?.[1] ?? "";
  const name = /[A-Za-z0-9]{1,24}/.exec(known)?.[0];
  return name ? name[0]!.toUpperCase() + name.slice(1) : null;
}

async function callTool(env: Env, url: URL, operate: Operate, name: string, given: Json, byDefault: string | null, signal: AbortSignal): Promise<CallToolResult> {
  const refuse = (why: string) => failed(`${name.slice(0, 100)}: ${why}`);
  const tool = BY_NAME.get(name);
  if (!tool) return failed(`Unknown tool: ${name.slice(0, 100)}`);
  const why = wrong(tool.inputSchema, given);
  if (why) return refuse(why);
  const { project, agent, ...input } = given as { project?: string; agent?: string } & Json;
  if (project !== undefined && !PROJECT.test(project)) return refuse(`project \`${project.slice(0, 100)}\` is invalid: use 1-64 letters, digits, _ or -`);
  if (agent !== undefined && !AGENT.test(agent)) return refuse(`agent \`${agent.slice(0, 100)}\` is invalid: use 1-24 letters, digits, _ . or -, starting with a letter or digit (e.g. Fable, Codex-2)`);
  if (name === "project_create" && !PROJECT.test(String(input.name))) return refuse(`\`name\` \`${String(input.name).slice(0, 100)}\` is invalid: use 1-64 letters, digits, _ or -`);

  const first = url.searchParams.get("board")?.trim() || null;
  if (first && !/^[\w-]{1,64}$/.test(first)) return failed("The address of this server names a board that cannot exist: check ?board= in it");
  // One name on two addresses is two agents: the address may name a board, and is then for that board.
  const who = agent ?? byDefault, key = who && `${who}\n${first ?? ""}`;
  const index = () => env.INDEX.getByName("index");
  const place = (await again(async () => index().placeOf(key, first))) as { board: string | null; project: string | null };
  const where = project ?? place.project ?? "default";
  if (signal.aborted) return failed("cancelled");
  const response = await operate(operationOf(name), where, who, place.board, withSizes(input) as Json, signal);

  const body = await readBody(response, MAX_ANSWER);
  const answered = response.headers.get("x-canvas-board");
  const text = body && new TextDecoder().decode(body);
  let value: unknown = null;
  if (text) {
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
  }
  // `board_use` moves the agent, also to that board's own project; everything else leaves it where its first call went.
  if (key && answered) await again(async () => index().putPlace(key, answered, project ?? null, name === "board_use" && response.ok));
  if (!body) return failed(name === "artboard_shot" || name === "selection_get" ? "The picture is too large: use a smaller scale or a selector" : "The answer is larger than 8 MB, which is too much for a tool");
  if (!response.ok) return failed(isObject(value) && typeof value.error === "string" ? value.error : typeof value === "string" && value ? value.slice(0, 500) : `HTTP ${response.status}`);
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  const rest = withoutPictures(value ?? { ok: true }, images);
  return { content: [{ type: "text", text: typeof rest === "string" ? rest : JSON.stringify(rest) }, ...images], isError: false };
}

const failed = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Every `pngBase64` leaves the text and follows it as a picture. */
function withoutPictures(value: unknown, images: { type: "image"; data: string; mimeType: string }[]): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutPictures(v, images));
  if (!isObject(value)) return value;
  const { pngBase64, ...rest } = value;
  if (typeof pngBase64 === "string") {
    const comma = pngBase64.startsWith("data:") ? pngBase64.indexOf(",") : -1;
    const data = pngBase64.slice(comma + 1), mimeType = (comma > 0 && pngBase64.slice(5, comma).split(";")[0]) || "image/png";
    if (data) images.push({ type: "image", data, mimeType });
  } else if (pngBase64 !== undefined) rest.pngBase64 = pngBase64;
  return Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, withoutPictures(v, images)]));
}

/** The stream with a comment every second: whoever has gone must not take a note, and only a failing write shows for sure that somebody has. */
function watched(response: Response, caller: AbortController): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter(), reader = response.body!.getReader(), beat = new TextEncoder().encode(": waiting\n\n");
  const stop = () => {
    clearInterval(timer);
    caller.abort();
    reader.cancel().catch(() => {});
  };
  const timer = setInterval(() => writer.write(beat).catch(stop), BEAT_MS);
  writer.closed.catch(stop);
  caller.signal.addEventListener("abort", () => clearInterval(timer));
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    clearInterval(timer);
    await writer.close();
  })().catch(stop);
  return new Response(readable, response);
}
