/**
 * A board's disk: files in the object's SQLite, in parts of 1 MB. Everything answers at once.
 *
 * It opens no transactions: whoever writes wraps the whole operation in one. A `FileError` is always thrown before the
 * first change, so an operation may go on after one; any other error has to roll back.
 *
 * Each row that is written is paid for, a thousand times more than one that is read. So a file that is written again keeps its rows, and
 * Napkin's temporary files, which it renames at once, never get any: they wait in memory for `settle`, at the end of the operation.
 */

export const FILE = 0, DIR = 1;
export const MAX_FILE_BYTES = 20 * 1024 * 1024; // as Napkin's file.write
export const PART_BYTES = 1024 * 1024;
const MAX_NAME_BYTES = 255, MAX_PATH_BYTES = 4096;
/** Each folder on the way is a row of its own, so one long path could be thousands of writes. */
const MAX_DEPTH = 32;

/** Linux's numbers, which the wasm side turns into its own errors. */
export const ENOENT = 2, EBADF = 9, EEXIST = 17, ENOTDIR = 20, EISDIR = 21, EINVAL = 22, EFBIG = 27, EROFS = 30, ENAMETOOLONG = 36, ENOTEMPTY = 39;

export class FileError extends Error {
  constructor(readonly errno: number, what: string) {
    super(`${what} (error ${errno})`);
  }
}
const fail = (errno: number, what: string): never => {
  throw new FileError(errno, what);
};

/** `id` stays with a file when it is renamed, and is never used again: what an inode number is. */
export type Entry = { id: number; path: string; kind: number; size: number; changed: number };

