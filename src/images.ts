/**
 * Uploaded images in the bucket IMAGES. Each write of a file lands in the board's SQLite, as it always did; `copy` then puts an image
 * into the bucket, reads it back, and only when the bytes are the same makes a row in `objects`. From then on its bytes in SQLite are a
 * copy, which `trim` may drop when the switch IMAGES_LEAVE_SQLITE allows it. SVG and fonts stay in SQLite alone.
 *
 * The rule: a row is there only while the object has the bytes of the file. Triggers on `files` remove it when the file is written or
 * goes, so that no code can forget it, not even an older version of this Worker, and note in `uncopied` what is to be copied. A file that
 * is renamed keeps its object, unless its new name is that of no image: then SQLite alone has it, as soon as it has all of its bytes. Where the bytes are is said by the table `parts` alone, so that a file is never half there: what comes from
 * the bucket waits under the negative id of its file until all of it is right.
 *
 * Nothing can be waited for while Napkin runs. So a file whose bytes are only in the bucket is missing for it (`Files.away`), the
 * operation is rolled back, `load` gets all that was missed, and the board does the operation again.
 *
 * An object that no row has is in `unwanted_files`, as src/unwanted.ts says: for 30 days, as long as a board's SQLite can be set back.
 */
import { createHash } from "node:crypto";
import { within } from "./again";
import { log } from "./engine";
import { FILE, nameOf, PART_BYTES, type Entry, type Files } from "./files";
import { createUnwantedTable, Unwanted } from "./unwanted";

const DAY_MS = 24 * 60 * 60 * 1000;
const LEFT_SECONDS = 30 * 24 * 60 * 60;
/** Copies that fail one after the other before the rest waits too. */
const MOST_FAILED = 3;
/** After a copy that failed. The image waits in SQLite. */
const COPY_AGAIN_MS = 10 * 60 * 1000;
/** An alarm for what should be copied by then, in case the object stops before. */
const COPIED_MS = 60_000;
/** After the bucket failed, whoever needs it is told so at once: or many viewers would wait for each other. */
const NO_LOADS_MS = 5000;
/** What may be on its way from the bucket at once. */
const MAX_LOADING_BYTES = 16 * 1024 * 1024;
/** How exactly it is known when a copy was last used. */
const USED_MS = 60 * 60 * 1000;
/** For one step of the owner's commands. */
const STEP_MS = 5000;

export const isImage = (path: string) => /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(path);
/** How many bytes from the start of a photo `pixelsOf` needs: a camera puts a small picture and more before the size. */
export const HEAD_BYTES = 256 * 1024;
/** Width and height of a PNG or JPEG by its first bytes; null for another kind, or when they do not say it. */
export function pixelsOf(bytes: Uint8Array): [number, number] | null {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47) return [head.readUInt32BE(16), head.readUInt32BE(20)];
  if (head.length < 2 || head.readUInt16BE(0) !== 0xffd8) return null;
  // Parts of a marker and a length each. The size is in the one from C0 to CF that is no table (C4, C8 and CC are).
  for (let at = 2; at + 9 <= head.length && head[at] === 0xff; at += 2 + head.readUInt16BE(at + 2)) {
    const kind = head[at + 1]!;
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return [head.readUInt16BE(at + 7), head.readUInt16BE(at + 5)];
  }
  return null;
}
/** The same for `file`, a row of `files`. */
const IS_IMAGE = (file: string) => `(${file}.kind = ${FILE} AND ${file}.size > 0 AND ${file}.path NOT GLOB '/kept/*' AND (${["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp"].map((end) => `lower(${file}.path) GLOB '*.${end}'`).join(" OR ")}))`;

