/**
 * A stand-in for Napkin's wasm that keeps the promises of engine/wasm/ABI.md with a tiny board of notes. Only for tests: it takes the
 * place of src/module.ts (see vitest.config.ts), so that the host in src/engine.ts, pointers and all, is what is tested.
 *
 * A card whose text is TRAP is written, and then the call stops as a trap would; GROW makes the memory large. A card with a `file`
 * is a page: JSON that says up to which scale there is memory for it (`fits`), and how much less there is once an instance has
 * drawn (`later`). `DEEP` in the file stops at every scale, for another reason.
 */
import { hex } from "../src/body";
import type { Exports, Imports } from "../src/module";

type Event = { seq: number; type: string; data: Record<string, unknown> };
type Hub = { seq: number; lost: number; events: Event[]; agents: { name: string; last_seen_ms: number }[]; claims: { target: string; agent: string; expires: number }[]; selection: unknown; edges: { id: string; from: string; to: string }[] };
type Card = { id: string; text: string; picked?: string; file?: string; [key: string]: unknown };
class Refusal extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
const IDLE = 600_000, KEPT = 20;

export const LARGE_BYTES = 64 * 1024 * 1024, SMALL_BYTES = 16 * 1024 * 1024;
/** Here each instance has a memory of its own. */
export function giveBack() {}
export const usedBy = ({ memory }: Exports) => memory.buffer.byteLength;

