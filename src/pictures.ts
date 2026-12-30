/**
 * The pictures of pages, as drawn, and those of image cards, which are their files: for every viewer until something they show changes. The board's SQLite has a row for each, and the
 * bytes are in the bucket PICTURES, from where the Worker gets them (`src/stored.ts`) after the board has said which object it is.
 *
 * The rule: a row is found only while its picture is right. Whatever may change it makes the row outdated in the same transaction:
 *   - a file or folder that was looked up for the picture, there or not, is written, moved or removed (`outdate`);
 *   - a board.json is written, and the card is gone or has another page, image or, for a page, size (`settle`): its place and texts are not in the picture.
 * What was looked up is known, although the engine keeps pages in memory: see `Seen`.
 *
 * An outdated row stays for the next picture of that card and scale, which costs two rows for an edit where a row that goes and comes
 * back costs six. It has an empty `build`, `shows` and `reads`. Triggers on `files` remove every row that is still found when its file
 * changes, so that no code can forget it, not even an older version of this Worker, for which an outdated row is one of another build.
 *
 * Each write to the bucket has a key of its own, whose bytes never change. The row has the key before the object is there: when the write
 * fails or never comes, the bucket says so to the first who asks, and the picture is drawn again (`lost`). The keys that a row had before
 * are in its `old`, and those of rows that are gone in the table `unwanted`, as src/unwanted.ts says. `sweep` deletes them.
 *
 * Each time a picture is outdated the card's `look` changes. Pages have that number in the address of a picture, so a page that missed
 * an event still learns from the board itself that it has to ask again.
 *
 * A row may also have the tiny `preview` that comes with the board's first answer. As it goes with the picture, it is never outdated either.
 */
import { within } from "./again";
import { log, type Reply } from "./engine";
import { DIR, isCards, type Files } from "./files";
import { previewOf } from "./preview";
import { createUnwantedTable, soonest, Unwanted } from "./unwanted";

/** Of all pictures of a board together: about 2,200 designs at three scales, for 2 cents a month. Those that come later have a row, which is enough for a 304, but no bytes. */
export const MAX_PICTURE_BYTES = 1024 * 1024 * 1024;
/** What may wait in memory for a slow bucket, beside the engine. A picture that finds no room is written when it is asked for again. */
const MAX_WRITING_BYTES = 8 * 1024 * 1024;
/** How long an object stays after its picture went: who was sent to it just before still gets it, and one alarm deletes many. */
const LEFT_SECONDS = 10 * 60;
/** A page that was outdated twice within this time is being worked on. Its pictures are drawn, but wait in memory for `restMs`. */
const BUSY_MS = 30_000;
/** After a write that failed. Until then pictures are drawn, but nothing is tried and noted for each of them. */
const NO_WRITES_MS = 60_000;

/** `object` is its key in the bucket; null when it is not to be there. */
export type Saved = { object: string | null; headers: Record<string, string> };
/**
 * What the column `headers` has as JSON. Rows of older versions have the headers alone. `look` is a time in ms and a half, so it is no
 * number that the table `looks` ever has. `old` are keys that the row had before, and since when it has them no more. `waits`: the object
 * is written only once the page rests, and has not come yet, or never will if the board stopped meanwhile.
 */
type Told = { headers: Record<string, string>; look?: number; old?: [string, number][]; waits?: true };
type Row = { id: number; project: string; card: string; object: string | null; size: number; headers: string };
const ROW = "id, project, card, object, size, headers";
function told(headers: string): Told {
  const all = JSON.parse(headers) as Told | Record<string, string>;
  return typeof all.headers === "object" ? (all as Told) : { headers: all as Record<string, string> };
}
/** For the page's first look at a board: of a card, a tiny picture as base64, and for a visitor, who may ask for `/picture`, by their scale the last parts of the keys of its pictures in the bucket. */
export type Ready = { previews: Record<string, string>; objects: Record<string, Record<string, string>> };

/** Under the board and the project, so that a link to one project cannot get what is in another: `stored` in src/share.ts. */
export const keyOf = (board: DurableObjectId, project: string, name: string) => `${board}/${project}/${name}`;

const isPage = (path: string) => /\.html?$/i.test(path);
/** `file` is a row of `files`: NEW or OLD in a trigger. */
const IS_CARDS = (file: string) => `(${file}.path GLOB '/boards/*/.canvas-data/projects/*/board.json' AND ${file}.path NOT GLOB '/boards/*/.canvas-data/projects/*/*/*')`;

