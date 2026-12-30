import { DurableObject } from "cloudflare:workers";
import { within } from "./again";
import { hex } from "./body";
import { log } from "./engine";

export type BoardRow = { id: string; name: string; inFront: boolean };
/** A board, or why there is none: the status and the text for the caller. */
export type Picked = { board: BoardRow } | { status: number; error: string };
/** A view-only link. Only the hash of its secret is kept; the secret itself is shown once, by the Worker. */
export type ShareRow = { id: string; board: string; project: string; label: string; createdAtMs: number };

const FIND_ANOTHER = "Call boards_list to see which boards are open and board_use to go on on one of them";
const MAX_NAME = 80;
/** Deleted boards whose names are remembered, to say which one it was. */
const REMEMBERED = 64;
const TRY_AGAIN_MS = 60_000;
const MAX_PLACES = 1000;
/** An agent that did nothing for so long is new again. */
const PLACE_MS = 8 * 60 * 60 * 1000;
/** For the cache in front of visitors' pictures. After that it is tried again by the alarm. */
const PURGE_MS = 10_000;
/** So long after a link was withdrawn its pictures are purged again: one that was on its way came into the cache after the first time. See KEPT_WITHIN_MS in `src/front.ts`. */
const LATE_MS = 60_000;
/** As many tags as Cloudflare takes in one call. */
const TAGS = 100;

/** On each picture that `src/front.ts` may keep. */
export const linkTag = (id: string) => `link-${id}`;

