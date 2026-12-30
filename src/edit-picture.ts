import type { Drawn, Failed } from "./board";
import { log } from "./engine";
import { picture } from "./stored";

/*
 * The new picture of a design together with the answer to a change of it, for a page that asks with `picture=CARD&scale=N` in the address of
 * `artboard.patch` or `file.write`. The answer goes out first, as soon as the change is saved: no drawing can hold it up or spoil it. The
 * picture is what `GET /render` answers, asked for in the same way, so it is drawn and saved once, whoever else asks.
 *
 * In the body: the length of the answer (4 bytes, big endian) and the answer, the length of a line of JSON and that line, `{status, etag,
 * type, size}`, and the picture. Without a picture the status is not 200 and nothing follows: then the page asks for it as ever.
 */
export const EDIT_PICTURE = "application/x-napkin-edit";
const WRITES = new Set(["artboard.patch", "file.write"]), SCALES = new Set(["0.25", "0.5", "1", "2"]);

export type Wanted = { project: string; card: string; scale: string };
/** What a page asked for with this change, if anything. */
export function pictureWanted(op: string, url: URL): Wanted | null {
  const { searchParams: said } = url, project = said.get("project")?.trim(), card = said.get("picture"), scale = said.get("scale");
  return WRITES.has(op) && project && card && scale && SCALES.has(scale) ? { project, card, scale } : null;
}

const utf8 = new TextEncoder();
function withLength(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

/** `answered` is the board's answer to a change that is saved, all of it here. */
export async function withPicture(env: Env, answered: Response, draw: (failed?: Failed) => Promise<Drawn>): Promise<Response> {
  const said = new Uint8Array(await answered.arrayBuffer()), { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void send(env, said, writable.getWriter(), draw);
  const out = new Response(readable, answered);
  out.headers.delete("content-length");
  out.headers.set("content-type", EDIT_PICTURE);
  out.headers.set("cache-control", "no-store, no-transform");
  return out;
}

async function send(env: Env, said: Uint8Array, writer: WritableStreamDefaultWriter<Uint8Array>, draw: (failed?: Failed) => Promise<Drawn>) {
  try {
    await writer.write(withLength(said));
    let drawn: Response | null = null;
    try {
      drawn = await picture(env, draw);
    } catch (e) {
      log("no picture came with a change", { error: String(e) }, "error");
    }
    const bytes = drawn?.status === 200 ? new Uint8Array(await drawn.arrayBuffer()) : new Uint8Array(0);
    if (drawn?.status !== 200) await drawn?.body?.cancel();
    await writer.write(withLength(utf8.encode(JSON.stringify({ status: drawn?.status ?? 503, etag: drawn?.headers.get("etag") ?? null, type: drawn?.headers.get("content-type") ?? null, size: bytes.length }))));
    if (bytes.length) await writer.write(bytes);
    await writer.close();
  } catch {
    // The page has gone. What it changed is saved.
    writer.abort().catch(() => {});
  }
}