export function createPictureTables(sql: SqlStorage) {
  sql.exec(`
    CREATE TABLE pictures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL, card TEXT NOT NULL, scale REAL NOT NULL,
      shows TEXT NOT NULL,                -- what of the card is drawn, see \`cardsOf\`
      reads TEXT NOT NULL,                -- the paths that were looked up for it, each between two line ends
      build TEXT NOT NULL,                -- what drew it
      headers TEXT NOT NULL, size INTEGER NOT NULL,
      object TEXT,                        -- its key in the bucket
      preview BLOB,                       -- see src/preview.ts; one row of each card has it
      UNIQUE (project, card, scale)
    );
    ${createUnwantedTable("unwanted")}
    CREATE TABLE looks (
      project TEXT NOT NULL, card TEXT NOT NULL, changes INTEGER NOT NULL,
      PRIMARY KEY (project, card)
    ) WITHOUT ROWID;
    CREATE TABLE unsettled (path TEXT PRIMARY KEY) WITHOUT ROWID;  -- board.json files written since \`settle\`
    CREATE TRIGGER picture_gone AFTER DELETE ON pictures BEGIN
      INSERT INTO unwanted SELECT OLD.object, unixepoch() WHERE OLD.object IS NOT NULL;
      INSERT INTO looks VALUES (OLD.project, OLD.card, 1) ON CONFLICT DO UPDATE SET changes = changes + 1;
    END;
  ` + [["INSERT", "NEW"], ["UPDATE", "NEW"], ["UPDATE", "OLD"], ["DELETE", "OLD"]].map(([how, file]) => `
    CREATE TRIGGER pictures_${how}_${file} AFTER ${how} ON files WHEN ${file}.path NOT GLOB '/kept/*' BEGIN
      INSERT INTO unsettled SELECT ${file}.path WHERE ${IS_CARDS(file!)} ON CONFLICT DO NOTHING;
      DELETE FROM pictures WHERE instr(reads, char(10) || ${file}.path || char(10));
    END;`).join(""));
}

/**
 * What the pages that an engine has in memory were made of. All that pages share there goes by the bytes of files; only the page
 * itself is kept by its name, and whoever loads it reads its file and all it needs in the same call. So a page depends on what was
 * looked up in the calls that looked at it, since the engine was opened.
 */
export class Seen {
  private readonly pages = new Map<string, Set<string>>();

  /** After each call of the engine. */
  note(looked: ReadonlySet<string>) {
    const pages = [...looked].filter(isPage);
    if (pages.length === 0) return;
    const all = new Set(looked);
    for (const page of pages) for (const path of this.pages.get(page) ?? []) all.add(path);
    for (const page of pages) this.pages.set(page, all);
  }
  of(page: string): ReadonlySet<string> | undefined {
    return this.pages.get(page);
  }
}

export class Pictures {
  /** For one write or delete in the bucket. Far less than LEFT_SECONDS, so that `sweep` meets no object that is still being written. */
  static limitMs = 10_000;
  most = MAX_PICTURE_BYTES;
  /** How long the picture of a page that is being worked on has to be right before it is written: a write costs as much as 4.5 rows. */
  static restMs = 5000;
  /** By their key, until the bucket has them. `go` ends the rest. */
  private readonly writing = new Map<string, { body: Uint8Array; done: Promise<void>; started: boolean; go: () => void }>();
  /** Not before this, as the bucket failed. */
  private writeAfter = 0;
  private readonly storage: DurableObjectStorage;
  private readonly unwanted: Unwanted;
  /** The rows of pages that are being worked on. */
  private readonly busy = new Set<number>();
  /** How many pictures were outdated since the object started. */
  outdated = 0;
  // What the tables and board.json files say, so that not every call reads them. Null when it is not known.
  private readonly cardsKnown = new Map<string, Map<string, string>>();
  private readonly looksKnown = new Map<string, Record<string, number>>();
  private full: number | null = null;
  /** Since when the first of all `old` keys is one, 0 for none. */
  private oldest: number | null = null;

  constructor(private readonly ctx: DurableObjectState, private readonly bucket: R2Bucket, private readonly files: Files, private readonly folder: () => string, private readonly build: string) {
    this.storage = ctx.storage;
    this.unwanted = new Unwanted(ctx.storage.sql, () => bucket, "unwanted", LEFT_SECONDS, () => Pictures.limitMs);
  }

