import INDEX_HTML from "../gen/index.html.txt";
import APP_CSS from "../gen/app.css.txt";
import APP_JS from "../gen/app.js.txt";
import PAGE_FONT from "../gen/onest.woff2.bin";
import NOTICES from "../gen/notices.txt";
import { again, whole } from "./again";
import { guard, isOpen, isSignedIn, login, logout, TOO_LARGE } from "./auth";
import { Board, folderOf, PROJECT, type Call, type Drawn, type Ran } from "./board";
import { hex, readBody } from "./body";
import { pictureWanted, withPicture } from "./edit-picture";
import { log, type Fetched } from "./engine";
import { MAX_FILE_BYTES } from "./files";
import { fetchFonts } from "./fonts";
import type { Walked } from "./images";
import { BoardIndex, type BoardRow, type Picked } from "./index-object";
import { mcp } from "./mcp";
import { answer, failure, text } from "./reply";
import { PAGE_CSP, VIEW_CSS, VisitorPictures, hashSecret, visitor } from "./share";
import { picture as pictureOf } from "./stored";
import { eventStream, wait } from "./streams";

export { Board, BoardIndex, VisitorPictures };

/** The same number as `napkin --version` of upstream/. */
const VERSION = "0.4.0";
const MIN_TOKEN = 24;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** For what agents say about themselves and what is selected: the board keeps that in memory, for everybody. */
const MAX_NOTE_BYTES = 64 * 1024;
const BOARD_HEADER = "x-canvas-board", AGENT_HEADER = "x-canvas-agent";
/** A board's name, folder or id in a log must not be a link's secret. */
const safePath = (path: string) => (path.startsWith("/s/") ? "/s/…" : path.slice(0, 200));

/** What may be done twice as it is. All other operations get a key, so that a repeated one is done once. */
const REPEATABLE = new Set(["board.get", "artboard.list", "artboard.inspect", "artboard.tree", "artboard.shot", "fonts.list", "selection.get", "selection.set",
  "agents.list", "agent.join", "agent.cursor", "agent.claim", "agent.release", "mentions", "projects.list", "file.read"]);
export const OPERATIONS = [
  "boards.list", "board.use", "board.get", "card.add", "card.update", "card.delete", "connect", "disconnect", "board.restore", "show", "draw",
  "artboard.list", "artboard.open", "artboard.create", "artboard.duplicate", "artboard.inspect", "artboard.tree",
  "artboard.patch", "artboard.shot", "export.pdf", "fonts.list", "font.install", "selection.get", "selection.set",
  "agents.list", "agent.join", "agent.cursor", "agent.claim", "agent.release", "agent.broadcast", "mentions",
  "mention.reply", "mention.done", "mention.wait", "events.wait", "projects.list", "projects.create", "file.read", "file.write",
];

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url), token = env.TISSUE_TOKEN?.trim() ?? "";
    try {
      if (token.length < MIN_TOKEN) return failure(503, `Set the secret TISSUE_TOKEN first, to at least ${MIN_TOKEN} characters nobody can guess`);
      if (isOpen(url)) return failure(403, "Use https");
      // A visitor's request is answered alone, before the token is looked at; it never falls through to the normal routes.
      const shared = await visitor(env, request, url);
      const response = shared ?? (await guard(request, url, token)) ?? (await named(env, request, url, token, await route(request, url, env, token)));
      if (request.method !== "HEAD") return response;
      await response.body?.cancel(); // which also ends a stream of events
      return new Response(null, response);
    } catch (e) {
      const { overloaded, retryable } = e as { overloaded?: boolean; retryable?: boolean };
      log("a request failed", { method: request.method, path: safePath(url.pathname), error: String(e), overloaded, retryable }, "error");
      // It was tried more than once. Whether a change was made is not known.
      const refusal = failure(503, "The board did not answer. Look at it before you repeat a change.");
      return named(env, request, url, token, refusal).catch(() => refusal);
    }
  },
} satisfies ExportedHandler<Env>;