export function createImageTables(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE objects (
      file INTEGER PRIMARY KEY,           -- its id in \`files\`
      object TEXT NOT NULL,               -- its key in the bucket
      sha256 TEXT NOT NULL,
      used INTEGER NOT NULL               -- when its bytes in SQLite were needed, about
    );
    CREATE TABLE uncopied (turn INTEGER PRIMARY KEY AUTOINCREMENT, file INTEGER NOT NULL UNIQUE);  -- a file that is written again gets a new turn
    ${createUnwantedTable("unwanted_files")}
    CREATE TRIGGER object_gone AFTER DELETE ON objects BEGIN
      INSERT INTO unwanted_files VALUES (OLD.object, unixepoch());
    END;
    CREATE TRIGGER image_new AFTER INSERT ON files WHEN ${IS_IMAGE("NEW")} BEGIN
      INSERT INTO uncopied (file) VALUES (NEW.id);
    END;
    CREATE TRIGGER image_written AFTER UPDATE OF size, changed ON files BEGIN
      DELETE FROM objects WHERE file = NEW.id;
      DELETE FROM uncopied WHERE file = NEW.id;
      INSERT INTO uncopied (file) SELECT NEW.id WHERE ${IS_IMAGE("NEW")};
    END;
    CREATE TRIGGER image_gone AFTER DELETE ON files BEGIN
      DELETE FROM objects WHERE file = OLD.id;
      DELETE FROM uncopied WHERE file = OLD.id;
    END;
    INSERT INTO uncopied (file) SELECT id FROM files WHERE ${IS_IMAGE("files")} ORDER BY id;
  `);
}

/** What has a name of no image now stays in SQLite alone. Only when its bytes are not there it keeps its object, which is all there is of it, until `fetch` has them. */
const NO_IMAGES = (file: string) => `
  DELETE FROM uncopied WHERE file IN (SELECT id FROM ${file} WHERE NOT ${IS_IMAGE("f")});
  DELETE FROM objects WHERE file IN (SELECT id FROM ${file} WHERE NOT ${IS_IMAGE("f")} AND (SELECT COUNT(*) FROM parts WHERE file = f.id) = (f.size + ${PART_BYTES - 1}) / ${PART_BYTES});`;

/** The same for boards from before, where a file that was renamed to no image was still copied. */
export function createRenameTrigger(sql: SqlStorage) {
  sql.exec(`
    DROP TRIGGER IF EXISTS image_named;
    CREATE TRIGGER image_named AFTER UPDATE OF path ON files WHEN ${IS_IMAGE("OLD")} OR ${IS_IMAGE("NEW")} BEGIN
      INSERT INTO uncopied (file) SELECT NEW.id WHERE ${IS_IMAGE("NEW")} AND NOT EXISTS (SELECT 1 FROM objects WHERE file = NEW.id) ON CONFLICT DO NOTHING;${NO_IMAGES("(SELECT * FROM files WHERE id = NEW.id) f")}
    END;${NO_IMAGES("files f")}
  `);
}

/** Whether verified copies may leave SQLite: "yes", "no", or for a trial the ids of some boards with commas between them. */
export const mayLeave = (said: string | undefined, board: string) => said === "yes" || (said ?? "").split(",").some((id) => id.trim() === board);

/** Thrown out of an operation that needs files whose bytes are only in the bucket. */
export class Away extends Error {
  constructor(readonly files: number[]) {
    super(`${files.length} images are only in the bucket`);
  }
}
/** An image did not come. The message is for the caller; `lost` when trying again is of no use. */
export class NoImage extends Error {
  constructor(readonly image: string, readonly lost: boolean, cause: unknown) {
    super(lost ? `The image ${image} is gone or damaged in the storage for images (R2). Upload it again.` : `The image ${image} could not be loaded, as the storage for images (R2) failed. Nothing was changed. Try again in a few seconds.`, { cause });
  }
}
class Damaged extends Error {}

type Uncopied = { turn: number; file: number };
type Row = { object: string; sha256: string };
/** What a step of the owner's commands did; `after` is where the next one goes on, null at the end. */
export type Walked = {
  /** Images that were looked at, and those that are in SQLite too, or only in the bucket, after it. */
  images: number; bytes: number; inBoth: number; onlyInBucket: number;
  /** Images that were copied to the bucket, or back into SQLite. */
  moved: number; movedBytes: number;
  mismatches: { path: string; why: string }[];
  /** Objects that the board did not know, as after its SQLite was set back. They go in 30 days. */
  strays: number;
  after: number | null;
};

export class Images {
  /** For one object there or back. */
  static limitMs = 10_000;
  /** Of the images of a board that are in the bucket, so much is in SQLite too, for a day after it was used. */
  static mostBytes = 64 * 1024 * 1024;
  private copying: Promise<void> | null = null;
  private readonly onTheWay = new Set<Promise<void>>();
  private copyAfter = 0;
  private readonly loading = new Map<number, Promise<void>>();
  private loadAfter = 0;
  private room = MAX_LOADING_BYTES;
  private readonly waiting: (() => void)[] = [];
  /** How many operations need a file to stay in SQLite. */
  private readonly held = new Map<number, number>();
  /** When `trim` has something to do, 0 for never. Not known at the start. */
  private trimAt: number;
  private closed = false;
  private readonly storage: DurableObjectStorage;
  private readonly unwanted: Unwanted;