  /** After a rollback. */
  forget() {
    this.looksKnown.clear();
    this.cardsKnown.clear();
    this.full = this.oldest = null;
  }

  // ----- what is right no more --------------------------------------------------------------

  /** Before the file or folder at `path` is written, moved or removed, in the same transaction. */
  outdate(path: string) {
    // Every call reads the cards; `settle` looks after them.
    if (isCards(path)) {
      this.cardsKnown.delete(path.split("/").at(-2)!);
      return void this.written.add(path);
    }
    for (const row of this.storage.sql.exec<Row>(`SELECT ${ROW} FROM pictures WHERE instr(reads, ?)`, `\n${path}\n`).toArray()) this.mark(row);
  }
  /** Each board.json that was written since `settle`. */
  private readonly written = new Set<string>();

  private mark(row: Row) {
    const { headers, look, old } = this.anew(row, told(row.headers));
    this.storage.sql.exec("UPDATE pictures SET build = '', shows = '', reads = '', object = NULL, preview = NULL, headers = ? WHERE id = ?", JSON.stringify({ headers, look, old }), row.id);
  }

  /** What a row says when its picture is another one from now on: with a new `look`, and its key among the old ones. */
  private anew({ id, project, card, object, size }: Row, { headers, look, old = [] }: Told): Told {
    const known = this.looksOf(project), now = Date.now();
    // Older versions know the table alone. It has to say what no page has seen, when one of them takes over again.
    if (!Object.hasOwn(known, card) || Number.isInteger(known[card])) this.storage.sql.exec("INSERT INTO looks VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET changes = changes + 1", project, card);
    const next = Math.max(now + 0.5, Math.floor(Math.max(look ?? 0, known[card] ?? 0)) + 1.5);
    known[card] = next;
    this.outdated++;
    if (look !== undefined && next - look < BUSY_MS) this.busy.add(id);
    else this.busy.delete(id);
    if (object !== null && this.full !== null) this.full -= size;
    // Nobody can have been sent to an object that was not written.
    if (object !== null && this.writing.get(object)?.started !== false) {
      old = [...old, [object, now]];
      if (this.oldest !== null) this.oldest ||= now;
    } else if (object !== null) {
      // It would only take the room of others. `write` finds that no row has it, or writes it after all when this transaction is undone.
      this.writing.get(object)!.go();
    }
    return { headers, look: next, old: old.length > 0 ? old : undefined };
  }

  private remove({ id, project, headers }: Row) {
    for (const [object] of told(headers).old ?? []) this.unwanted.note(object);
    this.storage.sql.exec("DELETE FROM pictures WHERE id = ?", id);
    this.outdated++;
    this.looksKnown.delete(project);
    this.full = null;
  }

  // ----- what is right ----------------------------------------------------------------------

  /** The picture that was made for the same request by this build, with or without its bytes. */
  find(project: string, card: string, scale: number): Saved | null {
    const row = this.storage.sql.exec<{ object: string | null; headers: string }>("SELECT object, headers FROM pictures WHERE project = ? AND card = ? AND scale = ? AND build = ?", project, card, scale, this.build).toArray()[0];
    return row ? { object: row.object, headers: told(row.headers).headers } : null;
  }

  /** Another one after each change of what a page shows; null while it has no picture. */
  version(project: string, card: string): string | null {
    const { id } = this.storage.sql.exec<{ id: number | null }>("SELECT MIN(id) AS id FROM pictures WHERE project = ? AND card = ? AND build = ?", project, card, this.build).one();
    return id === null ? null : `${this.build.slice(0, 8)}-${id}-${this.looksOf(project)[card] ?? 0}`;
  }

  /** The bytes, while they are on their way to the bucket. */
  bytesOf({ object }: Saved): Uint8Array | undefined {
    return object === null ? undefined : this.writing.get(object)?.body;
  }