/** Which request goes where, as `route` in upstream/pkg/server/routes.blood. */
async function route(request: Request, url: URL, env: Env, token: string): Promise<Response> {
  const path = url.pathname, raw = path.split("/").slice(1);
  const parts = raw.map(decoded);
  if (parts.includes(null)) return unreadablePath(request, raw, parts);
  const [kind = "", first = "", second = ""] = parts as string[];

  if (path === "/api/events") return only("GET", request) ?? onBoard(env, request, url, (board) => eventStream(request, () => stubOf(env, board), url.searchParams.get("project")));
  if (path === "/api/auth/login") return only("POST", request) ?? login(request, url, token, env.SIGN_INS);
  if (path === "/api/auth/logout") return only("POST", request) ?? logout(url);
  if (path === "/") return only("GET", request) ?? pageFile("text/html", url.searchParams.get("look") === "old" ? INDEX_HTML : NEW_LOOK_HTML, { "content-security-policy": PAGE_CSP });
  if (path === "/app.css") return only("GET", request) ?? pageFile("text/css", APP_CSS);
  if (path === "/app.js") return only("GET", request) ?? pageFile("text/javascript", APP_JS);
  if (path === "/look/onest.woff2") return only("GET", request) ?? new Response(PAGE_FONT, { headers: { "content-type": "font/woff2", "x-content-type-options": "nosniff", "cache-control": "public, max-age=604800" } });
  if (path === "/view.css") return only("GET", request) ?? pageFile("text/css", VIEW_CSS);
  if (path === "/licenses") return only("GET", request) ?? pageFile("text/plain", NOTICES);
  if (path === "/health") return only("GET", request) ?? answer({ authRequired: true, ok: true, service: "napkin-canvas", version: VERSION });
  if (path === "/api/auth/me") return only("GET", request) ?? whoAmI(env, request, url, token);

  if (path === "/mcp") {
    return mcp(request, env, url, (op, project, agent, board, input, signal) => {
      const to = new URL(`/api/${op}?project=${project}`, url), headers = { ...(agent && { [AGENT_HEADER]: agent }), ...(board && { [BOARD_HEADER]: board }) };
      return operation(env, new Request(to, { method: "POST", headers, body: JSON.stringify(input), signal }), to, op);
    });
  }
  if (kind === "api" && raw.length === 2 && first !== "") return only("POST", request) ?? operation(env, request, url, first);
  if (kind === "files" && raw.length > 2) return only("PUT", request) ?? upload(env, request, url, first, parts.slice(2) as string[]);
  if (raw.length === 3 && first !== "" && second !== "" && (kind === "media" || kind === "render" || kind === "export")) {
    return only("GET", request) ?? picture(env, request, url, kind, first, second);
  }
  return new Response(null, { status: 404 });
}

// ----- paths and methods ------------------------------------------------------------------