  constructor(private readonly ctx: DurableObjectState, private readonly bucket: R2Bucket | undefined, private readonly files: Files, readonly leave: boolean) {
    this.storage = ctx.storage;
    this.trimAt = leave ? 1 : 0;
    this.unwanted = new Unwanted(ctx.storage.sql, () => this.there(), "unwanted_files", LEFT_SECONDS, () => Images.limitMs);
  }

  /** The bucket, or in clear words that there is none. */
  private there(): R2Bucket {
    if (!this.bucket) throw new Error("the bucket tissue-images is not bound as IMAGES: see docs/DEPLOY.md");
    return this.bucket;
  }
  private row(file: number): Row | undefined {
    return this.storage.sql.exec<Row>("SELECT object, sha256 FROM objects WHERE file = ?", file).toArray()[0];
  }
  /** Whether all parts of it are in SQLite. */
  private isHere({ id, size }: Entry): boolean {
    return this.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM parts WHERE file = ?", id).one().n === Math.ceil(size / PART_BYTES);
  }

  // ----- into the bucket --------------------------------------------------------------------

  private get next(): Uncopied | undefined {
    return this.storage.sql.exec<Uncopied>("SELECT turn, file FROM uncopied ORDER BY turn LIMIT 1").toArray()[0];
  }

  /** After each operation: copies what is not copied, one after the other. Nobody waits for it, and what fails is tried again by the alarm. */
  start() {
    if (this.copying || this.closed || Date.now() < this.copyAfter || !this.next) return;
    this.copying = this.copyAll().finally(() => {
      this.copying = null;
      this.start(); // what came at the very end
    });
    this.ctx.waitUntil(this.copying);
  }

  private async copyAll() {
    const failed = new Set<number>();
    let inARow = 0;
    for (let next: Uncopied | undefined; !this.closed && inARow < MOST_FAILED && (next = this.next) && !failed.has(next.file); ) {
      try {
        await this.copy(next);
        inARow = 0;
      } catch (e) {
        if (this.closed) return;
        // To the end of the row: it may be the only one that the bucket does not take. After a few in a row it is the bucket.
        this.storage.sql.exec("REPLACE INTO uncopied (file) SELECT file FROM uncopied WHERE turn = ?", next.turn);
        failed.add(next.file);
        inARow++;
        log("an image could not be copied to the bucket, and stays in SQLite", { board: this.ctx.id.name, file: next.file, error: String(e) }, "error");
      }
    }
    if (failed.size > 0) this.copyAfter = Date.now() + COPY_AGAIN_MS;
    this.trim();
  }

  /** Also for the owner's command: whatever is on its way is known to `clear`. */
  private copy(one: Uncopied): Promise<void> {
    return this.known(this.copyOne(one));
  }
  private known<T>(work: Promise<T>): Promise<T> {
    const one = work.then(() => {}, () => {}).finally(() => this.onTheWay.delete(one));
    this.onTheWay.add(one);
    return work;
  }