  /** Right after it was drawn by an engine that knows no older files, with no `await` in between. One without a tag is not for others: its row only says what it was made of. */
  keep(project: string, card: string, scale: number, seen: Seen, { headers, body }: Reply) {
    const shows = this.shows(project, card), [page] = this.page(project, card), { sql } = this.storage;
    // An engine keeps no image of a card: what that one call looked up is all.
    const reads = page ? seen.of(this.files.find(page).path) : shows && this.files.looked;
    if (!reads || body.length === 0) return;
    const paths = [...reads].filter((path) => !isCards(path) && !path.startsWith("/kept/")), same = JSON.stringify(headers);
    let wanted: { id: number; object: string; waits: boolean } | null = null;
    try {
      wanted = this.storage.transactionSync(() => {
        const had = sql.exec<Row & { build: string; preview: ArrayBuffer | null }>(`SELECT ${ROW}, build, preview FROM pictures WHERE project = ? AND card = ? AND scale = ?`, project, card, scale).toArray()[0];
        const was = had && told(had.headers), valid = had !== undefined && had.build !== "" && JSON.stringify(was!.headers) === same;
        // Another picture than before, and not outdated, is one of another build. The pages that show it are to ask again.
        const { look, old }: Partial<Told> = had && had.build !== "" && !valid ? this.anew(had, was!) : (was ?? {});
        let object = valid ? had.object : null, preview: ArrayBuffer | Uint8Array<ArrayBuffer> | null = valid ? had.preview : null;
        if (page && sql.exec("SELECT 1 FROM pictures WHERE project = ? AND card = ? AND build = ? AND preview IS NOT NULL", project, card, this.build).toArray().length === 0) preview = previewOf(body) ?? preview;
        const isNew = headers.etag !== undefined && object === null && Date.now() >= this.writeAfter && this.hasRoom(body.length);
        if (isNew) {
          object = keyOf(this.ctx.id, project, crypto.randomUUID());
          this.full! += body.length;
        }
        const waits = (isNew ? this.busy.has(had?.id ?? 0) && Pictures.restMs > 0 : valid && was!.waits) || undefined;
        const row = [shows, `\n${paths.join("\n")}\n`, this.build, JSON.stringify({ headers, look, old, waits } satisfies Told), body.length, object, preview];
        const { id } = had
          ? sql.exec<{ id: number }>("UPDATE pictures SET shows = ?, reads = ?, build = ?, headers = ?, size = ?, object = ?, preview = ? WHERE id = ? RETURNING id", ...row, had.id).one()
          : sql.exec<{ id: number }>("INSERT INTO pictures (shows, reads, build, headers, size, object, preview, project, card, scale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id", ...row, project, card, scale).one();
        return isNew ? { id, object: object!, waits: waits === true } : null;
      });
    } catch (e) {
      this.forget();
      throw e;
    }
    if (wanted) this.begin(wanted, body);
  }

  /** In the bucket, and in memory until it is there. */
  private hasRoom(bytes: number): boolean {
    // Those that are there stay: pages are looked at in the same order each time, so the oldest is the one needed next.
    this.full ??= this.storage.sql.exec<{ full: number }>("SELECT COALESCE(SUM(size), 0) AS full FROM pictures WHERE object IS NOT NULL").one().full;
    if (this.full + bytes > this.most) return false;
    const waiting = [...this.writing.values()].reduce((n, { body }) => n + body.length, 0);
    if (waiting === 0 || waiting + bytes <= MAX_WRITING_BYTES) return true;
    for (const { go } of this.writing.values()) go();
    return false;
  }