/** A part of a path without its `%XX`; one that is not an escape stays. Null when the bytes are not UTF-8. */
function decoded(part: string): string | null {
  try {
    return decodeURIComponent(part.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return null;
  }
}

function unreadablePath(request: Request, raw: string[], parts: (string | null)[]): Response {
  const names = { api: ["op"], media: ["project", "file"], render: ["project", "card_id"], export: ["project", "filename"] }[raw[0]!];
  if (!names || raw.length !== names.length + 1 || raw[1] === "" || raw.at(-1) === "") return new Response(null, { status: 404 });
  return only(raw[0] === "api" ? "POST" : "GET", request) ?? text(400, `Invalid URL: Invalid UTF-8 in \`${names[parts.indexOf(null) - 1] ?? ""}\``);
}

/** The refusal of a request with another method. `HEAD` goes with `GET`. */
function only(method: string, request: Request): Response | null {
  if (request.method === method || (method === "GET" && request.method === "HEAD")) return null;
  return new Response(null, { status: 405, headers: { allow: method === "GET" ? "GET,HEAD" : method } });
}

function pageFile(kind: string, body: string, more: Record<string, string> = {}): Response {
  return new Response(body, { headers: { "content-type": `${kind}; charset=utf-8`, ...more, "x-content-type-options": "nosniff", "cache-control": "no-cache" } });
}

// ----- whose board ------------------------------------------------------------------------

/** A new stub every time: one that threw is of no more use. */
const stubOf = (env: Env, board: { id: string }) => env.BOARD.getByName(board.id);
/** The new look draws nothing before its script has made the bars, so that they are there when one board follows another. */
const NEW_LOOK_HTML = INDEX_HTML.replace('src="/app.js" defer', 'src="/app.js" defer blocking="render"');
const indexOf = (env: Env) => env.INDEX.getByName("index");

/** The board a request names. A page cannot add headers to a picture or an event stream, so the address goes first. */
const boardSaid = (request: Request, url: URL) => url.searchParams.get("board")?.trim() || request.headers.get(BOARD_HEADER)?.trim() || null;

/** Until when the index need not be asked about a board that a request names by its id, as agents and pages do. One that was deleted says so itself. */
const KNOWN_FOR_MS = 60_000, MOST_KNOWN = 1000;
const known = new Map<string, number>();

const pick = (env: Env, said: string | null) => again(async () => (await indexOf(env).pick(said)) as Picked);
/** The same without its name, and without asking the index each time. */
async function pickId(env: Env, said: string | null): Promise<{ board: { id: string } } | Exclude<Picked, { board: BoardRow }>> {
  const now = Date.now();
  if (said !== null && known.get(said)! > now) return { board: { id: said } };
  const picked = await pick(env, said);
  if ("board" in picked) {
    if (known.size >= MOST_KNOWN) known.clear();
    known.set(picked.board.id, now + KNOWN_FOR_MS);
  }
  return picked;
}

/** Runs `work` with the board the request means. The answer says which one that was. */
async function onBoard(env: Env, request: Request, url: URL, work: (board: { id: string }) => Promise<Response>): Promise<Response> {
  const picked = await pickId(env, boardSaid(request, url));
  if (!("board" in picked)) return failure(picked.status, picked.error);
  return from(picked.board, await work(picked.board));
}
function from(board: { id: string }, response: Response): Response {
  const out = new Response(response.body, response);
  out.headers.set(BOARD_HEADER, board.id);
  return out;
}

/** Refusals from before a board was looked for name it too, to who is signed in: `napkin mcp` goes on on the board of the last answer. */
async function named(env: Env, request: Request, url: URL, token: string, response: Response): Promise<Response> {
  if (response.status < 400 || response.headers.has(BOARD_HEADER) || url.pathname.startsWith("/api/auth/")) return response;
  // Which boards there are is nobody else's business.
  if (!(await isSignedIn(request, token))) return response;
  const picked = await pick(env, boardSaid(request, url));
  return "board" in picked ? from(picked.board, response) : response;
}

async function whoAmI(env: Env, request: Request, url: URL, token: string): Promise<Response> {
  const authenticated = await isSignedIn(request, token);
  const picked = authenticated ? await pick(env, boardSaid(request, url)) : null;
  const board = picked && "board" in picked ? { board: picked.board.id, boardName: picked.board.name } : {};
  return answer({ authRequired: true, authenticated, ...board, defaultProject: PROJECT, ok: true, publicUrl: null });
}

// ----- operations -------------------------------------------------------------------------

async function operation(env: Env, request: Request, url: URL, op: string): Promise<Response> {
  const ours = op === "boards.create" || op === "boards.rename" || op === "boards.front" || op === "boards.delete" || op === "share.create" || op === "share.list" || op === "share.withdraw" || op === "images.copy" || op === "images.back";
  if (!ours && !OPERATIONS.includes(op)) return failure(404, `Unknown operation \`${op.slice(0, 100)}\`. Operations: ${OPERATIONS.join(", ")}`);
  // For the operations of a board. The others may be repeated anyway: a second boards.create is told that the name is taken.
  const id = request.headers.get("idempotency-key") ?? (REPEATABLE.has(op) ? null : crypto.randomUUID());
  if (id !== null && !/^[\w-]{8,100}$/.test(id)) return failure(400, "An Idempotency-Key has 8 to 100 letters, digits, `_` or `-`");
  const project = url.searchParams.get("project");
  if (project !== null && project.trim().length > 64) return failure(400, "project must be at most 64 characters");
  const body = await readBody(request, /^(agent|selection)\./.test(op) ? MAX_NOTE_BYTES : MAX_JSON_BYTES);
  if (!body) return text(413, TOO_LARGE);
  if (op === "images.copy" || op === "images.back") return walkImages(env, op === "images.copy" ? "copy" : "back", inputOf(body));
  if (ours) return op.startsWith("share.") ? shareOperation(env, request, url, op, inputOf(body)) : manageBoards(env, op, inputOf(body));

  const agent = request.headers.get(AGENT_HEADER), unreadableAgent = agent !== null && !/^[\t\x20-\x7e]*$/.test(agent);
  // The page says `ready` when it can show previews.
  const call: Call = { op, project, agent: unreadableAgent ? null : agent, unreadableAgent, id, ready: op === "board.get" && url.searchParams.has("ready") ? "owner" : undefined };
  if (op === "boards.list") return listBoards(env, request, url, inputOf(body));
  if (op === "board.use") return useBoard(env, request, url, call, inputOf(body));

  return onBoard(env, request, url, async (board) => {
    const input = op.endsWith(".wait") ? inputOf(body) : null;
    if (input) {
      return wait(request, { ...call, id: null }, input, async () => {
        const now = await pick(env, board.id);
        return "board" in now ? stubOf(env, now.board) : failure(now.status, now.error);
      });
    }
    // Napkin says which addresses it lacks: first a stylesheet, then the fonts in it.
    const fetched: Fetched = {}, wanted = pictureWanted(op, url);
    for (let round = 0; ; round++) {
      const { response, wants } = await run(env, board, call, body, fetched);
      if (wants.length === 0 || round === 3) {
        if (!wanted || response.status !== 200) return response;
        return withPicture(env, response, async (failed) => (await stubOf(env, board).draw("render", wanted.project, wanted.card, { scale: wanted.scale }, failed)) as Drawn);
      }
      await response.body?.cancel();
      Object.assign(fetched, await fetchFonts(wants));
    }
  });
}

const run = (env: Env, board: { id: string }, call: Call, body: Uint8Array, fetched: Fetched = {}): Promise<Ran> =>
  again(async () => {
    const ran = (await stubOf(env, board).run(call, body, fetched)) as Ran;
    return { ...ran, response: await whole(ran.response) };
  });

/** The object in a body, empty for a blank one; null when it is none, which Napkin or `need` refuses. */
function inputOf(body: Uint8Array): Record<string, unknown> | null {
  const said = new TextDecoder().decode(body).trim();
  try {
    const value: unknown = said === "" ? {} : JSON.parse(said);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const NOT_AN_OBJECT = "The request body must be a JSON object";
const textIn = (input: Record<string, unknown>, name: string) => (typeof input[name] === "string" ? input[name].trim() : "");

/** A board as agents see it, `boards.blood`'s `described`. */
async function described(env: Env, board: BoardRow, agent: string | null = null) {
  // Without an agent this only looks; with one it also notes that the agent is here.
  const { response } = await run(env, board, { op: "agents.list", project: null, agent }, new Uint8Array(0));
  if (response.status !== 200) return { refusal: response };
  const { agents } = await response.json<{ agents: { name: string }[] }>();
  return { agents: agents.map((a) => a.name), ...plain(board) };
}
const plain = (board: BoardRow) => ({ folder: folderOf(board.id), id: board.id, inFront: board.inFront, name: board.name, project: PROJECT });

/** `plain`, for the page's menu: from the index alone, so without who works on each. The full answer asks every board, which wakes them all. */
async function listBoards(env: Env, request: Request, url: URL, input: Record<string, unknown> | null): Promise<Response> {
  const [boards, picked] = await Promise.all([again(async () => indexOf(env).list()), pick(env, boardSaid(request, url))]);
  const yours = "board" in picked ? picked.board : null;
  if (input?.plain === true) {
    const out = answer({ boards: boards.map((board) => ({ ...plain(board), yours: board.id === yours?.id })) });
    return yours ? from(yours, out) : out;
  }
  const rows: object[] = [];
  for (let i = 0; i < boards.length; i += 5) {
    rows.push(...(await Promise.all(boards.slice(i, i + 5).map(async (board) => {
      const row = await described(env, board).catch(() => ({ refusal: failure(503, "") }));
      if (!("refusal" in row)) return [{ ...row, yours: board.id === yours?.id }];
      // One deleted meanwhile is left out. One that cannot answer stays, for who wants to delete it.
      return row.refusal!.status === 410 ? [] : [{ ...plain(board), agents: [], yours: board.id === yours?.id }];
    }))).flat());
  }
  const out = answer({ boards: rows });
  return yours ? from(yours, out) : out;
}

/** `board.use`: the answer comes from the board the agent goes to, which is what its bridge keeps. */
async function useBoard(env: Env, request: Request, url: URL, call: Call, input: Record<string, unknown> | null): Promise<Response> {
  const said = boardSaid(request, url);
  const old = said ? await pick(env, said) : null, left = old && "board" in old ? old.board : null;
  const refused = (response: Response) => (left ? from(left, response) : response);
  if (!input) return refused(failure(400, NOT_AN_OBJECT));
  if (input.board === undefined) return refused(failure(400, "Invalid input: missing field `board`"));
  if (typeof input.board !== "string") return refused(failure(400, "Invalid input: board must be a string"));
  if (textIn(input, "board") === "") return refused(failure(400, "board must not be empty: pass an id, a name or a folder from boards_list"));
  const picked = await pick(env, textIn(input, "board"));
  if (!("board" in picked)) return refused(failure(picked.status, picked.error));
  const agent = call.agent?.trim() || textIn(input, "agent") || null;
  const board = await described(env, picked.board, agent);
  if ("refusal" in board) return refused(board.refusal!);
  // The agent has moved already: a farewell that fails is no reason to refuse.
  if (agent && left && left.id !== picked.board.id) await again(() => stubOf(env, left).leave(agent)).catch((e: unknown) => log("an agent could not leave", { board: left.id, error: String(e) }, "error"));
  return from(picked.board, answer({ board }));
}

/** Ours, not Napkin's, whose boards are opened in its window: `boards.create`, `boards.rename`, `boards.front`, `boards.delete`. */
async function manageBoards(env: Env, op: string, input: Record<string, unknown> | null): Promise<Response> {
  if (!input) return failure(400, NOT_AN_OBJECT);
  const index = indexOf(env), board = textIn(input, "board"), name = textIn(input, "name");
  if (op !== "boards.create" && board === "") return failure(400, "board must not be empty");
  const done = (await (op === "boards.create" ? index.create(name) : op === "boards.rename" ? index.rename(board, name) : op === "boards.front" ? index.putInFront(board) : index.remove(board))) as Picked;
  known.clear();
  if (!("board" in done)) return failure(done.status, done.error);
  return answer(op === "boards.delete" ? { deleted: done.board.id } : { board: { folder: folderOf(done.board.id), ...done.board } });
}

// ----- view-only links ------------------------------------------------------------------

/** Ours: `share.create`, `share.list` and `share.withdraw`, each of which needs the token. */
async function shareOperation(env: Env, request: Request, url: URL, op: string, input: Record<string, unknown> | null): Promise<Response> {
  if (!input) return failure(400, NOT_AN_OBJECT);
  const index = indexOf(env);
  if (op === "share.list") return answer({ shares: await index.listShares() });
  if (op === "share.withdraw") {
    const id = textIn(input, "id");
    if (id === "") return failure(400, "id must not be empty");
    const done = await index.withdrawShare(id);
    if (!done) return failure(404, `No share link ${JSON.stringify(id.slice(0, 100))}`);
    return answer({ withdrawn: id });
  }
  // In the body as for `boards.*`, or in the address as for everything else.
  const picked = await pick(env, textIn(input, "board") || boardSaid(request, url)), project = textIn(input, "project") || url.searchParams.get("project")?.trim() || PROJECT;
  if (!("board" in picked)) return failure(picked.status, picked.error);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(project)) return failure(400, `Invalid project name ${JSON.stringify(project.slice(0, 100))}: use only letters, digits, \`_\` and \`-\``);
  const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  const share = await index.createShare(picked.board.id, project, textIn(input, "label").slice(0, 80), await hashSecret(secret));
  if (!("id" in share)) return failure(share.status, share.error);
  return answer({ share, url: `${url.origin}/s/${secret}` });
}

// ----- uploaded images ------------------------------------------------------------------

/** Ours, for `tools/images.mjs`: one step through the images of a board, from `after` on. Without a board, the names in the bucket that belong to none. */
async function walkImages(env: Env, what: "copy" | "back", input: Record<string, unknown> | null): Promise<Response> {
  if (!input) return failure(400, NOT_AN_OBJECT);
  if (!(env.IMAGES as R2Bucket | undefined)) return failure(503, "The bucket tissue-images is not bound as IMAGES: see docs/DEPLOY.md");
  const said = textIn(input, "board"), after = Number(input.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return failure(400, "after must be the number that the last step gave");
  if (said === "") return answer({ noBoard: await noBoard(env) });
  const picked = await pick(env, said);
  if (!("board" in picked)) return failure(picked.status, picked.error);
  const done = (await again(async () => stubOf(env, picked.board).walkImages(what, after))) as Walked | { status: number; error: string };
  return "error" in done ? failure(done.status, done.error) : answer(done);
}

/** An older version of this Worker deletes a board without its images. */
async function noBoard(env: Env): Promise<string[]> {
  const found: string[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await env.IMAGES.list({ delimiter: "/", cursor });
    found.push(...page.delimitedPrefixes);
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  // The boards after the bucket, or a new one might be missing.
  const boards = new Set((await again(async () => indexOf(env).list())).map(({ id }) => `${env.BOARD.idFromName(id)}/`));
  return found.filter((prefix) => !boards.has(prefix));
}

// ----- files, pictures and PDFs -----------------------------------------------------------

const isSafeFileName = (name: string) => /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/.test(name) && !name.includes("..");

async function picture(env: Env, request: Request, url: URL, kind: "media" | "render" | "export", project: string, name: string): Promise<Response> {
  // A card's name is only looked up on the board; the others become files.
  if (kind !== "render" && !isSafeFileName(name)) return failure(400, `Invalid ${kind === "media" ? "media file name" : "PDF export filename"} ${JSON.stringify(name)}`);
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) query[key] ??= value;
  if (kind === "export") {
    for (const field of ["compression", "cardIds"]) {
      if (url.searchParams.getAll(field).length > 1) return text(400, `Failed to deserialize query string: duplicate field \`${field}\``);
    }
  }
  delete query.ifNoneMatch;
  const known = request.headers.get("if-none-match");
  if (known !== null) query.ifNoneMatch = known;
  return onBoard(env, request, url, async (board) => (await pictureOf(env, async (failed) => (await stubOf(env, board).draw(kind, project, name, query, failed)) as Drawn))!);
}

const UPLOADS = /\.(html?|css|js|json|svg|png|jpe?g|gif|webp|avif|bmp|woff2?|ttf|otf|pdf)$/i;

/** Ours: `PUT /files/{project}/{path}` puts a file of up to 20 MB into a project's folder, as it is, and answers like `file.write`. */
async function upload(env: Env, request: Request, url: URL, project: string, parts: string[]): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(project)) return failure(400, `Invalid project name ${JSON.stringify(project.slice(0, 100))}: use only letters, digits, \`_\` and \`-\``);
  // No hidden names: `.canvas-data` is Napkin's own.
  const fine = parts.length <= 16 && parts.every((p) => /^[^/\\\p{Cc}]+$/u.test(p) && !p.startsWith(".") && new TextEncoder().encode(p).length <= 255);
  if (!fine || !UPLOADS.test(parts.at(-1)!) || parts.join("/") === "board.json") return failure(400, "Not a path of a web page, picture, font or PDF inside the project's folder");
  const bytes = await readBody(request, MAX_FILE_BYTES);
  if (!bytes) return text(413, TOO_LARGE);
  return onBoard(env, request, url, (board) => again(async () => whole(await stubOf(env, board).upload(project, parts.join("/"), bytes))));
}