  /** The object first, then the row, if the file is still the same. Throws when the bucket fails. */
  private async copyOne({ turn, file }: Uncopied) {
    const { sql } = this.storage, entry = this.files.byId(file), bucket = this.there();
    const same = () => !this.closed && sql.exec("SELECT 1 FROM uncopied WHERE turn = ?", turn).toArray().length > 0;
    let sha256: string;
    try {
      sha256 = this.hashHere(entry!);
    } catch (e) {
      // It cannot get better, and must not keep the others waiting.
      sql.exec("DELETE FROM uncopied WHERE turn = ?", turn);
      return log("an image cannot be read, so it is not copied", { board: this.ctx.id.name, file, error: String(e) }, "error");
    }
    const object = `${this.ctx.id}/${crypto.randomUUID()}`;
    this.unwanted.note(object);
    // Piece by piece, as the engine leaves little memory.
    const { readable, writable } = new FixedLengthStream(entry!.size), writer = writable.getWriter();
    const send = async () => {
      for (let at = 0; at < entry!.size; at += PART_BYTES) {
        if (!same()) throw new Error("the file changed while it was copied");
        await writer.write(this.files.read(entry!, at, PART_BYTES));
      }
      await writer.close();
    };
    const put = bucket.put(object, readable);
    try {
      await within(Images.limitMs, Promise.all([put, send()]));
      if ((await within(Images.limitMs, hashOf(bucket, object))) !== sha256) throw new Error("the bucket has other bytes than it was sent");
      const kept = this.storage.transactionSync(() => {
        if (!same()) return false;
        sql.exec("INSERT INTO objects VALUES (?, ?, ?, ?)", file, object, sha256, Date.now());
        sql.exec("DELETE FROM uncopied WHERE turn = ?", turn);
        this.unwanted.forget(object);
        return true;
      });
      if (!kept) throw new Error("the file changed while it was copied");
    } catch (e) {
      writer.abort(e).catch(() => {});
      // Nobody ever had it. One that is only late would stay for ever when the board, and with it `unwanted_files`, is gone by then.
      void this.known(put.then(() => bucket.delete(object)).then(() => { if (!this.closed) this.unwanted.forget(object); }).catch(() => {}));
      if (same()) throw e;
    }
  }

  private hashHere(entry: Entry): string {
    const hash = createHash("sha256");
    for (let at = 0; at < entry.size; at += PART_BYTES) hash.update(this.files.read(entry, at, PART_BYTES));
    return hash.digest("hex");
  }

  // ----- out of the bucket ------------------------------------------------------------------

  /** Until `release`, these stay in SQLite once they are there. */
  hold(files: number[]) {
    for (const file of files) this.held.set(file, (this.held.get(file) ?? 0) + 1);
  }
  release(files: number[]) {
    for (const file of files) {
      const n = this.held.get(file)! - 1;
      if (n > 0) this.held.set(file, n);
      else this.held.delete(file);
    }
    this.trim();
  }

  /** Brings the bytes of these files into SQLite. Throws `NoImage` when one does not come. */
  async load(files: number[]) {
    await Promise.all(files.map((file) => {
      let load = this.loading.get(file);
      if (!load) {
        load = this.loadOne(file).finally(() => this.loading.delete(file));
        this.loading.set(file, load);
      }
      return load;
    }));
  }

  private async loadOne(file: number) {
    const entry = this.files.byId(file), row = this.row(file);
    if (!entry || !row || this.isHere(entry)) return; // written again, or gone
    const bytes = Math.min(entry.size, MAX_LOADING_BYTES), late = new AbortController();
    while (this.room < bytes) await new Promise<void>((go) => this.waiting.push(go));
    this.room -= bytes;
    try {
      if (Date.now() < this.loadAfter) throw new Error("the bucket failed a moment ago");
      await within(Images.limitMs, this.fetch(entry, row, late.signal));
    } catch (e) {
      const lost = e instanceof Damaged;
      if (!lost && Date.now() >= this.loadAfter) this.loadAfter = Date.now() + NO_LOADS_MS;
      log("an image could not be loaded from the bucket", { board: this.ctx.id.name, object: row.object, error: String(e) }, "error");
      throw new NoImage(nameOf(entry.path), lost, e);
    } finally {
      late.abort();
      if (!this.closed) this.storage.sql.exec("DELETE FROM parts WHERE file = ?", -file);
      this.room += bytes;
      for (const go of this.waiting.splice(0)) go();
    }
  }

  /** After `late` it writes nothing any more. */
  private async fetch({ id, size }: Entry, { object, sha256 }: Row, late: AbortSignal) {
    const { sql } = this.storage, got = await this.there().get(object);
    if (!got) throw new Damaged("the bucket does not have it");
    const hash = createHash("sha256"), part = new Uint8Array(Math.min(size, PART_BYTES));
    let parts = 0, filled = 0, all = 0;
    const keep = () => {
      if (filled > 0) sql.exec("INSERT INTO parts (file, part, data) VALUES (?, ?, ?)", -id, parts++, part.slice(0, filled));
      filled = 0;
    };
    for await (const chunk of got.body as ReadableStream<Uint8Array>) {
      if (late.aborted) return; // which cancels the rest
      hash.update(chunk);
      if ((all += chunk.length) > size) break;
      for (let at = 0; at < chunk.length; ) {
        const piece = chunk.subarray(at, at + part.length - filled);
        part.set(piece, filled);
        at += piece.length;
        if ((filled += piece.length) === part.length) keep();
      }
    }
    if (late.aborted) return;
    keep();
    if (all !== size || hash.digest("hex") !== sha256) throw new Damaged("the bucket has other bytes than were uploaded");
    this.storage.transactionSync(() => {
      if (this.row(id)?.object !== object) return; // written again meanwhile: the new bytes are there
      sql.exec("DELETE FROM parts WHERE file = ?", id); // none, or what is left of a damaged one
      sql.exec("UPDATE parts SET file = ? WHERE file = ?", id, -id);
      sql.exec("UPDATE objects SET used = ? WHERE file = ?", Date.now(), id);
      // It was renamed to no image while its bytes were only in the bucket.
      sql.exec(`DELETE FROM objects WHERE file = ? AND NOT EXISTS (SELECT 1 FROM files WHERE id = ? AND ${IS_IMAGE("files")})`, id, id);
    });
  }

