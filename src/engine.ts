import { DIR, EBADF, EINVAL, EFBIG, ENOENT, FileError, nameOf, type Entry, type Files } from "./files";
import { giveBack, instantiate, LARGE_BYTES, usedBy, type Exports, type Imports } from "./module";
import { TooMuch } from "./reply";

/** Above LARGE_BYTES or this an instance is closed between two calls: wasm memory only grows, and 128 MB are for everything in the isolate. */
const MAX_UNCACHED_BYTES = 16 * 1024 * 1024;
/** Of the 1023 boxes that an instance can make in its life (engine/wasm/ABI.md). The rest are for one call: a PDF takes one or more for each page. */
const MAX_BOXES = 400, ALL_BOXES = 1023;

/** What the wasm may have at most (`--max-memory` in engine/build.sh), and Blood's code for a trap because that was not enough (`arena_out_of_memory`). */
export const MOST_MEMORY_MB = 96;
const OUT_OF_MEMORY = 7;

/** The cards of a project, and of all of them, as JSON. The wasm holds them several times while it works, and has no room for much more. */
const MAX_CARDS_MB = 6, MAX_ALL_CARDS_MB = 12;

/** `reach`, of `render`: how many pixels beyond the picture count for what is on it, as glass and wide shadows read them. */
export type Reply = { status: number; headers: Record<string, string>; body: Uint8Array; reach?: number };
export type BoardEvent = { seq: number; type: string; data: unknown };
/** Why a call stopped: no memory was left, no box, too much inside one another, or anything else. */
export type Why = "memory" | "boxes" | "depth" | "other";
/** What was loaded from the network before a call: the bytes at an address, or the status that was not 2xx. */
export type Fetched = Record<string, Uint8Array | number>;
export type Config = { dataDir: string; workspaceDir: string; project: string; hub: string | null };

const utf8 = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const textOf = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

/**
 * One instance of Napkin for one board, and the imports it runs on. Every call is synchronous. After an exception out of any
 * method the instance may be in any state: `close` it.
 */
export class Engine {
  private readonly wasm: Exports;
  private pending: Uint8Array = new Uint8Array(0);
  private reply: Reply | null = null;
  private readonly opened = new Map<number, Entry>();
  private nextOpened = 3;
  private now = Date.now();
  private fetched: Fetched = {};
  private wanted = new Set<string>();
  /** While `render` works: what a page lacks was said when its whole picture was drawn. */
  private quiet = false;
  /** The page read last: when a drawing stops, that is the one. */
  page: string | null = null;

  constructor(private readonly files: Files, config: Config, mostSpare: number) {
    this.wasm = instantiate(this.imports(), mostSpare);
    try {
      if (this.texts([JSON.stringify(config)], (p, n) => this.wasm.nw_open(p!, n!)) !== 1) throw new Error("the board could not be opened");
    } catch (e) {
      this.close();
      throw e;
    }
  }

  /** The end of this instance: nothing of it may be called after that, as the next one gets its memory. */
  close() {
    giveBack(this.wasm);
  }

  /** Sets the time, which stands still during an operation, and what was fetched for it. */
  begin(now: number, fetched: Fetched = {}) {
    this.now = now;
    this.fetched = fetched;
    this.wanted = new Set();
    this.page = null;
  }
  /** Addresses that the last operation asked for and the host had not loaded. */
  get wants(): string[] {
    return [...this.wanted];
  }
  get memoryBytes(): number {
    return usedBy(this.wasm);
  }
  /** Whether its memory is large, whatever it uses of it: it may be from an instance before. */
  get hasLargeMemory(): boolean {
    return this.wasm.memory.buffer.byteLength > LARGE_BYTES;
  }
  /** Whether it is time for a new instance. */
  get isLarge(): boolean {
    return this.boxes > MAX_BOXES || this.memoryBytes > LARGE_BYTES || (this.wasm.nw_uncached_bytes?.() ?? 0) > MAX_UNCACHED_BYTES;
  }