  /** The viewer does not wait for it. */
  private begin({ id, object, waits }: { id: number; object: string; waits: boolean }, body: Uint8Array) {
    let go = () => {};
    const rest = waits ? new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Pictures.restMs);
      go = () => { clearTimeout(timer); resolve(); };
    }) : Promise.resolve();
    const one = { body, started: false, go: () => go(), done: rest.then(() => this.write(id, object, body)) };
    this.writing.set(object, one);
    this.ctx.waitUntil(one.done);
  }

  /** Whether all pictures of a page were too large for a preview, and a small one was not drawn yet. */
  needsSmall(project: string, card: string): boolean {
    return this.storage.sql.exec<{ yes: number }>("SELECT COUNT(preview) = 0 AND COALESCE(MIN(scale), 0) > 0.25 AS yes FROM pictures WHERE project = ? AND card = ? AND build = ?", project, card, this.build).one().yes === 1;
  }

  /** What fails is noted, as nobody else would find out. */
  private async write(id: number, object: string, body: Uint8Array) {
    const { sql } = this.storage;
    // The page has changed again.
    if (sql.exec("SELECT 1 FROM pictures WHERE id = ? AND object = ?", id, object).toArray().length === 0) return void this.writing.delete(object);
    this.writing.get(object)!.started = true;
    const put = this.bucket.put(object, body);
    try {
      await within(Pictures.limitMs, put);
      sql.exec("UPDATE pictures SET headers = json_remove(headers, '$.waits') WHERE id = ? AND object = ? AND json_type(headers, '$.waits') = 'true'", id, object);
    } catch (e) {
      this.writeAfter = Date.now() + NO_WRITES_MS;
      this.lost(object, id);
      // One that is only late would stay for ever when the board, and with it `unwanted`, is gone by then.
      void put.then(() => this.bucket.delete(object)).catch(() => {});
      log("a picture could not be written to the bucket", { board: this.ctx.id.name, error: String(e) }, "error");
    } finally {
      this.writing.delete(object);
    }
  }

  /** The bucket does not have it, so the picture is to be drawn and written again. */
  lost(object: string, id?: number) {
    this.storage.transactionSync(() => {
      const rows = id === undefined ? this.storage.sql.exec<{ size: number }>("UPDATE pictures SET object = NULL WHERE object = ? RETURNING size", object).toArray()
        : this.storage.sql.exec<{ size: number }>("UPDATE pictures SET object = NULL WHERE id = ? AND object = ? RETURNING size", id, object).toArray();
      if (rows.length === 0) return;
      this.unwanted.note(object);
      this.full = null;
    });
  }

  /** When there is something for `sweep`, 0 for never. */
  sweepAt(): number {
    this.oldest ??= this.withOld().reduce((first, { old }) => Math.min(first, ...old.map(([, since]) => since)), Infinity);
    if (this.oldest === Infinity) this.oldest = 0;
    return soonest(this.oldest && Math.max(this.oldest + LEFT_SECONDS * 1000, this.unwanted.sweepAfter), this.unwanted.sweepAt());
  }
  private withOld(): (Row & { old: [string, number][] })[] {
    return this.storage.sql.exec<Row>(`SELECT ${ROW} FROM pictures WHERE json_type(headers, '$.old') = 'array'`).toArray().map((row) => ({ ...row, old: told(row.headers).old! }));
  }

  /** Deletes the objects that are unwanted for long enough. */
  async sweep() {
    const { sql } = this.storage, end = Date.now() - LEFT_SECONDS * 1000;
    if (this.oldest !== 0) {
      const due = this.withOld().map(({ id, old }) => ({ id, keys: old.filter(([, since]) => since <= end).map(([key]) => key) })).filter(({ keys }) => keys.length > 0);
      await this.unwanted.remove(due.flatMap(({ keys }) => keys));
      const gone = new Set(due.flatMap(({ keys }) => keys));
      this.storage.transactionSync(() => {
        for (const { id } of due) {
          const row = sql.exec<{ headers: string }>("SELECT headers FROM pictures WHERE id = ?", id).toArray()[0];
          if (!row) continue; // its keys are in `unwanted` now, which deletes them once more
          const { old = [], ...rest } = told(row.headers), left = old.filter(([key]) => !gone.has(key));
          sql.exec("UPDATE pictures SET headers = ? WHERE id = ?", JSON.stringify({ ...rest, old: left.length > 0 ? left : undefined } satisfies Told), id);
        }
      });
      this.oldest = null;
    }
    await this.unwanted.sweep();
  }

  /** Before the board's storage is deleted, which is all that knows the objects. Throws when the bucket does not answer: then it is to be done again. */
  async clear() {
    if (this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'unwanted'").toArray().length === 0) return;
    this.storage.transactionSync(() => {
      this.storage.sql.exec("INSERT INTO unwanted SELECT key.value ->> 0, unixepoch() FROM pictures, json_each(headers, '$.old') AS key WHERE json_type(headers, '$.old') = 'array'");
      this.storage.sql.exec("DELETE FROM pictures");
    });
    this.forget();
    // Without a row what still rests is not written.
    for (const { go } of this.writing.values()) go();
    await Promise.all([...this.writing.values()].map(({ done }) => done));
    await this.unwanted.sweep(true);
  }

  /**
   * After a board.json was written, in the same transaction. When the object starts, `all` of them, as an older version may have written
   * one: a trigger puts the path into `unsettled`, where it stays, as each row that comes and goes is paid for.
   */
  settle(all = false) {
    const { sql } = this.storage;
    if (all) for (const { path } of sql.exec<{ path: string }>("SELECT path FROM unsettled").toArray()) this.written.add(path);
    if (this.written.size === 0) return;
    for (const path of this.written) {
      const project = path.split("/").at(-2)!, cards = this.cardsOf(project);
      for (const row of sql.exec<Row & { shows: string }>(`SELECT ${ROW}, shows FROM pictures WHERE project = ?`, project).toArray()) {
        if (!cards.has(row.card)) this.remove(row);
        else if (row.shows !== "" && cards.get(row.card) !== row.shows) this.mark(row);
      }
    }
    this.written.clear();
  }

  /** What the page can show or get without asking the board for each card. A preview of another build will do until the page is drawn anew. */
  ready(project: string, visitor: boolean): Ready {
    const out: Ready = { previews: {}, objects: {} };
    for (const { card, preview } of this.storage.sql.exec<{ card: string; preview: ArrayBuffer }>("SELECT card, preview FROM pictures WHERE project = ? AND preview IS NOT NULL ORDER BY build = ?", project, this.build)) {
      out.previews[card] = Buffer.from(preview).toString("base64");
    }
    if (!visitor) return out;
    for (const { card, scale, object } of this.storage.sql.exec<{ card: string; scale: number; object: string }>("SELECT card, scale, object FROM pictures WHERE project = ? AND build = ? AND object IS NOT NULL AND json_type(headers, '$.waits') IS NULL", project, this.build)) {
      if (this.writing.has(object)) continue; // it is not there yet
      (out.objects[card] ??= {})[scale] = object.slice(object.lastIndexOf("/") + 1);
    }
    return out;
  }

  /** Of each card whose pictures were ever outdated a number, which is another one after each time. The table keeps those of cards that are gone, which may come back. */
  looks(project: string): Record<string, number> {
    const cards = this.cardsOf(project);
    return Object.fromEntries(Object.entries(this.looksOf(project)).filter(([card]) => cards.has(card)));
  }
  private looksOf(project: string): Record<string, number> {
    let looks = this.looksKnown.get(project);
    if (!looks) {
      const { sql } = this.storage;
      looks = Object.fromEntries(sql.exec<{ card: string; changes: number }>("SELECT card, changes FROM looks WHERE project = ?", project).toArray().map(({ card, changes }) => [card, changes]));
      for (const { card, look } of sql.exec<{ card: string; look: number }>("SELECT card, MAX(json_extract(headers, '$.look')) AS look FROM pictures WHERE project = ? AND json_type(headers, '$.look') = 'real' GROUP BY card", project)) looks[card] = look;
      this.looksKnown.set(project, looks);
    }
    return looks;
  }
  /** Whether any card has such a number. */
  get hasLooks(): boolean {
    return this.storage.sql.exec("SELECT 1 FROM looks LIMIT 1").toArray().length > 0;
  }

  /** What of a card is drawn, or "" when it is neither a page nor an image, or not named by its id. */
  shows(project: string, card: string): string {
    return this.cardsOf(project).get(card) ?? "";
  }
  /** The file and size of a card's page; nothing when it has none. */
  page(project: string, card: string): [string?, number[]?] {
    const shows = this.shows(project, card);
    return shows.startsWith("[") ? JSON.parse(shows) : [];
  }

  /** Of each page and image on the board by its id: all of a card that `render_artboard` and `source_of` in Napkin's server hand to the drawing. */
  private cardsOf(project: string): ReadonlyMap<string, string> {
    const known = this.cardsKnown.get(project);
    if (known) return known;
    const cards = this.readCards(project);
    // Also that there is neither page nor image, but not of a project that is not there: callers may name any.
    if (cards) this.cardsKnown.set(project, cards);
    return cards ?? new Map();
  }
  /** Null when the project has no board.json. */
  private readCards(project: string): Map<string, string> | null {
    const out = new Map<string, string>();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(project)) return null;
    const { entry } = this.files.find(`${this.folder()}/.canvas-data/projects/${project}/board.json`);
    if (!entry || entry.kind === DIR) return null;
    let cards: { id: string; kind: string; htmlPath?: string; viewport?: number[]; image?: string }[];
    try {
      ({ cards } = JSON.parse(new TextDecoder().decode(this.files.read(entry))));
      for (const { id, kind, htmlPath, viewport, image } of cards) {
        if (kind === "artboard" && htmlPath) out.set(id, JSON.stringify([htmlPath, viewport]));
        if (kind === "image" && image) out.set(id, JSON.stringify({ image })); // the file as it is, whatever the card's size
      }
    } catch {
      out.clear(); // Napkin will say what is wrong with it
    }
    return out;
  }
}