  // ----- the copies in SQLite ---------------------------------------------------------------

  /** After an operation, in its transaction: the images that it looked for are in use. */
  touch(looked: ReadonlySet<string>) {
    const images = this.leave ? [...looked].filter(isImage) : [];
    if (images.length > 0) this.storage.sql.exec("UPDATE objects SET used = ?1 WHERE used < ?1 - ?2 AND file IN (SELECT id FROM files WHERE path IN (SELECT value FROM json_each(?3)))", Date.now(), USED_MS, JSON.stringify(images));
  }

  /** Drops the bytes that are in the bucket too, but for those last used, up to `mostBytes` and for a day. */
  private trim() {
    if (!this.leave || this.closed) return;
    const { sql } = this.storage, now = Date.now();
    const copies = sql.exec<{ file: number; size: number; used: number }>("SELECT o.file, f.size, o.used FROM objects o JOIN files f ON f.id = o.file WHERE EXISTS (SELECT 1 FROM parts WHERE file = o.file AND part = 0) ORDER BY o.used DESC, o.file DESC").toArray();
    let bytes = copies.reduce((n, { file, size }) => n + (this.held.has(file) ? size : 0), 0);
    this.trimAt = 0;
    for (const { file, size, used } of copies) {
      if (!this.held.has(file)) {
        if (used <= now - DAY_MS || bytes + size > Images.mostBytes) {
          sql.exec("DELETE FROM parts WHERE file = ?", file);
          continue;
        }
        bytes += size;
      }
      this.trimAt = used + DAY_MS; // the last one is the oldest
    }
  }

  // ----- when, and the end ------------------------------------------------------------------

  /** When `work` has something to do, 0 for never. */
  workAt(): number {
    // A board without images in the bucket has nothing to let go of: an alarm would only open the engine for nothing.
    if (this.trimAt === 1 && this.storage.sql.exec("SELECT 1 FROM objects LIMIT 1").toArray().length === 0) this.trimAt = 0;
    const all = [this.trimAt, this.unwanted.sweepAt(), this.next ? Math.max(this.copyAfter, Date.now() + COPIED_MS) : 0].filter((at) => at > 0);
    return all.length ? Math.min(...all) : 0;
  }

  /** For the alarm. */
  async work() {
    await this.unwanted.sweep().catch((e: unknown) => log("images could not be deleted from the bucket yet", { board: this.ctx.id.name, error: String(e) }, "error"));
    if (this.closed) return;
    this.start();
    await this.copying;
    this.trim();
  }

