import { createHash } from "node:crypto";
import { WorkerEntrypoint } from "cloudflare:workers";
import INDEX_HTML from "../gen/index.html.txt";
import { again, whole, within } from "./again";
import type { Board, Drawn } from "./board";
import { log } from "./engine";
import { linkTag } from "./index-object";
import { keyOf, type Ready } from "./pictures";
import { answer, failure, json } from "./reply";
import { fetched, picture as pictureOf } from "./stored";
import { TILE_SCALES } from "./tiles";

/** A secret is 32 random bytes as 64 lower-case hex digits. */
export const SHARE_RE = /^[0-9a-f]{64}$/;
const cspWith = (pictures: string) => `default-src 'self'; img-src 'self' data: blob:${pictures && ` ${pictures}`}; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'`;
export const PAGE_CSP = cspWith("");
/** Hides what only the owner may touch; `upstream/` stays as it is. */
export const VIEW_CSS = `.card, .card * { pointer-events: none !important }
.project-switcher, #mode-pill, #btn-new-slide, #btn-pdf, #btn-signout, #presence-group, #hud-bottom-center, #inspector, #modal-backdrop, #auth-screen, .artboard-retry, #lk-bar { display: none !important }
`;

/** No crawler, no referrer, nothing kept. */
const SECURITY = { "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer", "cache-control": "no-store" };
const KINDS = new Set(["artboard", "image", "shape", "ink", "text", "area"]);
/** The fields a visitor may see of a card; `image` is added as `picture.<ext>`. */
const CARD_FIELDS = ["id", "kind", "x", "y", "w", "h", "title", "text", "code", "group", "viewport", "order", "revision", "points", "ink", "color", "figure", "fill"];
const SCALES = new Set(["0.25", "0.5", "1", "2"]), SCALES_OF_TILES = new Set(TILE_SCALES.map(String));
/** The last part of a key in the bucket, which is random. */
const OBJECT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/**
 * What `/picture/<object>` is for ever, so the browser need not ask again, and the cache of `src/front.ts` may keep it for an hour. That
 * one must not go on with it when it cannot ask, or a withdrawn link would go on working as long as this Worker fails.
 */
const FOR_EVER = { "cache-control": "public, max-age=604800, immutable", "cloudflare-cdn-cache-control": "public, max-age=3600, must-revalidate" };
const PING_MS = 15_000, STREAM_MS = 10 * 60 * 1000;
/** Bytes a slow reader may leave unread before the stream ends, as in streams.ts. */
const MAX_UNREAD = 1024 * 1024;
/** The page starts only when all of it is there. So it goes without the board when that takes longer, and asks for it. */
const WITH_PAGE_MS = 1500;
const EMPTY = new Uint8Array(0);

type Any = Record<string, any>;
type Share = { id: string; board: string; project: string };