const utf8 = new TextEncoder();
/** The host's own, beside the boards. */
const isOwn = (path: string) => path.startsWith("/kept/");
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
/** What Napkin writes first and then renames, `.NAME.blood-tmp-0-0`. The transaction does what that is for. */
const isTemporary = (path: string) => /\/\.[^/]+[.-]tmp[^/]*$/.test(path);
/** A project's cards. */
export const isCards = (path: string) => /^\/boards\/[^/]+\/\.canvas-data\/projects\/[^/]+\/board\.json$/.test(path);
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function createFileTables(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      parent TEXT NOT NULL,
      kind INTEGER NOT NULL,
      size INTEGER NOT NULL,
      changed INTEGER NOT NULL
    );
    CREATE INDEX files_by_parent ON files (parent, path);
    CREATE TABLE parts (file INTEGER NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file, part));
    INSERT INTO files (path, parent, kind, size, changed) VALUES ('/', '', ${DIR}, 0, 0);
  `);
}

export class Files {
  /** Every path that was looked for, there or not, since somebody emptied this. */
  readonly looked = new Set<string>();
  /** Files that were to be read and whose bytes are only in the bucket, by their id. They seem to be missing, and src/images.ts gets them. */
  readonly away = new Set<number>();
  /** How often a file was written, moved or removed, but for the host's own beside the boards. */
  changes = 0;
  /** The same without the cards of projects, which no page can show. */
  shownChanges = 0;
  /** Is told of each path before something is written there, moved or removed, but for the host's own. */
  onChange: (path: string) => void = () => {};
  /** Temporary files of this operation, by their path. */
  private readonly waiting = new Map<string, Entry>();
  private readonly waitingBytes = new WeakMap<Entry, Uint8Array>();
  private nextWaiting = 2 ** 42;
  /** What was found in the database during this operation; null outside of one, and forgotten with each change. */
  private found: Map<string, Entry | undefined> | null = null;
  /** The fonts every board has: not in the database, and nobody writes them. */
  private readonly builtIn = new Map<string, { entry: Entry; bytes: Uint8Array }>();

  constructor(private readonly sql: SqlStorage, fonts: readonly [string, ArrayBuffer][] = []) {
    const add = (path: string, kind: number, bytes: Uint8Array) =>
      this.builtIn.set(path, { entry: { id: 2 ** 40 + this.builtIn.size, path, kind, size: bytes.length, changed: 0 }, bytes });
    if (fonts.length) add("/fonts", DIR, new Uint8Array(0));
    for (const [name, bytes] of fonts) add(`/fonts/${name}`, FILE, new Uint8Array(bytes));
  }

  /** While `work` runs there is also a file at `path`, which is nowhere written and in no list, nor in `looked` afterwards. */
  with<T>(path: string, bytes: Uint8Array, work: () => T): T {
    this.builtIn.set(path, { entry: { id: 2 ** 41, path, kind: FILE, size: bytes.length, changed: 0 }, bytes });
    try {
      return work();
    } finally {
      this.builtIn.delete(path);
      this.looked.delete(path);
    }
  }

  /** One operation of Napkin begins, in a transaction. It ends with `settle`, or with `forget` when it is rolled back. */
  begin() {
    this.looked.clear();
    this.away.clear();
    this.found = new Map();
  }
  /** Temporary files that nobody renamed are files like any other. */
  settle() {
    this.found = null;
    const left = [...this.waiting.values()];
    this.waiting.clear();
    for (const entry of left) this.put(entry.path, undefined, this.waitingBytes.get(entry)!, entry.changed);
  }
  forget() {
    this.found = null;
    this.waiting.clear();
  }

  /** What is at a settled path, if anything. */
  entry(path: string): Entry | undefined {
    this.looked.add(path);
    const inMemory = this.builtIn.get(path)?.entry ?? this.waiting.get(path);
    if (inMemory) return inMemory;
    if (this.found?.has(path)) return this.found.get(path);
    const entry = this.sql.exec<Entry>("SELECT id, path, kind, size, changed FROM files WHERE path = ?", path).toArray()[0];
    this.found?.set(path, entry);
    return entry;
  }

  byId(id: number): Entry | undefined {
    return this.sql.exec<Entry>("SELECT id, path, kind, size, changed FROM files WHERE id = ?", id).toArray()[0];
  }

  /** `name` from the root without `.` and `..`, and what is there. What is missing at its end stays, as `realpath -m` has it. */
  find(name: string): { path: string; entry: Entry | undefined } {
    if (name === "") fail(ENOENT, "an empty path");
    if (name.includes("\0")) fail(EINVAL, "a path with a zero byte");
    if (utf8.encode(name).length > MAX_PATH_BYTES) fail(ENAMETOOLONG, "a path that is too long");
    // Only settled paths are stored, so what is found as it was said needs no walk.
    let entry = this.entry(name);
    if (entry) return { path: name, entry };
    let path = "/", deep = 0;
    entry = this.entry(path);
    for (const part of name.split("/")) {
      if (part === "" || part === ".") continue;
      if (++deep > MAX_DEPTH) fail(ENAMETOOLONG, "a path with too many folders");
      if (entry?.kind === FILE) fail(ENOTDIR, path);
      if (part === "..") {
        if (!entry) fail(ENOENT, path);
        path = parentOf(path);
        entry = this.entry(path);
        continue;
      }
      if (utf8.encode(part).length > MAX_NAME_BYTES) fail(ENAMETOOLONG, "a name that is too long");
      path = path === "/" ? `/${part}` : `${path}/${part}`;
      entry = entry && this.entry(path);
    }
    if (name.endsWith("/") && entry?.kind === FILE) fail(ENOTDIR, path);
    return { path, entry };
  }

  stat(name: string): Entry {
    const { path, entry } = this.find(name);
    return entry ?? fail(ENOENT, path);
  }

  /** What is in a folder, in the order of the names' bytes. */
  list(name: string): Entry[] {
    const dir = this.stat(name);
    if (dir.kind !== DIR) fail(ENOTDIR, dir.path);
    const own = this.sql.exec<Entry>("SELECT id, path, kind, size, changed FROM files WHERE parent = ? ORDER BY path", dir.path).toArray();
    const more = [...[...this.builtIn.values()].map((f) => f.entry), ...this.waiting.values()].filter((e) => parentOf(e.path) === dir.path);
    if (more.length === 0) return own;
    return [...own, ...more].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** How large all files with this name are together. */
  bytesNamed(name: string): number {
    return this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE path LIKE ?", `%/${name}`).one().n;
  }

  /** The file to read, for `read`. */
  file(name: string): Entry {
    const entry = this.stat(name);
    return entry.kind === FILE ? entry : fail(EISDIR, entry.path);
  }

  /** Up to `length` bytes of a file from `at` on; fewer at its end. */
  read(file: Entry, at = 0, length = file.size): Uint8Array {
    const from = Math.min(at, file.size), to = Math.min(from + length, file.size);
    const whole = this.waitingBytes.get(file) ?? this.builtIn.get(file.path)?.bytes;
    if (whole) return whole.subarray(from, to);
    const out = new Uint8Array(to - from);
    if (out.length === 0) return out;
    const first = Math.floor(from / PART_BYTES), last = Math.floor((to - 1) / PART_BYTES);
    let next = first;
    for (const row of this.sql.exec<{ part: number; data: ArrayBuffer }>("SELECT part, data FROM parts WHERE file = ? AND part BETWEEN ? AND ? ORDER BY part", file.id, first, last)) {
      if (row.part !== next++) break;
      const start = row.part * PART_BYTES, skip = Math.max(0, from - start);
      out.set(new Uint8Array(row.data, skip, Math.min(row.data.byteLength, to - start) - skip), start + skip - from);
    }
    if (next !== last + 1 && this.sql.exec("SELECT 1 FROM objects WHERE file = ?", file.id).toArray().length > 0) {
      this.away.add(file.id);
      fail(ENOENT, `${file.path} is only in the bucket`);
    }
    if (next !== last + 1) throw new Error(`${file.path} is damaged: part ${next} is missing`);
    return out;
  }

  /** Writes a whole file into a folder that is there. */
  write(name: string, bytes: Uint8Array, now: number) {
    const { path, entry } = this.find(name);
    this.checkPlace(path);
    if (entry?.kind === DIR || name.endsWith("/")) fail(EISDIR, path);
    if (bytes.length > MAX_FILE_BYTES) fail(EFBIG, path);
    if (isTemporary(path) && (!entry || this.waiting.has(path))) {
      const waits = { id: this.nextWaiting++, path, kind: FILE, size: bytes.length, changed: now };
      this.waiting.set(path, waits);
      this.waitingBytes.set(waits, bytes.slice());
    } else this.put(path, entry, bytes, now);
  }

  /** Into the database: two rows for a file of up to 1 MB that is there, and one for a file of the host's own that keeps its size. */
  private put(path: string, entry: Entry | undefined, bytes: Uint8Array, now: number) {
    let id: number;
    if (entry) {
      id = entry.id;
      this.noteChange(path);
      // Napkin tells two versions of a file apart by size and time.
      if (!isOwn(path) || entry.size !== bytes.length) this.sql.exec("UPDATE files SET size = ?, changed = ? WHERE id = ?", bytes.length, Math.max(now, entry.changed + 1), id);
      if (entry.size > bytes.length) this.sql.exec("DELETE FROM parts WHERE file = ? AND part >= ?", id, Math.ceil(bytes.length / PART_BYTES));
    } else {
      id = this.insert(path, FILE, bytes.length, now);
    }
    for (let part = 0; part * PART_BYTES < bytes.length; part++) {
      this.sql.exec("INSERT INTO parts (file, part, data) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data", id, part, bytes.slice(part * PART_BYTES, (part + 1) * PART_BYTES));
    }
  }

  /** Makes a folder and those above it; one that is there is fine. */
  makeDir(name: string, now: number) {
    const { path, entry } = this.find(name);
    if (entry) return entry.kind === DIR ? undefined : fail(EEXIST, path);
    this.checkBuiltIn(path);
    const missing: string[] = [];
    for (let at = path; !this.entry(at); at = parentOf(at)) missing.unshift(at);
    for (const at of missing) this.insert(at, DIR, 0, now);
  }

  /** Removes a file or an empty folder. */
  remove(name: string) {
    const entry = this.stat(name);
    this.checkBuiltIn(entry.path);
    if (entry.path === "/") fail(EINVAL, "/");
    if (entry.kind === DIR && this.list(entry.path).length > 0) fail(ENOTEMPTY, entry.path);
    if (!this.waiting.delete(entry.path)) this.drop(entry);
  }

  /** Moves a file or a folder, in place of a file or an empty folder that is there. */
  rename(from: string, to: string) {
    const source = this.stat(from), { path, entry: target } = this.find(to);
    if (path === source.path) return;
    this.checkBuiltIn(source.path);
    this.checkPlace(path);
    if (source.path === "/" || path.startsWith(`${source.path}/`)) fail(EINVAL, path);
    if (target) {
      if (target.kind !== source.kind) fail(target.kind === DIR ? EISDIR : ENOTDIR, path);
      if (target.kind === DIR && this.list(path).length > 0) fail(ENOTEMPTY, path);
    }
    // The file that is there gets the bytes, and keeps its rows.
    if (this.waiting.delete(source.path)) return this.write(path, this.waitingBytes.get(source)!, source.changed);
    if (target && !this.waiting.delete(path)) this.drop(target);
    if (source.kind === DIR) {
      for (const entry of [...this.waiting.values()].filter((e) => e.path.startsWith(`${source.path}/`))) {
        this.waiting.delete(entry.path);
        this.put(entry.path, undefined, this.waitingBytes.get(entry)!, entry.changed);
      }
      for (const { path: below } of this.sql.exec<{ path: string }>("SELECT path FROM files WHERE path > ? AND path < ?", `${source.path}/`, `${source.path}0`).toArray()) {
        this.noteChange(below);
        this.noteChange(path + below.slice(source.path.length));
      }
    }
    this.noteChange(source.path);
    this.noteChange(path);
    this.sql.exec("UPDATE files SET path = ?, parent = ? WHERE id = ?", path, parentOf(path), source.id);
    if (source.kind === DIR) {
      // Everything below: from "source/" up to "source0", as "0" comes right after "/".
      const cut = [...source.path].length + 1; // SQLite counts characters, from 1
      this.sql.exec(
        "UPDATE files SET path = ? || substr(path, ?), parent = ? || substr(parent, ?) WHERE path > ? AND path < ?",
        path, cut, path, cut, `${source.path}/`, `${source.path}0`,
      );
    }
  }

  /** Before each change in the database. */
  private noteChange(path: string) {
    this.found?.clear();
    if (isOwn(path)) return;
    this.changes++;
    if (!isCards(path)) this.shownChanges++;
    this.onChange(path);
  }
  private insert(path: string, kind: number, size: number, now: number): number {
    this.noteChange(path);
    return this.sql.exec<{ id: number }>("INSERT INTO files (path, parent, kind, size, changed) VALUES (?, ?, ?, ?, ?) RETURNING id", path, parentOf(path), kind, size, now).one().id;
  }
  private drop(entry: Entry) {
    this.noteChange(entry.path);
    this.sql.exec("DELETE FROM parts WHERE file = ?", entry.id);
    this.sql.exec("DELETE FROM files WHERE id = ?", entry.id);
  }
  /** Whether something can be put at `path`: its folder has to be there. */
  private checkPlace(path: string) {
    if (path === "/") fail(EISDIR, path);
    this.checkBuiltIn(path);
    const folder = this.entry(parentOf(path)) ?? fail(ENOENT, parentOf(path));
    if (folder.kind !== DIR) fail(ENOTDIR, folder.path);
  }
  private checkBuiltIn(path: string) {
    if (this.builtIn.size > 0 && (path === "/fonts" || path.startsWith("/fonts/"))) fail(EROFS, path);
  }
}
