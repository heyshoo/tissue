/**
 * A Worker of its own, `tissue-pictures` (wrangler.pictures.jsonc), which only has the pictures of view-only links and is the only one
 * with Cloudflare's cache before it (https://developers.cloudflare.com/workers/cache/). What the cache has runs no Worker and counts
 * on no limit; for all else this one asks the board's Worker. It is apart because that cache is for all or nothing: it knows neither
 * cookies nor tokens, and would keep every answer that does not forbid it.
 *
 * So only `/picture/<object>?board=<secret>` is let through, spelled in that one way, and only what the board's Worker says may be kept is.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { whole } from "./again";
import { isOpen } from "./auth";
import type { VisitorPictures } from "./share";

type FrontEnv = { MAIN: Service<typeof VisitorPictures> };
type Purge = (what: { tags: string[] }) => Promise<{ success: boolean; errors?: unknown[] }>;

const ADDRESS = /^\/picture\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\?board=([0-9a-f]{64})$/;
/**
 * What takes longer is not kept: its link may have been withdrawn since it was looked at. Well below the minute after which the index
 * object purges a second time (`LATE_MS`), so that whatever was on its way at the first is in the cache by then, and goes.
 */
const KEPT_WITHIN_MS = 30_000;
const NOT_KEPT = { "cache-control": "no-store", "cloudflare-cdn-cache-control": "no-store" };
/** As `log` in engine.ts, which would bring the wasm with it. */
const say = (message: string, more: object) => console.error(JSON.stringify({ message, ...more }));
const refused = (status: number) => new Response(null, { status, headers: NOT_KEPT });

export default class Front extends WorkerEntrypoint<FrontEnv> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url), [, object, secret] = ADDRESS.exec(url.pathname + url.search) ?? [];
    if (isOpen(url) || !object || !secret || (request.method !== "GET" && request.method !== "HEAD")) return refused(404);
    const asked = Date.now();
    try {
      const answer = await whole(await this.env.MAIN.picture(object, secret, request.headers.get("cf-connecting-ip")));
      if (answer.status === 200 && answer.headers.has("cloudflare-cdn-cache-control") && Date.now() - asked < KEPT_WITHIN_MS) return answer;
      const out = new Response(answer.body, answer);
      for (const [name, value] of Object.entries(NOT_KEPT)) out.headers.set(name, value);
      return out;
    } catch (e) {
      say("a picture could not be asked for", { error: String(e) });
      return refused(503);
    }
  }

  /** For the index object. Throws when it did not work. */
  async purge(tags: string[]): Promise<void> {
    const { cache } = this.ctx as { cache?: { purge: Purge } };
    if (!cache) return say("there is no cache to purge", { tags: tags.length }); // on your own machine
    const { success, errors } = await cache.purge({ tags });
    if (!success) throw new Error(`the cache was not purged: ${JSON.stringify(errors)}`);
  }
}