export const hashSecret = async (secret: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The visitor's own router, before `guard`. It takes all of `/s…` and every request whose first `board` is a secret,
 * answers it from the allowed lists, and never falls through to the normal routes.
 */
export async function visitor(env: Env, request: Request, url: URL): Promise<Response | null> {
  const byPath = url.pathname === "/s" || url.pathname.startsWith("/s/");
  const first = url.searchParams.get("board") ?? "";
  if (!byPath && !SHARE_RE.test(first)) return null;
  const secret = url.pathname.startsWith("/s/") ? url.pathname.slice(3) : first;
  const hash = await hashSecret(secret);
  const busy = await overLimit(env, request.headers.get("cf-connecting-ip"), hash, url.pathname.startsWith("/render/") ? (url.searchParams.has("tile") ? "tile" : "render") : url.pathname.startsWith("/picture/") ? "picture" : "page");
  if (busy) return busy;
  const share = await shareOf(env, hash);
  return share ? route(env, request, url, secret, share, hash) : gone();
}

/**
 * `GET /picture/<object>?board=<secret>`: the bytes of a picture that is in the bucket, whose name the page got with the board. No board is
 * woken for it, not even when there is none: the page then asks for `/render/...` instead, which draws. The names cannot be guessed.
 */
async function stored(env: Env, url: URL, share: Share): Promise<Response> {
  const object = url.pathname.slice("/picture/".length);
  if (!OBJECT.test(object)) return notFound();
  const bytes = await fetched(env, keyOf(env.BOARD.idFromName(share.board), share.project, object));
  if (bytes === undefined) return failure(503, "The picture did not come");
  if (bytes === null) return notFound();
  return new Response(bytes, { headers: { ...FOR_EVER, "cache-tag": linkTag(share.id), "content-type": "image/png", "x-content-type-options": "nosniff", "x-robots-tag": "noindex" } });
}

/** For `src/front.ts`, by its binding and not from the internet: `/picture/...` of a visitor whose address is `ip`. */
export class VisitorPictures extends WorkerEntrypoint<Env> {
  async picture(object: string, secret: string, ip: string | null): Promise<Response> {
    const hash = await hashSecret(secret), busy = await overLimit(this.env, ip, hash, "picture");
    if (busy) return busy;
    const share = await shareOf(this.env, hash);
    return share ? stored(this.env, new URL(`https://board/picture/${object}`), share) : gone();
  }
}

const indexOf = (env: Env) => env.INDEX.getByName("index");
const shareOf = (env: Env, hash: string) => again(async () => (await indexOf(env).findShare(hash)) as Share | null);

/**
 * A minute: 600 requests per address and 1500 pictures, as a board of 300 designs asks for each of them twice; and per link 3000 of
 * each kind, so that pictures cannot keep people from the page, nor tiles, which are counted apart, from the pictures. Counted before the index is asked. What the cache of
 * `src/front.ts` answers does not come here.
 */
async function overLimit(env: Env, address: string | null, hash: string, kind: "page" | "picture" | "render" | "tile"): Promise<Response | null> {
  const [many, fast] = await Promise.all([(kind === "page" ? env.SHARE_IP : env.SHARE_PICTURES).limit({ key: `${kind === "tile" ? "tile:" : ""}${address ?? "local"}` }), env.SHARE_LINK.limit({ key: kind === "page" ? hash : `${kind}:${hash}` })]);
  if (many.success && fast.success) return null;
  return new Response(JSON.stringify({ error: "Too many requests" }), { status: 429, headers: { ...json, "retry-after": "60" } });
}

async function route(env: Env, request: Request, url: URL, secret: string, share: Share, hash: string): Promise<Response> {
  const get = request.method === "GET" || request.method === "HEAD";
  if (url.pathname === `/s/${secret}`) return get ? redirect(secret) : forbidden();
  if (url.pathname === "/s") return get ? page(env, secret, share) : forbidden();
  const project = url.searchParams.get("project");
  if (project !== null && project !== share.project) return forbidden();
  if (url.pathname === "/api/auth/me" && get) return answer(me(env, secret, share));
  if (url.pathname === "/api/board.get" && request.method === "POST") return boardGet(env, share);
  if (url.pathname === "/api/events" && get) return stream(env, request, share, hash);
  if (url.pathname.startsWith("/render/") && get) return picture(env, request, url, share);
  if (url.pathname.startsWith("/picture/") && get) return stored(env, url, share);
  return forbidden();
}

const redirect = (secret: string) => new Response(null, { status: 303, headers: { ...SECURITY, location: `/s?board=${secret}` } });
const me = (env: Env, secret: string, share: Share) => ({ authRequired: false, authenticated: true, board: secret, defaultProject: share.project, ok: true, publicUrl: null, ...(picturesAt(env) && { picturesAt: picturesAt(env) }) });
/** Where `src/front.ts` is, or "" when pictures come from this Worker. */
const picturesAt = (env: Env) => (env.PICTURES_URL && URL.parse(env.PICTURES_URL)?.origin) || "";

/** The page, and at its end what it would ask for first. That comes from the board, so the page's files are on their way before it does. */
function page(env: Env, secret: string, share: Share): Response {
  const at = picturesAt(env), html = INDEX_HTML.replace("</head>", `<link rel="stylesheet" href="/view.css">\n${at && `<link rel="preconnect" href="${at}">\n`}</head>`), end = html.lastIndexOf("</body>");
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(), writer = writable.getWriter(), utf8 = new TextEncoder();
  const write = async () => {
    // Asked for at once, but not waited for.
    const asked = within(WITH_PAGE_MS, boardOf(env, share)).catch((e: unknown) => (log("a board did not come with its page", { board: share.board, error: String(e) }, "error"), null));
    await writer.write(utf8.encode(html.slice(0, end)));
    const board = await asked;
    // Without it the page asks by itself, and says what is wrong.
    if (board) await writer.write(utf8.encode(`<script type="application/json" id="start">${JSON.stringify({ me: me(env, secret, share), board }).replaceAll("<", "\\u003c")}</script>\n`));
    await writer.write(utf8.encode(html.slice(end)));
    await writer.close();
  };
  write().catch(() => {}); // the reader may have left
  return new Response(readable, { headers: { ...SECURITY, "content-type": "text/html; charset=utf-8", "content-security-policy": cspWith(at) } });
}
const forbidden = () => failure(403, "This link can only view the board");
const gone = () => failure(404, "This link does not work");
const notFound = () => failure(404, "No such picture");

/** The board as a visitor may see it; null when it cannot be read (a board gone meanwhile, say). */
async function boardOf(env: Env, share: Share): Promise<Any | null> {
  const ran = await again(async () => {
    const response = await env.BOARD.getByName(share.board).run({ op: "board.get", project: share.project, agent: null, id: null, ready: "visitor" }, EMPTY);
    return { ...response, response: await whole(response.response) };
  });
  if (ran.response.status >= 500) throw new Error(`board.get answered ${ran.response.status}`); // says nothing of the link
  if (ran.response.status !== 200) return null;
  const board: Any = await ran.response.json(), out = visible(board, share.project), { previews, objects } = board.ready as Ready;
  const drawn = out.cards.filter((card: Any) => card.kind === "artboard").map((card: Any) => card.id as string);
  const only = <T>(all: Record<string, T>) => Object.fromEntries(drawn.filter((id: string) => Object.hasOwn(all, id)).map((id: string) => [id, all[id]]));
  return { ...out, ready: { previews: only(previews), objects: only(objects) } };
}

async function boardGet(env: Env, share: Share): Promise<Response> {
  try {
    const board = await boardOf(env, share);
    return board ? answer(board) : gone();
  } catch (e) {
    log("a visitor's board did not come", { board: share.board, error: String(e) }, "error");
    return failure(503, "The board did not answer");
  }
}

/** Built anew from the allowed lists, so a new field of Napkin stays hidden until somebody allows it. */
function visible(board: Any, project: string): Any {
  const cards: Any[] = (board.cards ?? []).filter((card: Any) => KINDS.has(card.kind)).map((card: Any) => cardOut(card, board.looks?.[card.id]));
  const ids = new Set<string>(cards.map((card) => card.id as string));
  return {
    project: board.project ?? project,
    areas: (board.areas ?? []).map((area: Any) => areaOut(area, ids)).filter((area: Any) => ids.has(area.id)),
    cards,
    edges: (board.edges ?? []).filter((edge: Any) => ids.has(edge.from) && ids.has(edge.to)).map((edge: Any) => ({ id: edge.id, from: edge.from, to: edge.to })),
  };
}

/** The page asks for a picture again when this changes, so it also stands for `look`: how often files that the page uses, or its size, did. Of an image card it stands for that alone. */
const revisionOut = (revision: string, look = 0) => createHash("sha256").update(`${revision} ${look}`).digest("hex");

function cardOut(card: Any, look?: number): Any {
  const out: Any = {};
  for (const key of CARD_FIELDS) if (card[key] !== undefined) out[key] = card[key];
  if (card.kind === "artboard" && card.revision !== undefined) out.revision = revisionOut(card.revision, look);
  if (card.kind === "image") out.revision = revisionOut("", look);
  if (card.image !== undefined) out.image = `picture.${extension(card.image)}`;
  return out;
}

const areaOut = (area: Any, ids: Set<string>) => ({
  id: area.id, name: area.name, x: area.x, y: area.y, w: area.w, h: area.h,
  cards: (area.cards ?? []).filter((id: string) => ids.has(id)),
});
const extension = (path: string) => (String(path).match(/\.([a-z0-9]+)(?:[?#]|$)/i)?.[1] ?? "png").toLowerCase();

async function picture(env: Env, request: Request, url: URL, share: Share): Promise<Response> {
  const parts = url.pathname.split("/");
  if (parts.length !== 4) return forbidden();
  const project = decode(parts[2]!), card = decode(parts[3]!);
  if (project === null || card === null) return notFound();
  if (project !== share.project) return forbidden();
  const scale = url.searchParams.get("scale"), tile = url.searchParams.has("tile");
  if (tile && !SCALES_OF_TILES.has(scale ?? "")) return failure(400, "scale of a tile is 2, 4 or 8");
  if (!tile && scale !== null && !SCALES.has(scale)) return failure(400, "scale is 0.25, 0.5, 1 or 2");
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) query[key] ??= value;
  delete query.ifNoneMatch;
  const known = request.headers.get("if-none-match");
  if (known !== null) query.ifNoneMatch = known;
  const response = await pictureOf(env, async (failed) => (await env.BOARD.getByName(share.board).drawShown(project, card, query, failed)) as Drawn | null);
  // The board or its engine stopped, or an image of the page did not come from the bucket: the page may ask again.
  if (response && response.status >= 500) return failure(503, "The picture did not come");
  // Of a tile also, in our own words: that there is none like that, that it is too much, and that it has to wait.
  return response && (response.status === 200 || response.status === 304 || (tile && [400, 413, 429].includes(response.status))) ? response : notFound();
}

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** The visitor's event stream: the board now, then `board`, `artboard_reloaded` and `ping`, with no ids. */
async function stream(env: Env, request: Request, share: Share, hash: string): Promise<Response> {
  const socket = await again(() => connect(env.BOARD.getByName(share.board), { project: share.project, share: share.id }));
  // The board's own words are for its owner.
  if (socket instanceof Response) return socket.status === 429 ? failure(429, "Too many people look at this link") : socket.status === 410 ? gone() : failure(503, "The board did not answer");
  // A link withdrawn between the look and the socket must not be served.
  const still = await shareOf(env, hash);
  if (!still) {
    socket.close();
    return gone();
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter(), utf8 = new TextEncoder();
  let open = true, unread = 0, last = "";
  const end = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    clearTimeout(stop);
    socket.close();
    writer.close().catch(() => {});
  };
  const send = (event: Any) => {
    if (!open) return;
    const out = visibleEvent(event);
    if (!out) return;
    if (out.type === "board") {
      // What only the owner sees has changed: a visitor is not even told that something has.
      const { seq: _, ...rest } = out.data, seen = JSON.stringify(rest);
      if (seen === last) return;
      last = seen;
    }
    const bytes = utf8.encode(`event: ${out.type}\ndata: ${JSON.stringify(out.data)}\n\n`);
    unread += bytes.length;
    writer.write(bytes).then(() => (unread -= bytes.length), end);
  };
  const ping = setInterval(() => send({ seq: 0, type: "ping", data: { seq: 0, timestamp_ms: Date.now(), type: "ping" } }), PING_MS);
  const stop = setTimeout(end, STREAM_MS);
  socket.addEventListener("message", ({ data }) => {
    if (unread > MAX_UNREAD) return end();
    try {
      for (const event of JSON.parse(data as string)) send(event);
    } catch {
      end();
    }
  });
  socket.addEventListener("close", end);
  socket.addEventListener("error", end);
  writer.closed.then(end, end);
  request.signal.addEventListener("abort", end);
  if (request.signal.aborted) end();
  socket.accept();
  return new Response(readable, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

function visibleEvent(event: Any): { type: string; data: Any } | null {
  if (event.type === "ping") return { type: "ping", data: event.data };
  if (event.type === "board") {
    const data = event.data ?? {}, board = data.board ?? {};
    const out = visible({ project: data.project, cards: board.cards, edges: board.edges, areas: data.areas, looks: data.looks }, data.project ?? "");
    return { type: "board", data: { type: "board", seq: event.seq, project: data.project, board: { cards: out.cards, edges: out.edges }, areas: out.areas } };
  }
  if (event.type === "artboard_reloaded") {
    const data = event.data ?? {};
    return { type: "artboard_reloaded", data: { type: "artboard_reloaded", seq: event.seq, project: data.project, card_id: data.card_id, revision: revisionOut(data.revision, data.look) } };
  }
  return null;
}

async function connect(board: DurableObjectStub<Board>, query: Record<string, string>): Promise<WebSocket | Response> {
  const response = await board.fetch(`https://board/?${new URLSearchParams(query)}`, { headers: { upgrade: "websocket" } });
  return response.webSocket ?? response;
}
