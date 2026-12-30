import { env, exports } from "cloudflare:workers";
import type { BoardEvent } from "../src/engine";

export const TOKEN = "test-token-that-is-a-secret";
export const URL_ = "https://board.test";

export const send = (path: string, init: RequestInit = {}, token: string | null = TOKEN) => {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  return exports.default.fetch(new Request(`${URL_}${path}`, { ...init, headers }));
};

/** One operation on `board`; the answer's JSON. Fails when it is refused, unless `status` is expected. */
export async function call<T = any>(op: string, body: object = {}, { board = "", agent = "", id = "", status = 200, project = "" } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(board && { "x-canvas-board": board }), ...(agent && { "x-canvas-agent": agent }), ...(id && { "idempotency-key": id }) };
  const r = await send(`/api/${op}${project && `?project=${project}`}`, { method: "POST", body: JSON.stringify(body), headers });
  const said = await r.text();
  if (r.status !== status) throw new Error(`${op}: ${r.status} ${said}`);
  return JSON.parse(said) as T;
}

let made = 0;
export async function newBoard(): Promise<string> {
  return (await call("boards.create", { name: `test ${++made} ${crypto.randomUUID().slice(0, 8)}` })).board.id;
}
export const stub = (board: string) => env.BOARD.getByName(board);
export const texts = async (board: string) => ((await call("board.get", {}, { board })).cards as { text: string }[]).map((c) => c.text);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A page's event stream. */
export class Page {
  private buffer = "";
  private constructor(readonly response: Response, private readonly reader: ReadableStreamDefaultReader<string>) {}
  static async open(board: string, last?: number): Promise<Page> {
    const r = await send(`/api/events?project=default&board=${board}`, { headers: last === undefined ? {} : { "last-event-id": String(last) } });
    if (r.status !== 200) throw new Error(`events: ${r.status} ${await r.text()}`);
    return new Page(r, r.body!.pipeThrough(new TextDecoderStream()).getReader());
  }
  /** The next event; null when the stream has ended. */
  async next(ms = 30_000): Promise<(BoardEvent & { id: number }) | null> {
    while (!this.buffer.includes("\n\n")) {
      const { done, value } = await Promise.race([this.reader.read(), sleep(ms).then(() => Promise.reject(new Error("no event")))]);
      if (done) return null;
      this.buffer += value;
    }
    const end = this.buffer.indexOf("\n\n"), lines = this.buffer.slice(0, end).split("\n");
    this.buffer = this.buffer.slice(end + 2);
    const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
    return { id: Number(field("id")), seq: Number(field("id")), type: field("event"), data: JSON.parse(field("data")) };
  }
  async take(n: number) {
    const out = [];
    for (let i = 0; i < n; i++) out.push((await this.next())!);
    return out;
  }
  close = () => this.reader.cancel();
}