  /** Before the board's storage is deleted, which is all that knows the objects. Throws when the bucket does not answer: then it is to be done again. */
  async clear() {
    this.closed = true;
    if (this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'unwanted_files'").toArray().length === 0) return;
    await Promise.allSettled([this.copying, ...this.loading.values()]);
    // A copy that ends now may still have to delete its object, so once more; one that hangs is not waited for longer than a request may take.
    for (let n = 0; n < 2 && this.onTheWay.size > 0; n++) await within(Images.limitMs, Promise.all(this.onTheWay)).catch(() => {});
    this.storage.sql.exec("DELETE FROM objects");
    await this.unwanted.sweep(true);
  }

  // ----- the owner's commands ---------------------------------------------------------------

  /**
   * One step through all images from the id `after` on. "copy" copies what is missing in the bucket, and compares all bytes of what is
   * there; "back" brings what is only in the bucket into SQLite, and throws when the bucket fails.
   */
  async walk(what: "copy" | "back", after: number): Promise<Walked> {
    const { sql } = this.storage;
    const out: Walked = { images: 0, bytes: 0, inBoth: 0, onlyInBucket: 0, moved: 0, movedBytes: 0, mismatches: [], strays: 0, after };
    if (what === "copy" && after === 0) out.strays = await this.noteStrays();
    const end = Date.now() + STEP_MS; // after the listing: a slow one must leave time for an image, or the owner's command repeats this step for ever
    while (Date.now() < end && !this.closed) {
      const entry = sql.exec<Entry>(`SELECT id, path, kind, size, changed FROM files WHERE id > ? AND (${IS_IMAGE("files")} OR id IN (SELECT file FROM objects)) ORDER BY id LIMIT 1`, out.after).toArray()[0];
      if (!entry) return { ...out, after: null };
      const { id, path, size } = entry, had = this.row(id), was = this.isHere(entry);
      let why: string | null;
      try {
        why = what === "copy" ? await this.compare(entry) : (await this.load([id]), null);
      } catch (e) {
        const lost = e instanceof NoImage && e.lost;
        if (what === "back" && !lost) throw e;
        why = lost ? e.message : `it could not be copied or compared, as the storage for images (R2) failed: ${e}`;
      }
      if (this.closed) break;
      out.after = id;
      const now = this.files.byId(id), row = this.row(id);
      if (!now) continue; // gone meanwhile
      const here = this.isHere(now);
      if (!row && !here) why ??= "it is damaged in SQLite, and the bucket does not have it";
      else if (!row && what === "copy") why ??= "it is not in the bucket yet: repeat this";
      out.images++;
      out.bytes += size;
      if (row) out[here ? "inBoth" : "onlyInBucket"]++;
      if (what === "copy" ? row && row.object !== had?.object : here && !was) {
        out.moved++;
        out.movedBytes += size;
      }
      if (why) out.mismatches.push({ path, why });
    }
    return out;
  }

  /** Copies an image that is not in the bucket, and compares one that is. What is wrong, or null. */
  private async compare(entry: Entry): Promise<string | null> {
    const { sql } = this.storage, { id } = entry, row = this.row(id);
    const copied = async () => {
      sql.exec("INSERT INTO uncopied (file) VALUES (?) ON CONFLICT DO NOTHING", id);
      await this.copy(sql.exec<Uncopied>("SELECT turn, file FROM uncopied WHERE file = ?", id).one());
      return this.row(id) !== undefined;
    };
    if (!row) return (await copied()) || sql.exec("SELECT 1 FROM uncopied WHERE file = ?", id).toArray().length > 0 ? null : "it cannot be read in SQLite, so it was not copied";
    const there = await within(Images.limitMs, hashOf(this.there(), row.object));
    if (this.closed || this.row(id)?.object !== row.object) return null; // written again meanwhile
    const here = this.isHere(entry) ? this.hashHere(entry) : null;
    if (there === row.sha256) return here === null || here === there ? null : "SQLite has other bytes than the bucket";
    if (here !== row.sha256) return "it is gone or damaged in the bucket, and SQLite does not have it";
    sql.exec("DELETE FROM objects WHERE file = ?", id);
    return `it was gone or damaged in the bucket, and was${(await copied()) ? "" : " not"} copied again`;
  }

  /** Objects under this board's name that it does not know: `unwanted_files` gets them. */
  private async noteStrays(): Promise<number> {
    const { sql } = this.storage;
    let strays = 0;
    for (let cursor: string | undefined; ; ) {
      const page = await within(Images.limitMs, this.there().list({ prefix: `${this.ctx.id}/`, cursor }));
      if (this.closed) return strays;
      for (const { key } of page.objects) {
        if (sql.exec("SELECT 1 FROM objects WHERE object = ?1 UNION ALL SELECT 1 FROM unwanted_files WHERE object = ?1", key).toArray().length > 0) continue;
        this.unwanted.note(key);
        strays++;
      }
      if (!page.truncated) return strays;
      cursor = page.cursor;
    }
  }
}

/** Of an object's bytes; "" when there is none. */
async function hashOf(bucket: R2Bucket, object: string): Promise<string> {
  const got = await bucket.get(object), hash = createHash("sha256");
  if (!got) return "";
  for await (const chunk of got.body as ReadableStream<Uint8Array>) hash.update(chunk);
  return hash.digest("hex");
}
