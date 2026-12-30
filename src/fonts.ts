import { readBody } from "./body";
import { log, type Fetched } from "./engine";

const HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);
const MAX_FILES = 33; // a stylesheet and Napkin's 32 font files
const MAX_CSS_BYTES = 2 * 1024 * 1024, MAX_FONT_BYTES = 15 * 1024 * 1024;
/** Everything for one family: it goes to the board in one call, which takes 32 MB. */
const MAX_ALL_BYTES = 24 * 1024 * 1024;
const MAX_REDIRECTS = 4, TIMEOUT_MS = 30_000;
const NO_ANSWER = 0;

/** Loads from Google Fonts what Napkin asked for: only from Google's two font hosts, wherever a redirect points. */
export async function fetchFonts(urls: string[]): Promise<Fetched> {
  // Everything has an answer, also what is over the limits, or Napkin would ask for it again.
  const got: Fetched = Object.fromEntries(urls.map((url) => [url, NO_ANSWER])), waiting = urls.slice(0, MAX_FILES);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let left = MAX_ALL_BYTES;
  const spend = (bytes: number) => (left -= bytes) >= 0;
  const loadAll = async () => {
    for (let url = waiting.shift(); url !== undefined && left > 0; url = waiting.shift()) got[url] = await load(url, signal, spend).catch(() => NO_ANSWER);
  };
  await Promise.all([loadAll(), loadAll()]); // two at a time
  if (left < 0) log("a font family is over the limit", { bytes: MAX_ALL_BYTES });
  return got;
}

async function load(said: string, signal: AbortSignal, spend: (bytes: number) => boolean): Promise<Uint8Array | number> {
  let url = said;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const at = URL.parse(url);
    if (!at || at.protocol !== "https:" || at.port !== "" || at.username || at.password || !HOSTS.has(at.hostname)) return NO_ANSWER;
    // An old browser's name: then Google answers with one whole .ttf per weight, not with pieces.
    const response = await fetch(at, { redirect: "manual", signal, headers: { "user-agent": "Mozilla/4.0" } });
    const onward = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && onward) {
      await response.body?.cancel();
      url = new URL(onward, at).href;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return response.status;
    }
    return (await readBody(response, at.hostname === "fonts.googleapis.com" ? MAX_CSS_BYTES : MAX_FONT_BYTES, spend)) ?? NO_ANSWER;
  }
  return NO_ANSWER;
}
