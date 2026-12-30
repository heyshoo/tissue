import { again } from "./again";
import { PROJECT, type Call, type Ran } from "./board";
import type { BoardEvent } from "./engine";
import { json } from "./reply";

/*
 * What takes long is held here, in the Worker, so that the board's object can sleep: a page's event stream and an agent's wait
 * each hold a WebSocket to the object, which survives its sleep. When that socket ends, the page's stream ends too; the page
 * connects again and says which event it had last.
 */

const PING_MS = 15_000;
/** Bytes a slow reader may leave unread before its stream ends. What comes together goes out together, as one board may be larger. */
const MAX_UNREAD = 1024 * 1024;
const BEAT_MS = 1000;
const DEFAULT_WAIT_S = 50, MAX_WAIT_S = 240; // as ops_agents.blood

type Board = DurableObjectStub<import("./board").Board>;

async function connect(board: Board, query: Record<string, string>): Promise<WebSocket | Response> {
  const response = await board.fetch(`https://board/?${new URLSearchParams(query)}`, { headers: { upgrade: "websocket" } });
  return response.webSocket ?? response;
}

/** `GET /api/events`. `board` gives a new stub each time. */
export async function eventStream(request: Request, board: () => Board, project: string | null): Promise<Response> {
  const last = /^\+?(\d+)$/.exec(request.headers.get("last-event-id")?.trim() ?? "")?.[1];
  const socket = await again(() => connect(board(), { project: project ?? "", ...(last !== undefined && { since: last }) }));
  if (socket instanceof Response) return socket;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter(), utf8 = new TextEncoder();
  let unread = 0, open = true;
  const end = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    socket.close();
    writer.close().catch(() => {}); // the reader may have left
  };
  const send = (event: BoardEvent) => {
    if (!open) return;
    const bytes = utf8.encode(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n${event.seq > 0 ? `id: ${event.seq}\n` : ""}\n`);
    unread += bytes.length;
    writer.write(bytes).then(() => (unread -= bytes.length), end);
  };
  const ping = setInterval(() => send({ seq: 0, type: "ping", data: { seq: 0, timestamp_ms: Date.now(), type: "ping" } }), PING_MS);
  socket.addEventListener("message", ({ data }) => {
    if (unread > MAX_UNREAD) return end();
    (JSON.parse(data as string) as BoardEvent[]).forEach(send);
  });
  socket.addEventListener("close", end);
  socket.addEventListener("error", end);
  writer.closed.then(end, end);
  request.signal.addEventListener("abort", end);
  if (request.signal.aborted) end();
  socket.accept();
  return new Response(readable, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

/** How many ms a wait may take; null when `seconds` is wrong, which Napkin says itself. */
function patience(seconds: unknown): number | null {
  if (seconds === undefined || seconds === null) return DEFAULT_WAIT_S * 1000;
  return Number.isInteger(seconds) && (seconds as number) >= 0 ? Math.min(seconds as number, MAX_WAIT_S) * 1000 : null;
}

/**
 * `mention.wait` and `events.wait`: listens first, then asks without waiting, and again after every event that can matter.
 * `findBoard` is asked anew after a lost connection, as the board may have been deleted; it gives the refusal then.
 *
 * Whoever has gone must not take a note, and only a failing write shows for sure that somebody has: so as soon as Napkin has
 * said "nothing yet" the answer begins, with a blank every second, which JSON allows. If the wait fails after that it ends as
 * "nothing yet", and the next call gets to hear why.
 */
export async function wait(request: Request, call: Call, input: Record<string, unknown>, findBoard: () => Promise<Board | Response>): Promise<Response> {
  let asked = false;
  const ask = async (board: Board) => {
    const { response } = (await board.run({ ...call, again: asked }, new TextEncoder().encode(JSON.stringify(input)))) as Ran;
    const body = await response.text();
    asked = true;
    const nothing = response.status === 200 ? (JSON.parse(body) as { timedOut?: boolean; next?: number }) : null;
    return { response: new Response(body, response), nothing: nothing?.timedOut ? { body, next: nothing.next } : null };
  };
  const ms = patience(input.seconds);
  if (!ms) {
    return again(async () => {
      const board = await findBoard();
      return board instanceof Response ? board : (await ask(board)).response;
    });
  }
  const deadline = Date.now() + ms;
  // Only a saved board can hold a new mention.
  const types = call.op === "mention.wait" ? ["board"] : Array.isArray(input.types) ? (input.types as unknown[]) : [];
  const project = call.project || (typeof input.project === "string" ? input.project : "") || PROJECT;
  const caller = new AbortController(), gone = () => caller.signal.aborted;
  request.signal.addEventListener("abort", () => caller.abort());
  if (request.signal.aborted) caller.abort();

  const settle = async (notYet: (body: string) => void): Promise<Response> => {
    for (let pause = 100; !gone(); pause = Math.min(pause * 2, 2000)) {
      try {
        const board = await findBoard();
        if (board instanceof Response) return board;
        const bell = await listen(board, project, types, caller.signal);
        if (bell instanceof Response) return bell;
        try {
          while (!gone()) {
            const { response, nothing } = await ask(board);
            const left = deadline - Date.now();
            if (!nothing || left <= 0) return response;
            notYet(nothing.body);
            if (call.op === "events.wait") input.since = nothing.next;
            const heard = await bell.next(left);
            if (heard === "late") return response;
            if (heard === "gone") break;
          }
        } finally {
          bell.close();
        }
      } catch (e) {
        // The object was restarted. Asking again is safe: a mention that this agent took already is given to it again.
        if (Date.now() >= deadline || (e as { overloaded?: boolean }).overloaded) throw e;
      }
      if (!gone()) await scheduler.wait(Math.min(pause * (0.5 + Math.random() / 2), Math.max(0, deadline - Date.now())));
    }
    return new Response(null, { status: 499 }); // nobody reads it
  };

  return new Promise((resolve, reject) => {
    const utf8 = new TextEncoder();
    let writer: WritableStreamDefaultWriter<Uint8Array> | null = null, beat: ReturnType<typeof setInterval>, nothing = "";
    const finish = (body: string) => {
      clearInterval(beat);
      writer!.write(utf8.encode(body)).then(() => writer!.close()).catch(() => {}); // the caller may have gone
    };
    settle((body) => {
      nothing = body;
      if (writer) return;
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      writer = writable.getWriter();
      writer.closed.catch(() => caller.abort());
      beat = setInterval(() => writer!.write(utf8.encode(" ")).catch(() => caller.abort()), BEAT_MS);
      resolve(new Response(readable, { headers: json }));
    }).then(
      async (response) => (writer ? finish(response.status === 200 ? await response.text() : nothing) : resolve(response)),
      (e: unknown) => (writer ? finish(nothing) : reject(e)),
    );
  });
}

/** Rings for each event of `types` (all, when there are none), also for one that came before `next` was called. */
async function listen(board: Board, project: string, types: unknown[], signal: AbortSignal) {
  const socket = await connect(board, { project, bell: "1" });
  if (socket instanceof Response) return socket;
  let rung = false, gone = signal.aborted, wake = () => {};
  socket.addEventListener("message", ({ data }) => {
    if ((JSON.parse(data as string) as BoardEvent[]).some((e) => types.length === 0 || types.includes(e.type))) rung = true;
    wake();
  });
  const lost = () => {
    gone = true;
    wake();
  };
  socket.addEventListener("close", lost);
  socket.addEventListener("error", lost);
  signal.addEventListener("abort", lost);
  socket.accept();
  return {
    async next(ms: number): Promise<"rung" | "late" | "gone"> {
      const until = Date.now() + ms;
      while (!rung && !gone) {
        const left = until - Date.now();
        if (left <= 0) return "late";
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      const heard = gone ? "gone" : "rung";
      rung = false;
      return heard;
    },
    close() {
      signal.removeEventListener("abort", lost);
      socket.close();
    },
  };
}
