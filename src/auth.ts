import { answer, failure, json, text } from "./reply";
import { hex, readBody } from "./body";

const COOKIE = "canvas_session", DAYS_30 = 2592000;
/** Served without a token: the page, its files, the licences, health and the sign-in. */
const PUBLIC = new Set(["/licenses", "/health", "/", "/app.css", "/app.js", "/view.css", "/look/onest.woff2", "/api/auth/login", "/api/auth/logout", "/api/auth/me"]);

const sha256 = (said: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(said));
/** Digests are compared, so that not even the length of the token shows in the time it takes. */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(x, y);
}
const session = async (token: string) => hex(new Uint8Array(await sha256(`napkin-canvas-session-v1:${token}`)));

/** `Authorization: Bearer`, `X-Canvas-Token` or the session's cookie. */
export async function isSignedIn(request: Request, token: string): Promise<boolean> {
  const bearer = /^bearer[ \t]+(.*)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1];
  if (bearer !== undefined && (await same(bearer.trim(), token))) return true;
  const header = request.headers.get("x-canvas-token");
  if (header !== null && (await same(header.trim(), token))) return true;
  const cookie = (request.headers.get("cookie") ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`) && c.length > COOKIE.length + 1);
  return cookie !== undefined && (await same(cookie.slice(COOKIE.length + 1), await session(token)));
}

/** Neither the token nor a link's secret may travel in the open. */
export const isOpen = (url: URL) => url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

/** What every request but a visitor's passes first: no other site's page may ask, and all but the sign-in needs the token. */
export async function guard(request: Request, url: URL, token: string): Promise<Response | null> {
  const origin = request.headers.get("origin");
  if (origin !== null && URL.parse(origin)?.host !== url.host) return failure(403, "Requests from web pages are not accepted by the canvas server");
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (!PUBLIC.has(url.pathname) && !(await isSignedIn(request, token))) {
    const refused = failure(401, "Authentication required");
    // MCP asks for this; there is no sign-in in a browser for it, only the token.
    if (url.pathname === "/mcp") refused.headers.set("www-authenticate", 'Bearer realm="napkin"');
    return refused;
  }
  return null;
}

export async function login(request: Request, url: URL, token: string, limit: RateLimit): Promise<Response> {
  // Before the token is looked at: a guess that is right must not be answered faster than others.
  const { success } = await limit.limit({ key: request.headers.get("cf-connecting-ip") ?? "" });
  if (!success) return failure(429, "Too many sign-ins. Try again in a minute");
  const body = await readBody(request, 64 * 1024);
  if (!body) return text(413, TOO_LARGE);
  let given: unknown;
  try {
    const input: unknown = JSON.parse(new TextDecoder().decode(body));
    if (typeof input !== "object" || input === null) return failure(400, "Invalid JSON body: expected an object with a token");
    given = "token" in input ? input.token : "";
  } catch {
    return failure(400, "Invalid JSON body");
  }
  if (typeof given !== "string") return failure(400, "Invalid JSON body: token must be a string");
  if (!(await same(given.trim(), token))) return failure(401, "Invalid token");
  return answer({ authRequired: true, authenticated: true, ok: true }, { "set-cookie": cookie(await session(token), DAYS_30, url) });
}

export function logout(url: URL): Response {
  return new Response(JSON.stringify({ authenticated: false, ok: true }), { headers: { ...json, "set-cookie": cookie("", 0, url) } });
}

const cookie = (value: string, seconds: number, url: URL) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${url.protocol === "https:" ? "; Secure" : ""}`;

export const TOO_LARGE = "Failed to buffer the request body: length limit exceeded";