  /** After a call that used up the boxes: photos or pages may be missing from its answer, and nobody would say so. */
  checkBoxes() {
    if (this.boxes >= ALL_BOXES) throw new NoBox("the module has no box left");
  }
  private get boxes(): number {
    return this.wasm.nw_boxes_made?.() ?? 0;
  }

  /** After an exception: what it was, or null when it was not the module that stopped. */
  whyStopped(e: unknown): Why | null {
    if (e instanceof NoRoom) return "memory";
    if (e instanceof NoBox) return "boxes";
    if (e instanceof RangeError) return /call stack/.test(e.message) ? "depth" : "other";
    if (!(e instanceof WebAssembly.RuntimeError)) return null;
    const at = this.wasm.__blood_last_trap_ptr?.() ?? 0;
    return at !== 0 && new DataView(this.wasm.memory.buffer).getInt32(at >>> 0, true) === OUT_OF_MEMORY ? "memory" : this.hasBox() ? "other" : "boxes";
  }

  /** Also after a trap, when counting may stop as well. */
  private hasBox(): boolean {
    try {
      return this.boxes < ALL_BOXES;
    } catch {
      return true;
    }
  }

  handle(op: string, caller: object, body: Uint8Array): Reply {
    return this.answered(() => this.texts([op, JSON.stringify(caller), body], (...a) => this.wasm.nw_handle(...(a as Six))));
  }
  get(kind: string, project: string, name: string, query: Record<string, string>): Reply {
    return this.answered(() => this.texts([kind, project, name, JSON.stringify(query)], (...a) => this.wasm.nw_get(...(a as Eight))));
  }
  /** The page at `path` as it is now, with nothing kept from before or for later; 400 with Napkin's reason when it cannot be drawn. */
  render(path: string, width: number, height: number, scale: number): Reply {
    this.quiet = true;
    try {
      return this.answered(() => this.texts([path], (p, n) => this.wasm.nw_render(p!, n!, width, height, scale)));
    } finally {
      this.quiet = false;
    }
  }
  events(project: string, since: number): Reply {
    return this.answered(() => this.texts([project], (p, n) => this.wasm.nw_events(p!, n!, since)));
  }
  dump(): string {
    const { status, body } = this.answered(() => this.wasm.nw_dump());
    if (status !== 200) throw new Error(`nw_dump: ${textOf(body)}`);
    return textOf(body);
  }
  /** Drops what has expired; when the next thing does, in ms, 0 for never. */
  maintain(): number {
    const next = this.wasm.nw_maintain();
    if (next < 0) throw new Error("nw_maintain: no board is open");
    return next;
  }
  filesChanged(paths: string[]) {
    if (this.texts([JSON.stringify(paths)], (p, n) => this.wasm.nw_files_changed(p!, n!)) !== 1) throw new Error("nw_files_changed failed");
  }

  leave(project: string, agent: string) {
    if (this.texts([project, agent], (...a) => this.wasm.nw_leave(...(a as Four))) !== 1) throw new Error("nw_leave failed");
  }

  private answered(call: () => void): Reply {
    this.reply = null;
    call();
    // `call` sets it through nw_reply, which the compiler cannot see.
    const reply = this.reply as Reply | null;
    if (!reply) throw new Error("no answer from the module");
    return reply;
  }

  /** Runs `call` with each text as a pointer and a length. After a trap nothing is freed: the memory goes with the instance. */
  private texts<T>(texts: (string | Uint8Array)[], call: (...args: number[]) => T): T {
    const args: number[] = [];
    for (const text of texts) {
      const bytes = typeof text === "string" ? utf8.encode(text) : text;
      const at = this.wasm.blood_alloc(bytes.length || 1, 16) >>> 0;
      if (at === 0) throw new NoRoom("the module is out of memory");
      this.view(at, bytes.length).set(bytes);
      args.push(at, bytes.length);
    }
    const result = call(...args);
    for (let i = 0; i < args.length; i += 2) this.wasm.blood_free(args[i]!, args[i + 1] || 1);
    return result;
  }