export function instantiate(env: Imports): Exports {
  const memory = new WebAssembly.Memory({ initial: 16 });
  const io = env as unknown as Record<string, (...args: number[]) => number>;
  const utf8 = new TextEncoder(), text = new TextDecoder();
  let top = 65536;
  const alloc = (n: number) => {
    const at = top;
    top = (top + n + 15) & ~15;
    if (top > memory.buffer.byteLength) memory.grow(Math.ceil((top - memory.buffer.byteLength) / 65536));
    return at;
  };
  const bytes = (at: number, n: number) => new Uint8Array(memory.buffer, at, n);
  const put = (said: string | Uint8Array): [number, number] => {
    const b = typeof said === "string" ? utf8.encode(said) : said, at = alloc(b.length || 1);
    bytes(at, b.length).set(b);
    return [at, b.length];
  };
  const say = (at: number, n: number) => text.decode(bytes(at, n));
  const taken = (n: number) => {
    const at = alloc(n || 1);
    if (n > 0) io.nw_take!(at, n);
    return bytes(at, n).slice();
  };
  const check = (n: number, what: string) => {
    if (n < 0) throw new Refusal(n === -2 ? 404 : 400, `${what}: ${n}`);
    return n;
  };
  const read = (path: string) => {
    const n = io.nw_fs_read!(...put(path));
    return n === -2 ? null : taken(check(n, path));
  };
  const write = (path: string, body: string | Uint8Array) => check(io.nw_fs_write!(...put(path), ...put(body)), path);
  const reply = (status: number, body: unknown, headers: object = { "content-type": "application/json" }) =>
    void io.nw_reply!(status, ...put(JSON.stringify(headers)), ...put(body instanceof Uint8Array ? body : JSON.stringify(body)));
  const now = () => io.nw_now_ms!();

  let config: { dataDir: string; workspaceDir: string; project: string; hub: string | null };
  let hubs: Record<string, Hub> = {}, trapped = false, drawn = 0;
  const lastTrap = alloc(4);
  const hub = (p: string): Hub => (hubs[p] ??= { seq: 0, lost: 0, events: [], agents: [], claims: [], selection: null, edges: [] });
  const file = (p: string) => `${config.dataDir}/projects/${p}/board.json`;
  const cards = (p: string): Card[] => JSON.parse(text.decode(read(file(p)) ?? utf8.encode("[]")));
  const publish = (p: string, type: string, data: object) => {
    const h = hub(p), seq = ++h.seq;
    if (type === "board" || type === "presence") h.events = h.events.filter((e) => e.type !== type);
    if (h.events.length >= KEPT) h.lost = h.events.shift()!.seq;
    h.events.push({ seq, type, data: { ...data, project: p, seq, type } });
  };
  const save = (p: string, all: Card[]) => {
    check(io.nw_fs_mkdir!(...put(`${config.dataDir}/projects/${p}`)), "mkdir");
    write(`${file(p)}.tmp`, JSON.stringify(all));
    check(io.nw_fs_rename!(...put(`${file(p)}.tmp`), ...put(file(p))), "rename");
    publish(p, "board", { board: { cards: all, edges: hub(p).edges } });
  };
  const project = (said: string | null | undefined) => {
    const p = said?.trim() || config.project;
    if (!/^[\w-]+$/.test(p)) throw new Refusal(400, `Invalid name ${p}`);
    return p;
  };
  const presence = (p: string) => publish(p, "presence", { agents: hub(p).agents.map((a) => a.name), claims: hub(p).claims });

  /** Draws a page, or stops as Blood does without memory (code 7) and as JavaScript does with too deep a stack. */
  const drawPage = (path: string, scale: number): string => {
    const page = text.decode(read(`${config.workspaceDir}/${path}`) ?? utf8.encode("{}"));
    if (page.includes("DEEP")) {
      trapped = true;
      throw new RangeError("Maximum call stack size exceeded");
    }
    const { fits = 4, later = 0 } = JSON.parse(page) as { fits?: number; later?: number };
    if (scale > fits - (drawn++ ? later : 0)) {
      trapped = true;
      new DataView(memory.buffer).setInt32(lastTrap, 7, true);
      throw new WebAssembly.RuntimeError("unreachable");
    }
    return hex(utf8.encode(page));
  };

  function run(op: string, caller: { project: string | null; agent: string | null; unreadableAgent: boolean }, input: Record<string, any>): unknown {
    const p = project(caller.project ?? input.project), h = hub(p), agent = caller.agent ?? input.agent ?? null;
    if (caller.unreadableAgent) throw new Refusal(400, "The X-Canvas-Agent header must be plain ASCII");
    if (agent) {
      const me = h.agents.find((a) => a.name === agent);
      if (me) me.last_seen_ms = now();
      else {
        h.agents.push({ name: agent, last_seen_ms: now() });
        presence(p);
      }
    }
    switch (op) {
      case "board.get": return { agents: h.agents, areas: [], cards: cards(p), claims: h.claims, edges: h.edges, project: p, selection: h.selection };
      case "card.add": {
        if (typeof input.text !== "string") throw new Refusal(400, "Invalid input: missing field `text`");
        const id = alloc(16);
        io.nw_random!(id, 16);
        const card: Card = { id: hex(bytes(id, 16)), ...input } as Card;
        save(p, [...cards(p), card]);
        if (card.text === "GROW") memory.grow(1100);
        if (card.text === "TRAP") {
          trapped = true;
          throw new WebAssembly.RuntimeError("unreachable");
        }
        return card;
      }
      case "artboard.shot": {
        const card = cards(p).find((c) => c.id === input.cardId);
        if (!card?.file) throw new Refusal(404, `No artboard ${input.cardId}`);
        return { revision: drawPage(card.file, input.scale ?? 1), scale: input.scale ?? 1 };
      }
      case "connect": {
        const id = alloc(16);
        io.nw_random!(id, 16);
        const edge = { id: hex(bytes(id, 16)), from: input.from as string, to: input.to as string };
        h.edges.push(edge);
        publish(p, "board", { board: { cards: cards(p), edges: h.edges } });
        return edge;
      }
      case "agents.list": return { agents: h.agents, claims: h.claims, messages: [] };
      case "agent.claim": {
        const claim = { target: input.targetId, agent, expires: now() + (input.ttlSeconds ?? 600) * 1000 };
        h.claims.push(claim);
        presence(p);
        return claim;
      }
      case "agent.broadcast": publish(p, "broadcast", { text: input.text }); return { ok: true };
      case "selection.set": h.selection = input; publish(p, "selection", { selection: input }); return input;
      case "selection.get": return h.selection;
      case "mention.wait": case "events.wait": {
        // As in the real one, waiting would never end here.
        if (typeof input.seconds !== "number") throw new Refusal(400, "Invalid input: seconds");
        if (input.seconds !== 0) throw new Error("asked to wait inside the object");
        if (op === "events.wait") {
          const since = input.since ?? h.seq, events = h.events.filter((e) => e.seq > since && (!input.types?.length || input.types.includes(e.type)));
          return { events: events.map((e) => e.data), next: h.seq, timedOut: events.length === 0 };
        }
        const all = cards(p), mine = all.filter((c) => c.text.includes(`@${agent}`) && !c.picked);
        for (const c of mine) c.picked = agent;
        if (mine.length) save(p, all);
        return { mentions: mine, timedOut: mine.length === 0 };
      }
      case "font.install": {
        const get = (url: string) => {
          const n = io.nw_fetched!(...put(url));
          if (n === -400) throw new Refusal(404, `Google Font \`${input.family}\` was not found`);
          if (n < 0) throw new Refusal(500, `the host did not load ${url}`);
          return taken(n);
        };
        const css = text.decode(get(`https://fonts.googleapis.com/css2?family=${input.family}`));
        const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!), got: Uint8Array[] = [], why: unknown[] = [];
        for (const url of urls) try { got.push(get(url)); } catch (e) { why.push(e); }
        if (why.length) throw why[0];
        check(io.nw_fs_mkdir!(...put(`${config.dataDir}/fonts`)), "mkdir");
        got.forEach((b, i) => write(`${config.dataDir}/fonts/${i}.ttf`, b));
        return { family: input.family, files: got.map((b) => b.length) };
      }
      case "file.read": {
        const b = read(`${config.workspaceDir}/${input.path}`);
        if (!b) throw new Refusal(404, `No file at ${input.path}`);
        return { bytes: b.length, path: input.path };
      }
      case "fonts.list": {
        const list = taken(check(io.nw_fs_list!(...put("/fonts")), "/fonts")), names: string[] = [];
        for (let i = 0; i < list.length; ) {
          const n = new DataView(list.buffer).getUint32(i + 1, true);
          names.push(text.decode(list.subarray(i + 5, i + 5 + n)));
          i += 5 + n;
        }
        return { fonts: names };
      }
      default: throw new Refusal(400, `the stand-in has no ${op}`);
    }
  }
  /** Runs an export; what it refuses is an answer, everything else goes on as a trap. */
  const answering = (work: () => unknown) => {
    if (trapped) throw new Error("called after a trap");
    try {
      const said = work();
      if (said !== undefined) reply(200, said);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      reply(e.status, { error: e.message });
    }
  };

  return {
    memory,
    blood_alloc: alloc,
    blood_free: () => {},
    __blood_last_trap_ptr: () => lastTrap,
    nw_open(at, n) {
      config = JSON.parse(say(at, n));
      hubs = config.hub ? JSON.parse(config.hub) : {};
      for (const [p, h] of Object.entries(hubs)) for (const e of h.events) if (e.type === "board") e.data = { board: { cards: cards(p), edges: h.edges ?? [] }, project: p, seq: e.seq, type: "board" };
      check(io.nw_fs_mkdir!(...put(config.dataDir)), "mkdir");
      return 1;
    },
    nw_handle: (a, an, b, bn, c, cn) => answering(() => {
      const body = say(c, cn).trim();
      let input: Record<string, any>;
      try {
        input = body === "" ? {} : JSON.parse(body);
      } catch {
        throw new Refusal(400, "Invalid JSON body");
      }
      return run(say(a, an), JSON.parse(say(b, bn)), input);
    }),
    nw_get: (a, an, b, bn, c, cn, d, dn) => answering(() => {
      const kind = say(a, an), p = project(say(b, bn)), name = say(c, cn), query = JSON.parse(say(d, dn));
      if (kind === "render" && !cards(p).some((c) => c.id === name)) throw new Refusal(404, `No card ${name}`);
      const page = kind === "render" && cards(p).find((c) => c.id === name)?.file;
      if (page) {
        const etag = `"${drawPage(page, Number(query.scale ?? 1))}-${Math.round(Number(query.scale ?? 1) * 100)}"`;
        const headers = { "content-type": "image/png", etag, "cache-control": "private, max-age=31536000, immutable" };
        return query.ifNoneMatch === etag ? reply(304, new Uint8Array(0), headers) : reply(200, utf8.encode(`${page} at ${query.scale ?? 1}`), headers);
      }
      const body = kind === "media" ? read(`${config.dataDir}/projects/${p}/media/${name}`) : utf8.encode(`${kind} of ${name} at ${query.scale ?? 1}`);
      if (!body) throw new Refusal(404, `No media file ${name} in ${p}`);
      if (query.ifNoneMatch === '"tag"') return reply(304, new Uint8Array(0), { etag: '"tag"' });
      reply(200, body, { "content-type": kind === "render" ? "image/png" : "application/octet-stream", etag: '"tag"' });
    }),
    nw_events: (a, n, since) => answering(() => {
      const p = project(say(a, n)), h = hub(p);
      if (since >= h.lost && since <= h.seq) return { seq: h.seq, snapshot: false, events: h.events.filter((e) => e.seq > since) };
      const event = (type: string, data: object) => ({ seq: h.seq, type, data: { ...data, project: p, seq: h.seq, type } });
      return { seq: h.seq, snapshot: true, events: [event("board", { board: { cards: cards(p) } }), event("presence", { agents: h.agents.map((x) => x.name) }), event("selection", { selection: h.selection })] };
    }),
    // As the real one: a board is on the disk already, so its event is kept without it.
    nw_dump: () => answering(() => Object.fromEntries(Object.entries(hubs).map(([p, h]) => [p, { ...h, events: h.events.map((e) => (e.type === "board" ? { ...e, data: null } : e)) }]))),
    nw_maintain() {
      let next = 0;
      for (const [p, h] of Object.entries(hubs)) {
        const before = h.claims.length + h.agents.length;
        h.claims = h.claims.filter((c) => c.expires > now());
        h.agents = h.agents.filter((a) => a.last_seen_ms + IDLE > now());
        if (h.claims.length + h.agents.length < before) presence(p);
        for (const t of [...h.claims.map((c) => c.expires), ...h.agents.map((a) => a.last_seen_ms + IDLE)]) next = next === 0 ? t : Math.min(next, t);
      }
      return next;
    },
    nw_files_changed(at, n) {
      for (const path of JSON.parse(say(at, n)) as string[]) if (path.endsWith(".html")) save(config.project, [...cards(config.project), { id: path, text: path }]);
      return 1;
    },
    nw_render() {
      throw new Error("only the real one draws tiles");
    },
    nw_leave(a, an, b, bn) {
      const h = hub(say(a, an)), agent = say(b, bn);
      h.agents = h.agents.filter((x) => x.name !== agent);
      h.claims = h.claims.filter((c) => c.agent !== agent);
      presence(say(a, an));
      return 1;
    },
  };
}