/** The list of boards: their names, and which one answers those who name none ("in front", as Napkin calls it). */
export class BoardIndex extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS _sql_schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    const { version } = this.sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one();
    if (version < 1) {
      this.sql.exec(`
        CREATE TABLE boards (place INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, front INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX boards_by_name ON boards (name COLLATE NOCASE);
        CREATE TABLE deleted (place INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, emptied INTEGER NOT NULL DEFAULT 0);
        INSERT INTO _sql_schema_migrations (id) VALUES (1);
      `);
      // So that there is something to look at the first time.
      this.sql.exec("INSERT INTO boards (id, name, front) VALUES (?, 'Board', 1)", newId());
    }
    if (version < 2) {
      // A deleted board's links die with it: every look joins the board's row.
      this.sql.exec(`
        CREATE TABLE shares (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, board TEXT NOT NULL, project TEXT NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX shares_by_board ON shares (board);
        INSERT INTO _sql_schema_migrations (id) VALUES (2);
      `);
    }
    if (version < 3) {
      this.sql.exec(`
        CREATE TABLE places (agent TEXT PRIMARY KEY, board TEXT NOT NULL, project TEXT, seen INTEGER NOT NULL);
        INSERT INTO _sql_schema_migrations (id) VALUES (3);
      `);
    }
    if (version < 4) {
      this.sql.exec(`
        ALTER TABLE shares ADD COLUMN ended INTEGER NOT NULL DEFAULT 0;  -- when it was withdrawn
        INSERT INTO _sql_schema_migrations (id) VALUES (4);
      `);
    }
  }

  /** Where an agent that came over /mcp is: its board and project, or `first` for one that is new or was away for long. */
  placeOf(agent: string | null, first: string | null): { board: string | null; project: string | null } {
    const row = agent === null ? undefined : this.sql.exec<{ board: string; project: string | null }>("SELECT board, project FROM places WHERE agent = ? AND seen > ?", agent, Date.now() - PLACE_MS).toArray()[0];
    return row ?? { board: first, project: null };
  }

  /**
   * After an answer of `board`. Agents send several calls at once, so what is kept is looked at here and not by the caller: only a
   * first answer or `moved` (board_use) sets the board, and only a `project` that was said sets the project.
   */
  putPlace(agent: string, answered: string, said: string | null, moved = false) {
    const now = Date.now();
    const old = this.sql.exec<{ board: string; project: string | null; seen: number }>("SELECT board, project, seen FROM places WHERE agent = ? AND seen > ?", agent, now - PLACE_MS).toArray()[0];
    const board = moved ? answered : (old?.board ?? answered), project = moved ? null : (said ?? old?.project ?? null);
    // An agent at work does not write at every call.
    if (old?.board === board && old.project === project && old.seen > now - PLACE_MS / 16) return;
    this.sql.exec("INSERT OR REPLACE INTO places (agent, board, project, seen) VALUES (?, ?, ?, ?)", agent, board, project, now);
    this.sql.exec("DELETE FROM places WHERE seen <= ?", now - PLACE_MS);
    this.sql.exec("DELETE FROM places WHERE agent IN (SELECT agent FROM places ORDER BY seen DESC LIMIT -1 OFFSET ?)", MAX_PLACES);
  }

  /** A link for one board and project. Its secret is not here, only its hash. */
  createShare(board: string, project: string, label: string, hash: string): ShareRow | { status: number; error: string } {
    const picked = this.pick(board);
    if (!("board" in picked)) return picked;
    const id = newShareId(), createdAtMs = Date.now();
    this.sql.exec("INSERT INTO shares (id, hash, board, project, label, created, withdrawn) VALUES (?, ?, ?, ?, ?, ?, 0)", id, hash, picked.board.id, project, label, createdAtMs);
    return { id, board: picked.board.id, project, label, createdAtMs };
  }

  /** The links that still work: withdrawn ones, and those of a deleted board, are left out. */
  listShares(): ShareRow[] {
    return this.sql.exec<{ id: string; board: string; project: string; label: string; created: number }>(
      "SELECT s.id, s.board, s.project, s.label, s.created FROM shares s JOIN boards b ON b.id = s.board WHERE s.withdrawn = 0 ORDER BY s.rowid",
    ).toArray().map(({ id, board, project, label, created }) => ({ id, board, project, label, createdAtMs: created }));
  }

  /** The link a visitor's secret hashes to, if it still works. */
  findShare(hash: string): { id: string; board: string; project: string } | null {
    return this.sql.exec<{ id: string; board: string; project: string }>(
      "SELECT s.id, s.board, s.project FROM shares s JOIN boards b ON b.id = s.board WHERE s.hash = ? AND s.withdrawn = 0 LIMIT 1",
      hash,
    ).toArray()[0] ?? null;
  }

  /**
   * Withdraws a link, ends its streams and removes its pictures from the cache. The alarm does both once more after LATE_MS, and again
   * while that fails. Says the same again for one that is withdrawn already. Null for an id that never was.
   */
  async withdrawShare(id: string): Promise<{ board: string } | null> {
    const row = this.sql.exec<{ board: string }>("SELECT board FROM shares WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    const now = Date.now();
    this.sql.exec("UPDATE shares SET ended = iif(withdrawn = 0, ?, ended), withdrawn = 1 WHERE id = ?", now, id);
    await this.wakeAt(now + LATE_MS);
    await this.end([{ id, board: row.board }]);
    return { board: row.board };
  }

  /** Ends the streams of withdrawn links, and removes their pictures from the cache. The ids of those where it worked. */
  private async end(links: { id: string; board: string }[]): Promise<string[]> {
    const failed = (e: unknown) => (log("a withdrawn link's streams could not be closed, or its pictures not be removed from the cache, yet", { boards: [...new Set(links.map(({ board }) => board))], error: String(e) }, "error"), false);
    const [purged, ...closed] = await Promise.all([this.forget(links.map(({ id }) => id)), ...links.map(({ id, board }) => this.env.BOARD.getByName(board).closeShare(id))].map((work) => work.then(() => true, failed)));
    return links.filter((_, i) => purged && closed[i]).map(({ id }) => id);
  }

  /** `end` for the links withdrawn LATE_MS before `now`: 1 is withdrawn, 2 is withdrawn with that done. Whether nothing is left to do for them. */
  private async endWithdrawn(now: number): Promise<boolean> {
    const links = this.sql.exec<{ id: string; board: string }>("SELECT id, board FROM shares WHERE withdrawn = 1 AND ended <= ?", now - LATE_MS).toArray(), done = await this.end(links);
    this.sql.exec("UPDATE shares SET withdrawn = 2 WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(done));
    return done.length === links.length;
  }

  /** Removes the pictures of these links from the cache of `src/front.ts`, if there is one. */
  private async forget(links: string[]) {
    const { FRONT } = this.env;
    if (!FRONT) return;
    for (let i = 0; i < links.length; i += TAGS) await within(PURGE_MS, FRONT.purge(links.slice(i, i + TAGS).map(linkTag)));
  }

  list(): BoardRow[] {
    return this.sql.exec<{ id: string; name: string; front: number }>("SELECT id, name, front FROM boards ORDER BY place").toArray().map(({ id, name, front }) => ({ id, name, inFront: front === 1 }));
  }

  /** The board named by its id, folder, name or address; the one in front when nothing is said. */
  pick(asked: string | null): Picked {
    let said = asked?.trim() ?? "";
    if (said.includes("://")) said = URL.parse(said)?.searchParams.get("board") || said;
    const boards = this.list();
    if (said === "") {
      const front = boards.find((b) => b.inFront);
      return front ? { board: front } : { status: 410, error: "There is no board. Ask the person to make one, then call again." };
    }
    said = /^\/boards\/([^/]+)\/*$/.exec(said)?.[1] ?? said;
    const found = boards.find((b) => b.id === said) ?? boards.find((b) => b.name.toLowerCase() === said.toLowerCase());
    if (found) return { board: found };
    const gone = this.wasDeleted(said);
    if (gone) return { status: 410, error: `The board ${JSON.stringify(gone.name)} was deleted. ${FIND_ANOTHER}.` };
    return { status: 410, error: `The board ${JSON.stringify(said.slice(0, 200))} is not open in Tissue. ${FIND_ANOTHER}, or ask the person to open this one again: then the same call works.` };
  }

  create(name: string): Picked {
    const refused = this.unusable(name);
    if (refused) return refused;
    const id = newId();
    this.sql.exec("INSERT INTO boards (id, name, front) VALUES (?, ?, (SELECT COUNT(*) = 0 FROM boards))", id, name.trim());
    return this.pick(id);
  }

  rename(board: string, name: string): Picked {
    const picked = this.pick(board);
    if (!("board" in picked)) return picked;
    const refused = this.unusable(name, picked.board.id);
    if (refused) return refused;
    this.sql.exec("UPDATE boards SET name = ? WHERE id = ?", name.trim(), picked.board.id);
    return this.pick(picked.board.id);
  }

  putInFront(board: string): Picked {
    const picked = this.pick(board);
    if (!("board" in picked)) return picked;
    this.sql.exec("UPDATE boards SET front = (id = ?)", picked.board.id);
    return this.pick(picked.board.id);
  }

  /**
   * Takes a board off the list, so that nobody new comes to it, and then empties its object. What fails there is tried again
   * by the alarm, so a board that is off the list never keeps its data. Says the same again for one that is off already.
   */
  async remove(board: string): Promise<Picked> {
    const picked = this.pick(board);
    if (!("board" in picked)) {
      const gone = this.wasDeleted(board.trim());
      return gone ? { board: { ...gone, inFront: false } } : picked;
    }
    const { id, name, inFront } = picked.board;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM boards WHERE id = ?", id);
      this.sql.exec("INSERT INTO deleted (id, name) VALUES (?, ?)", id, name);
      if (inFront) this.sql.exec("UPDATE boards SET front = 1 WHERE place = (SELECT MIN(place) FROM boards)");
    });
    await this.wakeAt(Date.now() + TRY_AGAIN_MS);
    await this.empty(id);
    return picked;
  }

  override async alarm() {
    const now = Date.now(), done = await Promise.all([this.emptyDeleted(), this.endWithdrawn(now)]);
    if (done.includes(false)) await this.wakeAt(Date.now() + TRY_AGAIN_MS);
    const { next } = this.sql.exec<{ next: number | null }>("SELECT MIN(ended) AS next FROM shares WHERE withdrawn = 1 AND ended > ?", now - LATE_MS).one();
    if (next !== null) await this.wakeAt(next + LATE_MS);
  }

  /** The one alarm, which nobody may put off. */
  private async wakeAt(at: number) {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /** All at once, so that none waits for another. Whether nothing is left to do. */
  private async emptyDeleted(): Promise<boolean> {
    const left = this.sql.exec<{ id: string }>("SELECT id FROM deleted WHERE emptied = 0").toArray();
    return !(await Promise.all(left.map(({ id }) => this.empty(id)))).includes(false);
  }

  /** Whether it worked. */
  private async empty(id: string): Promise<boolean> {
    try {
      const links = this.sql.exec<{ id: string }>("SELECT id FROM shares WHERE board = ? AND withdrawn < 2", id).toArray();
      await Promise.all([this.env.BOARD.getByName(id).destroy(), this.forget(links.map((link) => link.id))]);
    } catch (e) {
      log("a deleted board could not be emptied yet", { board: id, error: String(e) }, "error");
      return false;
    }
    this.sql.exec("UPDATE deleted SET emptied = 1 WHERE id = ?", id);
    // For the second purge.
    this.sql.exec("UPDATE shares SET withdrawn = 1, ended = ? WHERE board = ? AND withdrawn = 0", Date.now(), id);
    this.sql.exec("DELETE FROM deleted WHERE emptied = 1 AND place <= (SELECT MAX(place) FROM deleted) - ?", REMEMBERED);
    return true;
  }

  private wasDeleted(said: string) {
    return this.sql.exec<{ id: string; name: string }>("SELECT id, name FROM deleted WHERE id = ?1 OR name = ?1 COLLATE NOCASE ORDER BY place DESC LIMIT 1", said).toArray()[0];
  }

  private unusable(name: string, own?: string): { status: number; error: string } | null {
    const said = name.trim();
    // A name must not be taken for an address, a folder or an id.
    if (said === "" || said.length > MAX_NAME || /[/\p{Cc}]/u.test(said)) return { status: 400, error: `A board's name has 1 to ${MAX_NAME} characters and no "/"` };
    // A name must not be taken for a share link's secret in the address.
    if (/^[0-9a-f]{64}$/i.test(said)) return { status: 400, error: "A board's name must not be 64 hexadecimal digits, which is a share link" };
    const taken = this.list().some((b) => b.id !== own && (b.name.toLowerCase() === said.toLowerCase() || b.id === said));
    return taken ? { status: 409, error: `There is a board called ${JSON.stringify(said)} already` } : null;
  }
}

/** Twelve hexadecimal digits, as Napkin's own ids of boards. */
const newId = () => hex(crypto.getRandomValues(new Uint8Array(6)));
/** A link's id; it is not a secret. */
const newShareId = () => hex(crypto.getRandomValues(new Uint8Array(8)));