  private view(at: number, n: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.wasm.memory.buffer as ArrayBuffer, at >>> 0, n >>> 0);
  }

  private imports(): Imports {
    const said = (at: number, n: number) => textOf(this.view(at, n));
    const path = (at: number, n: number) => {
      try {
        return strict.decode(this.view(at, n));
      } catch {
        throw new FileError(EINVAL, "a path that is not UTF-8");
      }
    };
    // Bytes are kept for `nw_take`.
    const give = (bytes: Uint8Array) => {
      if (bytes.length > 0x7fffffff) throw new FileError(EFBIG, "too much to give");
      this.pending = bytes;
      return bytes.length;
    };
    // An expected failure is a number for the module. Anything else (a full disk, say) goes through it and rolls back.
    const file = (work: () => number | void) => {
      try {
        return work() ?? 0;
      } catch (e) {
        if (e instanceof FileError) return -e.errno;
        throw e;
      }
    };
    const open = (n: number) => {
      const entry = this.opened.get(n);
      if (!entry) throw new FileError(EBADF, "not an open file");
      return entry;
    };
    const { files } = this;
    const see = (path: string) => {
      if (/\.html?$/i.test(path)) this.page = path;
      return path;
    };
    /** Before `size` bytes take the place of `path`. Only what makes it larger is refused, and only then all files are looked at. */
    const checkBoard = (path: string, size: number) => {
      if (nameOf(path) !== "board.json") return path;
      const before = files.find(path).entry?.size ?? 0;
      if (size <= before) return path;
      const full = size > MAX_CARDS_MB * 1048576 ? `this project have too much text: ${MAX_CARDS_MB}` : files.bytesNamed("board.json") - before + size > MAX_ALL_CARDS_MB * 1048576 ? `all projects have too much text: ${MAX_ALL_CARDS_MB}` : "";
      if (full) throw new TooMuch(`The cards of ${full} MB is the most. Delete cards, or put long texts into files (file_write)`);
      return path;
    };
    // What `pkg/sk/native/shared.c` keeps for the process; an instance has one thread.
    const numbers = new BigUint64Array(8), taken = [0, 0, 0, 0];
    let count = 0;
    const env: Record<string, string> = { XDG_DATA_HOME: "/" }; // Napkin looks for fonts in $XDG_DATA_HOME/fonts

    return {
      nw_fs_read: (p: number, n: number) => file(() => give(files.read(files.file(see(path(p, n)))))),
      nw_fs_stat: (p: number, n: number) => file(() => give(statBytes(files.stat(path(p, n))))),
      nw_fs_list: (p: number, n: number) => file(() => give(listBytes(files.list(path(p, n))))),
      nw_fs_resolve: (p: number, n: number) => file(() => give(utf8.encode(files.find(path(p, n)).path))),
      nw_fs_open: (p: number, n: number) => file(() => {
        this.opened.set(this.nextOpened, files.file(see(path(p, n))));
        return this.nextOpened++;
      }),
      nw_fs_stat_open: (f: number) => file(() => give(statBytes(open(f)))),
      nw_fs_read_open: (f: number, at: number, len: number) => file(() => give(files.read(open(f), at, len >>> 0))),
      nw_fs_close: (f: number) => (this.opened.delete(f) ? 0 : -EBADF),
      nw_fs_write: (p: number, n: number, q: number, m: number) => file(() => files.write(checkBoard(path(p, n), m >>> 0), this.view(q, m), this.now)),
      nw_fs_mkdir: (p: number, n: number) => file(() => files.makeDir(path(p, n), this.now)),
      nw_fs_remove: (p: number, n: number) => file(() => files.remove(path(p, n))),
      nw_fs_rename: (p: number, n: number, q: number, m: number) => file(() => files.rename(path(p, n), checkBoard(path(q, m), files.stat(path(p, n)).size))),
      nw_take: (p: number, n: number) => {
        if (n >>> 0 !== this.pending.length) throw new Error(`nw_take: room for ${n >>> 0} bytes, ${this.pending.length} are there`);
        this.view(p, n).set(this.pending);
        this.pending = new Uint8Array(0);
      },
      nw_env: (p: number, n: number) => {
        const value = env[said(p, n)];
        return value === undefined ? -ENOENT : give(utf8.encode(value));
      },
      nw_now_ms: () => this.now,
      nw_random: (p: number, n: number) => {
        const out = this.view(p, n);
        for (let i = 0; i < out.length; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536));
      },
      nw_fetched: (p: number, n: number) => {
        const url = said(p, n), got = Object.hasOwn(this.fetched, url) ? this.fetched[url]! : undefined;
        if (got === undefined) this.wanted.add(url);
        if (typeof got === "object") return give(got);
        return got !== undefined && got >= 100 ? -got : -ENOENT;
      },
      nw_reply: (status: number, h: number, hn: number, b: number, bn: number) => {
        this.reply = { status: status >>> 0, headers: JSON.parse(said(h, hn)), body: this.view(b, bn).slice() };
      },
      nw_log: (p: number, n: number) => log("napkin", { text: said(p, Math.min(n >>> 0, 500)) }),
      nw_warn: (p: number, n: number) => this.quiet || log("napkin", { warning: said(p, Math.min(n >>> 0, 500)) }),
      // Both of nw_render.
      nw_answer: (_width: number, _height: number, p: number, n: number, reach: number) => {
        this.reply = { status: 200, headers: { "content-type": "image/png" }, body: this.view(p, n).slice(), reach };
      },
      nw_refuse: (p: number, n: number) => {
        this.reply = { status: 400, headers: {}, body: this.view(p, n).slice() };
      },

      nk_shared: (slot: number, value: bigint) => (numbers[slot & 7] ||= value),
      nk_claim: (slot: number) => (taken[slot & 3]!++ ? 0 : 1),
      nk_count_on: () => (count = (count + 1) >>> 0 || 1),
      // Memory tuning for macOS and glibc: nothing to do here.
      nk_give_back() {}, nk_start_sparing() {}, nk_large_blocks_go_back() {}, nk_empty_words() {}, nk_empty_pages() {},
      // 128 MB in pages of 64 KB, one processor; -1 for what else is asked.
      sysconf: (name: number) => ({ 30: 65536n, 85: 2048n, 83: 1n, 84: 1n })[name] ?? -1n,
    };
  }
}
class NoRoom extends Error {}
class NoBox extends Error {}
type Four = [number, number, number, number];
type Six = [number, number, number, number, number, number];
type Eight = [...Six, number, number];

function statBytes(entry: Entry): Uint8Array {
  return new Uint8Array(new BigUint64Array([BigInt(entry.kind), BigInt(entry.size), BigInt(entry.changed) * 1_000_000n, BigInt(entry.id)]).buffer);
}

/** For each entry its kind (1 byte), the length of its name (4, little endian) and the name. */
function listBytes(entries: Entry[]): Uint8Array {
  const names = entries.map((e) => utf8.encode(nameOf(e.path)));
  const out = new Uint8Array(names.reduce((sum, name) => sum + 5 + name.length, 0)), view = new DataView(out.buffer);
  let at = 0;
  names.forEach((name, i) => {
    out[at] = entries[i]!.kind === DIR ? 1 : 0;
    view.setUint32(at + 1, name.length, true);
    out.set(name, at + 5);
    at += 5 + name.length;
  });
  return out;
}

/** One line of JSON in the Worker's log. Never a header, a body or a token. */
export function log(message: string, more: Record<string, unknown> = {}, level: "log" | "error" = "log") {
  console[level](JSON.stringify({ message, ...more }));
}
