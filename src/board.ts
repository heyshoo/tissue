import { createHash } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { BUILD } from "../gen/build";
import { FONTS } from "../gen/fonts";
import { Engine, log, MOST_MEMORY_MB, textOf, type BoardEvent, type Fetched, type Reply, type Why } from "./engine";
import { createFileTables, FILE, FileError, Files, MAX_FILE_BYTES, type Entry } from "./files";
import { Away, createImageTables, createRenameTrigger, HEAD_BYTES, Images, isImage, mayLeave, NoImage, pixelsOf, type Walked } from "./images";
import { LARGE_BYTES, SMALL_BYTES } from "./module";
import { createPictureTables, Pictures, Seen } from "./pictures";
import { differ, partOf, withoutPaleEdge } from "./preview";
import { failure, json, TooMuch } from "./reply";
import { EDGE, Joined, LEAST_LINES, linesOf, stripAt } from "./strips";
import { AROUND_GLASS, frameOf, isGlass, pause, TILE, tileOf, Tiles, tooHeavy, type Known, type Tile } from "./tiles";
import { soonest } from "./unwanted";

/** The project of a board's own folder. */
export const PROJECT = "default";
/** Close code of a board that was deleted; any other means: connect again. */
export const DELETED = 4410;
/** Close code of a link that was withdrawn. */
export const SHARE_GONE = 4403;
/** Open streams one link may have; then 429, as docs/SHARE-LINKS.md says. */
const MAX_SHARE_STREAMS = 500;
/** Where the folder of a board is, as agents see it. */
export const folderOf = (board: string) => `/boards/${board}`;

// Beside the boards' folder, so out of reach of Napkin's own file operations.
const HUB = "/kept/hub.json", REPLIES = "/kept/replies";
const REPLIES_FOR_MS = 60 * 60 * 1000;
/** An answer is one row of `kv`, which takes 2 MB; a larger one, and those of older versions, are files in REPLIES. */
const MAX_KV_REPLY = 1024 * 1024;
/** By the hour, so that the old ones are found without the others. */
const replyKey = (now: number, id: string) => `reply:${Math.floor(now / REPLIES_FOR_MS)}:${id}`;
type KeptReply = { of: string; status: number; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> };
/** Of the saved hub, in characters. The wasm drops old events by itself, so above this it is claims and notes, which agents make. */
const MAX_HUB = 4_000_000;
/** With a hub larger than this no instance has room to work. */
const HOPELESS_HUB = 6_000_000;
/** An agent's cursor moves several times a second. So a move alone is not stored at once, but with what is stored next, or after this time. */
const MOVES_FOR_MS = 5000;
/** Pages hear at once of a picture that took the place of what another build drew, and then once in this time of all others: after a deploy that may be every picture, and each time they get the whole board. */
const TELL_MS = 1000;
/** In `kv`, while the hub in memory is newer than the one in HUB. */
const MOVED = "moved";
/** From this size on a file is not read through the wasm, which would hold it, its base64 and the answer at once. */
const LARGE_FILE_BYTES = 4 * 1024 * 1024;

/** From these on photos are what takes the memory of a PDF to share: the pixels of one, or the bytes of all. README.md has what was measured. */
const LARGE_PHOTO_PIXELS = 4_000_000, MANY_PHOTOS_BYTES = 8 * 1024 * 1024;

/** What a picture for the page is drawn at when there is no memory for the scale it asked for, largest first. Napkin takes 0.25 to 2 there. */
const SMALLER = [1.5, 1.25, 1, 0.75, 0.5, 0.25];
const SMALLEST = { scale: "0.25" };
/** Napkin's least for `artboard.shot`. */
const LEAST_SHOT_SCALE = 0.1;
/** For the strips of one picture, in ms: a request may use 15 s of processor time (`cpu_ms` in wrangler.jsonc), and the try in one go was part of it. */
const STRIPS_MS = 10_000;
/** Says that a picture is smaller than what was asked for, and at which scale it was drawn. */
const SCALE_HEADER = "x-canvas-scale";
/**
 * Kept for a card that could not be drawn as large as asked: the largest scale to try, and the revision that is about. The revision
 * is null until a picture has told it, and "" when no scale worked. With `strips` it takes strips at that scale, while the card's number
 * in `looks` is that, and `page`, its file, is as it was, as a card without a picture has no such number: then the whole picture is not tried first. That was the best for who asked for scale `asked`; a larger one was not
 * tried yet. `begun`: nothing has come of those strips so far. Who finds that after a restart in the middle has them once more, and when they
 * are ended again, it goes on with a smaller scale. Another engine may need less, so what an earlier `build` found is forgotten.
 */
type Fits = { scale: number; revision: string | null; strips?: { looks: number; page?: string; asked: number; begun?: true }; build: string };
/** Of one picture, however it is drawn: Napkin's own MAX_OUTPUT_PIXELS (engine/patches/21-memory-limits.patch), which it does not know of when it draws strips. */
const MOST_PIXELS = 8 * 1024 * 1024;
/** How often a picture that changed while its strips were drawn is begun anew; then a smaller one is drawn in one go. */
const MOST_ANEW = 3;

/** `again`: a wait that goes on, so that its agent is not announced twice. `id` makes a repeated request safe: the second one gets the answer of the first. `ready`, with `board.get`: also what `Ready` in pictures.ts says, for the owner's page or a visitor's. */
export type Call = { op: string; project: string | null; agent: string | null; unreadableAgent?: boolean; id?: string | null; again?: boolean; ready?: "owner" | "visitor" };
/** `wants` are addresses to fetch, and then to call again with. */
export type Ran = { response: Response; wants: string[] };
/** What a socket keeps while the object sleeps: `seq` is the last event it was sent. A bell is told only their types. */
type Listener = { project: string; seq: number; bell: boolean };
/** A picture, or where in the bucket it is. */
export type Drawn = Response | { object: string; headers: Record<string, string> };
/** The bucket did not give this object; `lost` when it does not have it. */
export type Failed = { object: string; lost: boolean };
/** How often an operation is done again for images that it did not have. Each time it gets all that it missed, so more than three are rare. */
const MOST_LOADS = 20;
type Events = { seq: number; snapshot: boolean; events: BoardEvent[] };

/** The boards of this isolate that have an engine: several objects may share one. Weak, as nobody is told when an object goes. */
export const opened = new Set<WeakRef<Board>>();

/**
 * One board. Everything it knows is in SQLite before it answers; the wasm in `engine` is a cache that may go at any time.
 */
export class Board extends DurableObject<Env> {
  private readonly files: Files;
  private readonly pictures: Pictures;
  private readonly images: Images;
  private readonly tiles = new Tiles();
  static stripsMs = STRIPS_MS;
  /** The last of the pictures that are drawn one after the other. */
  private drawing: Promise<unknown> = Promise.resolve();
  private engine: Engine | null = null;
  private readonly self = new WeakRef<Board>(this);
  /** `files.changes` and `files.shownChanges` when the engine was opened, and what its pages were made of since. */
  private openedAt = 0;
  private shownAt = 0;
  private seen = new Seen();
  /** While a picture is drawn in strips, and whether the engine was opened for that: it has about 32 MB, and little to use again. */
  private stripping = false;
  private forStrips = false;
  /** What is in HUB. */
  private hub: string | null = null;
  /** The hub as it is, while cursors have moved since HUB was written. */
  private moved: string | null = null;
  private keepsMoves = false;
  /** What each agent said with a cursor when that was last stored, since this object woke, and when it last moved. So the hub in HUB knows them and their project. See `noteMover`. */
  private readonly movers = new Map<string, { says: string; at: number }>();
  private alarmAt: number | null = null;
  /** The cards a visitor may have pictures of, and how often something happened that may change that. */
  private shown: { project: string; ids: Set<string> } | null = null;
  private changes = 0;
  /** `pictures.outdated` when the pages were last told of it. */
  private toldOutdated = 0;
  /** Before this they are not told again only because a picture took the place of another build's; `telling` does it then. */
  private tellAfter = 0;
  private telling: ReturnType<typeof setTimeout> | undefined;
  private deleted = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.files = new Files(ctx.storage.sql, FONTS);
    this.pictures = new Pictures(ctx, env.PICTURES, this.files, () => folderOf(ctx.id.name!), BUILD);
    this.images = new Images(ctx, env.IMAGES, this.files, mayLeave(env.IMAGES_LEAVE_SQLITE, ctx.id.name!));
    void ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    const { sql } = this.ctx.storage;
    // A call that was on its way during the delete must not bring the board back.
    this.deleted = sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'board_was_deleted'").toArray().length > 0;
    if (this.deleted) return;
    sql.exec("CREATE TABLE IF NOT EXISTS _sql_schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    const { version } = sql.exec<{ version: number }>("SELECT COALESCE(MAX(id), 0) AS version FROM _sql_schema_migrations").one();
    if (version < 1) {
      createFileTables(sql);
      this.files.makeDir(REPLIES, Date.now());
      sql.exec("INSERT INTO _sql_schema_migrations (id) VALUES (1)");
    }
    if (version < 2) {
      createPictureTables(sql);
      sql.exec("INSERT INTO _sql_schema_migrations (id) VALUES (2)");
    }
    if (version < 3) {
      createImageTables(sql);
      sql.exec("INSERT INTO _sql_schema_migrations (id) VALUES (3)");
    }
    if (version < 4) {
      createRenameTrigger(sql);
      sql.exec("INSERT INTO _sql_schema_migrations (id) VALUES (4)");
    }
    this.files.onChange = (path) => this.pictures.outdate(path);
    sql.exec("DELETE FROM parts WHERE file < 0"); // images that were on their way when the object stopped
    this.pictures.settle(true);
  }

  // ----- what the Worker calls ------------------------------------------------------------

  /** One of Napkin's operations. */
  async run(call: Call, body: Uint8Array, fetched: Fetched = {}): Promise<Ran> {
    return this.withImages(() => this.runNow(call, body, fetched), (response) => ({ response, wants: [] }));
  }
  private async runNow(call: Call, body: Uint8Array, fetched: Fetched): Promise<Ran> {
    if (this.deleted) return { response: wasDeleted(), wants: [] };
    const { op, project, agent, unreadableAgent = false, id, again = false } = call;
    const answer = id ? { id, of: createHash("sha256").update(JSON.stringify([op, project, agent])).update(body).digest("hex") } : null;
    if (answer) {
      const known = this.knownReply(answer.id, answer.of);
      if (known) return { response: known, wants: [] };
    }
    let wants: string[] = [];
    let kept = false, large: LargeFile | null = null, looks = "{}", ready = "";
    const mover = op === "agent.cursor" ? moverOf(call, body) : null;
    // It says how the agent is from now on, so the next cursor is no mere move.
    if (op === "agent.join") this.movers.clear();
    const response = await this.answer(mover !== null && this.onlyMoves(mover) ? MOVE : op, (engine) => {
      const caller = { project, agent, board: null, unreadableAgent, again };
      large = op === "file.read" ? this.largeFile(call, body) : null;
      // An operation that notes the same about the agent, and refuses the same callers.
      if (large) {
        this.files.read((large as LargeFile).entry, 0, 1); // so that it is there when it is sent
        return engine.handle("selection.get", caller, (large as LargeFile).asker);
      }
      const reply = engine.handle(op, caller, op.endsWith(".wait") ? withoutWaiting(body) : body);
      wants = engine.wants;
      // For a page. An agent gets Napkin's own answer.
      if (op === "board.get" && agent === null && reply.status === 200) looks = JSON.stringify(this.pictures.looks(project?.trim() || PROJECT));
      if (call.ready && reply.status === 200) ready = JSON.stringify(this.pictures.ready(project?.trim() || PROJECT, call.ready === "visitor"));
      kept = answer !== null && wants.length === 0;
      if (kept) this.keepReply(answer!.id, answer!.of, reply);
      return reply;
    }, fetched, async ({ why }) => (why !== "memory" ? null : op === "artboard.shot" ? this.inTurn(() => this.shotInStrips(call, body)) : op === "export.pdf" ? this.tooLargePhotos(op, (JSON.parse(textOf(body).trim() || "{}") as Record<string, unknown>).compression) : null));
    if (mover !== null && response.status === 200) this.noteMover(mover);
    if (kept) await this.wakeAt(Date.now() + REPLIES_FOR_MS);
    const more = `${looks === "{}" ? "" : `"looks":${looks},`}${ready && `"ready":${ready},`}`;
    if (more) return { response: new Response(`{${more}${(await response.text()).slice(1)}`, response), wants };
    return { response: large && response.status === 200 ? this.sendLarge(large) : response, wants };
  }

  /** Right after a PDF stopped for want of memory: what to say when it was to share and has large photos, as each photo is unpacked for that. */
  private tooLargePhotos(what: string, compression: unknown): Attempt | null {
    if (String(compression).trim().toLowerCase() !== "share") return null;
    let bytes = 0, largest: [number, number] = [0, 0];
    for (const path of [...this.files.looked].filter(isImage)) {
      const entry = this.files.entry(path);
      if (entry?.kind !== FILE) continue;
      const size = pixelsOf(this.files.read(entry, 0, HEAD_BYTES)) ?? [0, 0];
      bytes += entry.size;
      if (size[0] * size[1] > largest[0] * largest[1]) largest = size;
    }
    const are = largest[0] * largest[1] >= LARGE_PHOTO_PIXELS ? `the largest here has ${largest.join(" x ")} pixels` : bytes >= MANY_PHOTOS_BYTES ? `those here have ${Math.round(bytes / 2 ** 20)} MB` : "";
    if (!are) return null;
    return { reply: said(500, { error: `Tissue stopped during ${what}. The drawing engine needed more than the ${MOST_MEMORY_MB} MB of memory it can have. To share, each photo is unpacked and made smaller, and ${are}. The compression "Original" leaves photos as they are and needs less memory; smaller photos help too. Nothing was changed.` }), next: 0, why: "memory" };
  }

  /** `artboard.shot` of a page that is too much for one drawing: the picture in strips, and all else as Napkin says it with a tiny one. Null when that does not work. */
  private async shotInStrips({ project: named, agent, unreadableAgent }: Call, body: Uint8Array): Promise<Attempt | null> {
    if (this.deleted) return null;
    const input = JSON.parse(textOf(body)) as Record<string, unknown>, scale = Number(input.scale ?? 1), began = Date.now();
    const caller = { project: named, agent, board: null, unreadableAgent }, small = new TextEncoder().encode(JSON.stringify({ ...input, scale: LEAST_SHOT_SCALE }));
    for (let n = 1; n <= MOST_ANEW; n++) {
      const { reply } = this.attempt("artboard.shot", (engine) => engine.handle("artboard.shot", caller, small));
      if (reply.status !== 200) return null;
      const shot = JSON.parse(textOf(reply.body)) as { cardId: string; crop?: { x: number; y: number; w: number; h: number } };
      const project = named?.trim() || (typeof input.project === "string" && input.project.trim()) || PROJECT;
      const [w = 0, h = 0] = this.pictures.page(project, shot.cardId)[1] ?? [];
      const drawn = await this.inStrips(project, shot.cardId, scale, shot.crop ?? { x: 0, y: 0, w, h }); // a part is rounded as Napkin does it for agents
      if (!drawn || (drawn !== "changed" && "slow" in drawn)) return null;
      if (drawn === "changed") continue;
      const { width, height, next, reply: { body } } = drawn;
      return { next, reply: said(200, { ...shot, pngBase64: Buffer.from(body).toString("base64"), width, height, scale, renderMs: Date.now() - began, hint: `This page is heavy to draw: at scale ${scale} it needed more than ${MOST_MEMORY_MB} MB. ${LIGHTER.trim()}` }) };
    }
    return null;
  }

  /** The file that a `file.read` as base64 asks for, when it is large and its path is a plain one. All others are Napkin's to answer. */
  private largeFile(call: Call, body: Uint8Array): LargeFile | null {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(textOf(body)) as typeof input;
    } catch {
      return null;
    }
    if (typeof input?.path !== "string" || typeof input.encoding !== "string" || input.encoding.trim().toLowerCase() !== "base64") return null;
    const path = input.path.trim(), project = (call.project?.trim() || (typeof input.project === "string" && input.project.trim())) || PROJECT;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(project) || !path.split("/").every((p) => /^[^\\\p{Cc}]+$/u.test(p) && !p.startsWith(".")) || path.endsWith("board.json")) return null;
    let entry: Entry | undefined;
    try {
      entry = this.files.find(this.fileOf(project, path)).entry;
    } catch (e) {
      if (e instanceof FileError) return null;
      throw e;
    }
    if (entry?.kind !== FILE || entry.size < LARGE_FILE_BYTES || entry.size > MAX_FILE_BYTES) return null;
    return { path, entry, asker: new TextEncoder().encode(JSON.stringify({ project: input.project, agent: input.agent })) };
  }

  /** What `file.read` answers, piece by piece. An image has to stay in SQLite until the end. */
  private sendLarge({ path, entry }: LargeFile): Response {
    const hash = createHash("sha256"), utf8 = new TextEncoder(), { files } = this;
    const PIECE = 3 * 256 * 1024; // of three bytes each, so that base64 has no `=` in the middle
    let at = 0, held = true;
    this.images.hold([entry.id]);
    const end = () => {
      if (held) this.images.release([entry.id]);
      held = false;
    };
    const next = (out: ReadableByteStreamController) => {
      const now = files.find(entry.path).entry;
      // The Worker asks again.
      if (now?.id !== entry.id || now.changed !== entry.changed || now.size !== entry.size) {
        end();
        return out.error(new Error("the file changed while it was read"));
      }
      const piece = files.read(entry, at, PIECE), start = at === 0 ? `{"path":${JSON.stringify(path)},"encoding":"base64","bytes":${entry.size},"content":"` : "";
      hash.update(piece);
      at += piece.length;
      out.enqueue(utf8.encode(`${start}${Buffer.from(piece.buffer, piece.byteOffset, piece.length).toString("base64")}${at === entry.size ? `","revision":"${hash.digest("hex")}"}` : ""}`));
      if (at < entry.size) return;
      out.close();
      end();
    };
    const body = new ReadableStream({
      type: "bytes",
      pull(out) {
        try {
          next(out);
        } catch (e) {
          end(); // nobody calls `cancel` then
          throw e;
        }
      },
      cancel: end,
    }, { highWaterMark: 0 });
    return new Response(body, { headers: json });
  }

  private fileOf(project: string, path: string): string {
    const board = folderOf(this.ctx.id.name!);
    return `${project === PROJECT ? board : `${board}/.canvas-data/projects/${project}`}/${path}`;
  }

  /** A picture, a media file or a PDF. All drawing for the page goes through here, so that it can move to a Worker of its own. */
  async draw(kind: string, project: string, name: string, query: Record<string, string>, failed?: Failed): Promise<Drawn> {
    return this.withImages(() => this.drawNow(kind, project, name, query, failed), (response) => response);
  }
  private async drawNow(kind: string, project: string, name: string, query: Record<string, string>, failed?: Failed): Promise<Drawn> {
    if (this.deleted) return wasDeleted();
    if (kind === "render" && query.tile !== undefined) return this.drawTile(project, name, query, false); // inside withImages
    if (kind !== "render") return this.answer(kind, (engine) => engine.get(kind, project, name, query), undefined, async ({ why }) => (why === "memory" && kind === "export" ? this.tooLargePhotos(kind, query.compression) : null));
    if (failed?.lost) this.pictures.lost(failed.object);
    const { ifNoneMatch: known, ...rest } = query, asked = scaleOf(rest);
    const there = (): Drawn | null => {
      const saved = this.savedFor(project, name, query), bytes = saved && this.pictures.bytesOf(saved);
      if (saved && isKnown(known, saved.headers)) return unchanged(saved.headers);
      if (bytes) return new Response(bytes as BodyInit, { headers: saved.headers });
      return saved?.object && !failed ? { object: saved.object, headers: saved.headers } : null;
    };
    const saved = there();
    if (saved) return saved;
    // Somebody may have asked for the same one before, and it is there when it is this one's turn.
    const drawn = asked === null ? this.attempt(kind, (engine) => engine.get(kind, project, name, rest)) : await this.inTurn(async () => (this.deleted ? null : there() ?? (await this.drawToFit(project, name, rest, asked))));
    if (!drawn || this.deleted) return wasDeleted();
    if (!("reply" in drawn)) return drawn;
    const { reply, next } = drawn;
    await this.wakeAt(soonest(next, this.pictures.sweepAt()));
    return reply.status === 200 && isKnown(known, reply.headers) ? unchanged(reply.headers) : toResponse(reply);
  }

  /** Pictures one after the other: each may take all the memory there is. All else has its turn between two of them, and between two strips. */
  private async inTurn<T>(draw: () => Promise<T>): Promise<T> {
    let began = 0;
    const turn = this.drawing.then(() => {
      began = Date.now();
      return draw();
    });
    this.drawing = turn.catch(() => {}).then(() => pause(began));
    return turn;
  }

  /** Only for a plain number: which other spellings are one is for Napkin to say. */
  private savedFor(project: string, name: string, query: Record<string, string>) {
    return isPlain(query) ? this.pictures.find(project, name, scaleOf(query)!) : null;
  }

  /** The picture of a card as it goes out: named by its bytes, as Napkin's tag knows neither the card's size nor the engine, and an image has none. Saved if that works; when it is not the `last` word, so that who asks next has it drawn again. */
  private finished(project: string, name: string, query: Record<string, string>, reply: Reply, seen = this.seen, last = true): Reply {
    const [page, size] = this.pictures.page(project, name), image = !page && this.pictures.shows(project, name) !== "";
    if (reply.status !== 200 || (revisionOf(reply) === null && !image)) return reply;
    const scale = Number(reply.headers[SCALE_HEADER] ?? scaleOf(query));
    const body = size?.length === 2 ? withoutPaleEdge(reply.body, size.map((n) => n * scale)) : reply.body;
    // Any browser asks each time, and is told in a few bytes when it has the picture.
    const headers = { ...reply.headers, etag: `"${createHash("sha256").update(body).digest("hex")}"`, "cache-control": "private, no-cache" };
    const drawn = { ...reply, body, headers }, { etag: _, ...untagged } = headers;
    try {
      if (isPlain(query)) {
        this.pictures.keep(project, name, scaleOf(query)!, seen, last ? drawn : { ...drawn, headers: untagged });
        this.tellReplaced();
        // A visitor's page begins with a preview and a small picture. Who edits a page close up asks for neither.
        if (page && this.pictures.needsSmall(project, name)) this.finished(project, name, SMALLEST, this.attempt("render", (engine) => engine.get("render", project, name, SMALLEST)).reply);
      }
    } catch (e) {
      if (e instanceof Away) throw e; // all of it is done again
      log("a picture could not be saved", { board: this.ctx.id.name, error: String(e) }, "error");
    }
    return drawn;
  }

  /**
   * A card at the scale asked for: in one go or, when there is no memory for that, in strips; when that does not work either, or it has
   * too many pixels, at the largest of SMALLER that does, and SCALE_HEADER says so. 422 when none does.
   * What worked is kept, and done first the next time: for a smaller scale Napkin's tag of the picture then tells whether the page is still the same.
   * A smaller one that came only because the page changed too often for strips is not: who asks next gets another try with them.
   */
  private async drawToFit(project: string, name: string, query: Record<string, string>, asked: number): Promise<{ reply: Reply; next: number } | null> {
    for (let n = 1; ; n++) {
      const drawn = await this.tryToFit(project, name, query, asked, n <= MOST_ANEW);
      if (drawn !== "changed") return drawn;
    }
  }
  private async tryToFit(project: string, name: string, query: Record<string, string>, asked: number, mayStrip: boolean): Promise<{ reply: Reply; next: number } | "changed" | null> {
    const { kv } = this.ctx.storage, key = `fits:${createHash("sha256").update(JSON.stringify([project, name])).digest("hex")}`;
    const at = (scale: number): Attempt => {
      // The engine keeps pages and photos in memory. Nothing from before a change may get into a picture that is kept.
      if (this.openedAt !== this.files.changes) this.closeEngine();
      const tried = this.attempt("render", (engine) => engine.get("render", project, name, scale === asked ? query : { ...query, scale: String(scale) }));
      // A picture of too many pixels is refused before anything is drawn. A smaller one is what the page needs then too.
      return tooManyPixels(tried.reply) ? { ...tried, why: "memory" } : tried;
    };
    const note = (fits: Omit<Fits, "build">) => kv.put(key, { ...fits, build: BUILD } satisfies Fits);
    const finish = ({ reply, next }: Attempt, scale = asked, seen?: Seen) => ({ next, reply: this.finished(project, name, query, scale === asked ? reply : { ...reply, headers: { ...reply.headers, [SCALE_HEADER]: String(scale) } }, seen, mayStrip || scale === asked) });
    // Trying again is of no use before the page is another one, and the status says so.
    const never = ({ reply, next }: Attempt) => ({ next, reply: { ...reply, status: 422 } });
    // The size of the card counts too.
    const pageOf = ({ reply }: Attempt) => { const revision = revisionOf(reply); return revision && revision + this.pictures.shows(project, name); };
    const now = () => {
      const [file] = this.pictures.page(project, name), entry = file === undefined ? undefined : this.files.find(file).entry;
      return { looks: this.pictures.looks(project)[name] ?? 0, page: entry ? `${entry.id} ${entry.changed} ${entry.size}` : "" };
    };
    let scales = [asked, ...SMALLER.filter((s) => s < asked)], known = kv.get<Fits>(key), inStrips = false, wereEnded = false, whole: Attempt | null = null;
    const before = known, [, size] = this.pictures.page(project, name), isTooLarge = (scale: number) => size?.length === 2 && size[0]! * size[1]! * Math.fround(scale) ** 2 > MOST_PIXELS;
    if (known?.build !== BUILD) known = undefined;
    if (known?.strips !== undefined) {
      const { looks, page } = now(), isSame = known.strips.looks === looks && known.strips.page === page;
      wereEnded = isSame && known.strips.begun === true;
      if (isSame && known.scale <= asked && mayStrip) {
        inStrips = true;
        if (asked <= known.strips.asked) scales = scales.filter((s) => s <= known!.scale);
      }
      known = undefined;
    }
    if (known && known.scale < asked) {
      // Nobody has seen a picture at that scale yet. If the request is ended in the middle, for its time, the next one goes on below it.
      const unknown = known.revision === null;
      if (unknown) {
        note({ scale: SMALLER.find((s) => s < known.scale) ?? known.scale, revision: null });
        await this.ctx.storage.sync();
        if (this.deleted) return null;
      }
      let tried: Attempt;
      try {
        tried = at(known.scale);
      } catch (e) {
        if (e instanceof Away) kv.put(key, known); // all of it is done again, and this scale has not failed
        throw e;
      }
      const revision = pageOf(tried);
      if (unknown) note({ scale: known.scale, revision: null });
      if (tried.why) {
        if (tried.why !== "memory") return tried.why === "other" ? finish(tried) : never(tried);
        // The page may be another one by now, for which strips will do.
        scales = SMALLER.filter((s) => s <= known.scale);
        inStrips = true;
        whole = tried;
      } else {
        if (revision !== null && (known.revision ?? revision) === revision) {
          if (known.revision === null) note({ scale: known.scale, revision });
          return finish(tried, known.scale);
        }
        kv.delete(key); // the page has changed, or the card is gone
        if (revision === null) return finish(tried);
      }
    }
    for (const [i, scale] of scales.entries()) {
      const start = Date.now(), tried = inStrips && i === 0 && !isTooLarge(scale) ? null : at(scale), mayBeStrips = mayStrip && !(tried && tooManyPixels(tried.reply));
      // When the page changed too often for strips, nothing is wrong with the scale: who asks next begins with it.
      const goOn = () => mayStrip && note({ scale: scales[i + 1] ?? scale, revision: scales[i + 1] === undefined ? "" : null });
      if (tried && tried.why !== "memory") {
        const revision = pageOf(tried);
        if (!mayStrip) kv.delete(key);
        else if (scale < asked && revision !== null) note({ scale, revision });
        return tried.why === "depth" ? never(tried) : finish(tried, scale);
      }
      // Before the next try, so that a restart in the middle goes on from there.
      if (mayBeStrips && !wereEnded) note({ scale, revision: null, strips: { ...now(), asked, begun: true } });
      else goOn();
      await pause(start);
      if (this.deleted) return null;
      if (mayBeStrips) {
        const strips = await this.inStrips(project, name, scale).catch((e: unknown) => {
          if (e instanceof Away) before ? kv.put(key, before) : kv.delete(key); // all of it is done again, and no scale has failed
          throw e;
        });
        if (this.deleted) return null;
        if (strips === "changed") {
          kv.delete(key);
          return "changed";
        }
        if (strips && !("slow" in strips)) {
          const done = finish(strips, scale, strips.seen);
          note({ scale, revision: null, strips: { ...now(), asked } });
          return done;
        }
        // The time goes with the pixels, also in one go.
        while (strips && i + 2 < scales.length && strips.slow * (scales[i + 1]! / scale) ** 2 > Board.stripsMs) scales.splice(i + 1, 1);
        goOn();
      }
      if (scales[i + 1] !== undefined) continue;
      const last = tried ?? whole ?? at(scale);
      if (!mayStrip) kv.delete(key);
      return last.why && mayStrip ? never(last) : finish(last, scale);
    }
    throw new Error("no scale to draw at");
  }

  /**
   * A card's page, or a part of it in px, drawn as src/strips.ts says. Null when a small strip is too much as well, or when the page would
   * look different so; `slow`, in ms, when it would take longer than `stripsMs`; "changed" when it did meanwhile, as others have their turn between two strips. Also null when the board was deleted.
   */
  private async inStrips(project: string, card: string, scale: number, part?: { x: number; y: number; w: number; h: number }): Promise<(Attempt & { seen: Seen; width: number; height: number }) | { slow: number } | "changed" | null> {
    const shows = this.pictures.shows(project, card), [htmlPath, size] = JSON.parse(shows || "[]") as [string?, number[]?];
    if (!htmlPath || size?.length !== 2) return null;
    const { path, entry } = this.files.find(htmlPath);
    if (entry?.kind !== FILE || !/\.html?$/i.test(path)) return null;
    const [width, height] = (part ? [part.w * scale, part.h * scale].map(Math.round) : size.map((n) => Math.floor(n * scale))).map((n) => Math.max(1, n)) as [number, number];
    const left = (part?.x ?? 0) * scale, above = (part?.y ?? 0) * scale, frame = this.frameFor(project, path);
    // All that the strips so far were made of, as it was then. A name that nothing was at counts too.
    const used = new Map<string, string>(), seen = new Seen();
    const stamp = (file: string) => { const entry = this.files.entry(file); return entry ? `${entry.id} ${entry.changed} ${entry.size}` : ""; };
    const isSame = () => this.pictures.shows(project, card) === shows && [...used].every(([file, was]) => stamp(file) === was);
    const draw = (html: Uint8Array, w: number, h: number) => {
      if (this.openedAt !== this.files.changes) this.closeEngine();
      return this.attempt("render", (engine) => {
        const reply = this.files.with(frame, html, () => engine.render(frame, w, h, 1)), looked = [...this.files.looked];
        seen.note(new Set([path, ...looked]));
        for (const file of looked) if (!used.has(file)) used.set(file, stamp(file));
        return reply;
      });
    };
    // What a new engine looks up is all that the page uses. One that knows the page keeps some of it in memory.
    this.closeEngine();
    this.stripping = true;
    let joined = new Joined(width, height);
    // `more` is null while only one line is drawn, to learn what the page uses.
    let next = 0, more: number | null = null, many = linesOf(width), strips = 0, took = 0, useful = 0;
    try {
      for (let at = 0; at < height; ) {
        const start = Date.now(), before = at;
        const strip = more === null ? stripAt(0, 1, 0, height) : stripAt(at, many, more, height), tried = draw(frameOf(path, size, scale, left, above + strip.top), width, strip.height), reach = tried.reply.reach ?? 0;
        if (tried.why === "memory" && more !== null && many > LEAST_LINES) {
          many = Math.max(LEAST_LINES, many >> 1);
        } else if (tried.why || tried.reply.status !== 200) {
          return null;
        } else if (more === null) {
          more = EDGE;
          const glass = [...used.keys()].map((file) => this.files.entry(file)).some((entry) => entry?.kind === FILE && isGlass(entry.path, () => this.files.read(entry)));
          if (glass && this.looksOtherInFrame(path, size, (html, w, h) => { const { reply } = draw(html, w, h); return reply.status === 200 ? reply.body : null; })) return null;
        } else if (reach > more && strip.height < height) {
          more = reach;
          if (at > 0) {
            // A shadow that this strip shows may fall on those above it, which did not know of it.
            joined.stop();
            joined = new Joined(width, height);
            at = strips = useful = 0;
          }
        } else {
          next = tried.next;
          strips++;
          await joined.add(tried.reply.body, strip);
          at += strip.to - strip.from;
        }
        const ms = await pause(start);
        took += ms;
        if (at > before) useful += ms;
        // What takes too long would be ended halfway, and begun anew for who asks next. One strip alone says little about the others.
        const slow = took + (at > 0 ? (useful / at) * (height - at) : 0);
        if (at < height && took > Board.stripsMs / 4 && slow > Board.stripsMs) {
          log("too slow in strips", { board: this.ctx.id.name, card, scale, ms: Math.round(slow), lines: at, of: height });
          return { slow };
        }
        if (this.deleted) return null;
        if (!isSame()) return "changed";
      }
      const body = await joined.png();
      if (this.deleted) return null;
      if (!isSame()) return "changed";
      log("drawn in strips", { board: this.ctx.id.name, card, scale, strips, around: more, ms: took });
      const revision = createHash("sha256").update(this.files.read(this.files.file(path))).digest("hex");
      return { next, seen, width, height, reply: { status: 200, headers: { "content-type": "image/png", "x-content-type-options": "nosniff", etag: `"${revision}-0"` }, body } };
    } finally {
      this.stripping = false;
      joined.stop();
    }
  }

  /** Napkin lets a page show what is in the folder of its board, or else in its own. A frame around it gets the same by where it is. */
  private frameFor(project: string, path: string): string {
    const own = this.fileOf(project, "");
    return `${path.startsWith(own) ? own : path.slice(0, path.lastIndexOf("/") + 1)}.tile.html`;
  }
  /**
   * Whether a page would look different in a frame, by a small picture of both. Glass does not see the white behind a page there, so without
   * a ground of its own such a page is another one.
   */
  private looksOtherInFrame(path: string, size: number[], draw: (html: Uint8Array, w: number, h: number) => Uint8Array | null): boolean {
    // Napkin draws nothing smaller than LEAST_SHOT_SCALE.
    const small = Math.min(1, Math.max(LEAST_SHOT_SCALE, 256 / Math.max(...size))), [w, h] = size.map((n) => Math.max(1, Math.floor(n * small))) as [number, number];
    const framed = draw(frameOf(path, size, small, 0, 0), w, h), { reply } = this.attempt("render", (engine) => engine.render(path, size[0]!, size[1]!, small));
    return !framed || reply.status !== 200 || differ(reply.body, framed, 4);
  }

  /** One tile of a card's page: `src/tiles.ts`. 413 when that is too much at this scale, and 429 for a visitor who has to wait. */
  private async drawTile(project: string, card: string, query: Record<string, string>, visitor: boolean): Promise<Response> {
    // Asked again when it is drawn: the page may have changed while others had their turn.
    const look = () => {
      const [path, size] = this.pictures.page(project, card);
      const tile = size?.length === 2 ? tileOf(query, size) : null, version = this.pictures.version(project, card);
      const etag = version && tile && `"${version}-${tile.scale}-${tile.x}-${tile.y}"`;
      return { path, size, tile, version, headers: { "content-type": "image/png", "x-content-type-options": "nosniff", ...(etag ? { etag, "cache-control": "private, no-cache" } : { "cache-control": "no-store" }) } as Record<string, string> };
    };
    const now = look();
    if (now.path === undefined) return failure(404, "No such artboard");
    if (!now.tile) return failure(400, "tile is X,Y, inside the page, and its scale 2, 4 or 8");
    if (isKnown(query.ifNoneMatch, now.headers)) return unchanged(now.headers);
    // Without a saved picture any change may be one of this page.
    const knownOf = ({ version }: typeof now) => this.tiles.of(`${project}/${card}`, version ?? `${this.files.changes}`);
    const heavy = (it: typeof now) => it.tile!.scale > knownOf(it).most;
    if (heavy(now)) return tooHeavy();
    return this.tiles.inTurn(visitor, () => {
      if (this.deleted) return wasDeleted();
      const now = look(), { path, size, tile, headers } = now;
      if (path === undefined || !tile) return failure(404, "The page changed");
      if (heavy(now)) return tooHeavy();
      const known = knownOf(now);
      const body = this.tileOfPage(project, path, size!, tile, known);
      if (body) return new Response(body as BodyInit, { headers });
      known.most = Math.min(known.most, tile.scale / 2);
      return tooHeavy();
    });
  }

  /** Null when there is no memory for it, or when it would not look as in the whole picture. */
  private tileOfPage(project: string, htmlPath: string, size: number[], { scale, x, y, width, height }: Tile, known: Known): Uint8Array | null {
    const { path, entry } = this.files.find(htmlPath);
    if (!entry) return null;
    const frame = this.frameFor(project, path);
    let glass = false;
    const draw = (html: Uint8Array, w: number, h: number) => {
      const { reply } = this.attempt("render", (engine) => {
        const reply = this.files.with(frame, html, () => engine.render(frame, w, h, 1));
        // Everything the page uses was looked up just now.
        if (known.around === null) glass = [...this.files.looked].some((file) => {
          const entry = this.files.entry(file); // a page may name what is not there
          return entry?.kind === FILE && isGlass(file, () => this.files.read(entry));
        });
        return reply;
      });
      return reply.status === 200 ? reply.body : null;
    };
    const tile = (around: number) => {
      const body = draw(frameOf(path, size, scale, x * TILE - around, y * TILE - around), width + 2 * around, height + 2 * around);
      return body && around > 0 ? partOf(body, around, around, width, height) : body;
    };
    if (known.around !== null) return tile(known.around);
    const body = tile(0);
    if (!body || !glass) {
      if (body) known.around = 0;
      return body;
    }
    if (this.looksOtherInFrame(path, size, draw)) { // it stays as its whole picture has it
      known.most = 0;
      return null;
    }
    known.around = AROUND_GLASS; // only now: a picture that is still in the bucket ends this in the middle, and then all of it is asked again
    return tile(AROUND_GLASS);
  }

  /**
   * A picture for a visitor, who gets artboards and picture cards only; null for anything else. Which cards those are is kept
   * until something but looking happens, as a page asks for hundreds of pictures at once.
   */
  async drawShown(project: string, card: string, query: Record<string, string>, failed?: Failed): Promise<Drawn | null> {
    const draw = () => (query.tile === undefined || this.deleted ? this.draw("render", project, card, query, failed) : this.withImages(() => this.drawTile(project, card, query, true), (response) => response));
    // Saved are only artboards and picture cards, and only while they are on the board.
    if (!this.deleted && this.savedFor(project, card, query)) return draw();
    if (this.shown?.project !== project) {
      const { changes } = this, { response } = await this.run({ op: "board.get", project, agent: null, id: null }, new Uint8Array(0));
      if (response.status !== 200) return response.status >= 500 ? response : null; // it could not be read now: that says nothing of the card
      const { cards } = (await response.json()) as { cards?: { id: string; kind: string }[] };
      const shown = { project, ids: new Set((cards ?? []).filter((c) => c.kind === "artboard" || c.kind === "image").map((c) => c.id)) };
      if (this.changes === changes) this.shown = shown;
      if (!shown.ids.has(card)) return null;
    } else if (!this.shown.ids.has(card)) return null;
    return draw();
  }

  /** `file.write` without a detour through JSON. */
  async upload(project: string, path: string, bytes: Uint8Array): Promise<Response> {
    return this.withImages(() => this.uploadNow(project, path, bytes), (response) => response);
  }
  private async uploadNow(project: string, path: string, bytes: Uint8Array): Promise<Response> {
    if (this.deleted) return wasDeleted();
    return this.answer("upload", (engine) => {
      const file = this.fileOf(project, path);
      try {
        this.files.makeDir(file.slice(0, file.lastIndexOf("/")), Date.now());
        this.files.write(file, bytes, Date.now());
      } catch (e) {
        if (e instanceof FileError) return said(400, { error: `Cannot write ${path}` });
        throw e;
      }
      engine.filesChanged([file]);
      return said(200, { bytes: bytes.length, path, revision: createHash("sha256").update(bytes).digest("hex") });
    });
  }

  /** Takes an agent, and what it claimed, off the board it goes away from. */
  async leave(agent: string): Promise<void> {
    if (this.deleted) return;
    this.movers.clear();
    await this.answer("leave", (engine) => (engine.leave(PROJECT, agent), said(200, {})));
  }

  /** The socket of a page's event stream or of an agent's wait. `?project=`, `since=`, `bell=1`. */
  override async fetch(request: Request): Promise<Response> {
    if (this.deleted) return wasDeleted();
    if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
    const query = new URL(request.url).searchParams;
    const project = query.get("project") || PROJECT, bell = query.has("bell");
    const share = query.get("share");
    if (share !== null && this.ctx.getWebSockets(`share:${share}`).length >= MAX_SHARE_STREAMS) return new Response(null, { status: 429 });
    const { reply, next } = this.attempt("events", (engine) => engine.events(project, query.has("since") ? Number(query.get("since")) : -1));
    if (reply.status !== 200) return toResponse(reply);
    // No `await` between the look and the socket: an event in between would be lost.
    const { seq, events } = JSON.parse(textOf(reply.body)) as Events;
    // The events that a page missed do not name every picture that was outdated meanwhile.
    if (!bell && this.pictures.hasLooks) events.push(...boardUnlessIn(events, () => this.attempt("events", (engine) => engine.events(project, -1)).reply));
    const { 0: theirs, 1: ours } = new WebSocketPair();
    this.ctx.acceptWebSocket(ours, share === null ? undefined : [`share:${share}`]);
    ours.serializeAttachment({ project, seq, bell } satisfies Listener);
    if (!bell && events.length > 0) ours.send(JSON.stringify(this.withLooks(project, events)));
    await this.wakeAt(next);
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /** Claims that ran out, agents that left, answers nobody will ask for again. */
  override async alarm() {
    this.alarmAt = null;
    if (this.deleted) return;
    // `operate` says when to try again.
    await Promise.all([
      this.pictures.sweep().catch((e: unknown) => log("pictures could not be deleted from the bucket yet", { board: this.ctx.id.name, error: String(e) }, "error")),
      this.images.work(),
    ]);
    if (this.deleted) return;
    const { result, next } = this.operate(() => this.forgetReplies(Date.now()));
    await this.wakeAt(soonest(next, result));
  }

  /** Ends the streams of one withdrawn link, and only those. */
  async closeShare(id: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets(`share:${id}`)) socket.close(SHARE_GONE, "this link was withdrawn");
  }

  /** For good. The index has taken the board off its list already, so nobody new comes. Pictures and images first: only the storage knows their keys. Only an empty table stays, for who comes late. */
  async destroy() {
    this.deleted = true;
    // Before the first `await`: when the bucket fails and this object restarts, `migrate` has to know.
    this.ctx.storage.sql.exec(GONE);
    this.closeEngine();
    for (const socket of this.ctx.getWebSockets()) socket.close(DELETED, "deleted");
    await this.ctx.storage.deleteAlarm();
    await Promise.all([this.pictures.clear(), this.images.clear()]);
    await this.ctx.storage.deleteAll();
    this.ctx.storage.sql.exec(GONE);
  }

  /** One step of the owner's commands for uploaded images, `walk` in src/images.ts: a refusal is a value, for its status to reach the owner. */
  async walkImages(what: "copy" | "back", after: number): Promise<Walked | { status: number; error: string }> {
    if (this.deleted) return { status: 410, error: "This board was deleted" };
    if (what === "back" && this.images.leave) return { status: 409, error: "Set IMAGES_LEAVE_SQLITE to \"no\" and deploy first, or the images would leave SQLite again" };
    try {
      return await this.images.walk(what, after);
    } catch (e) {
      return { status: 503, error: `The storage for images (R2) failed: ${e instanceof NoImage ? `${e.cause}, for ${e.image}` : e}` };
    } finally {
      if (!this.deleted) await this.wakeAt(this.images.workAt());
    }
  }

  // ----- one operation --------------------------------------------------------------------

  /** Does `work` again as long as it needs images whose bytes are only in the bucket; until then nothing of it is written. */
  private async withImages<T>(work: () => Promise<T>, refused: (response: Response) => T): Promise<T> {
    const held: number[] = [];
    try {
      for (let n = 0; ; n++) {
        try {
          return await work();
        } catch (e) {
          if (!(e instanceof Away) || n === MOST_LOADS) throw e;
          this.images.hold(e.files);
          held.push(...e.files);
          await this.images.load(e.files);
        }
      }
    } catch (e) {
      if (!(e instanceof NoImage)) throw e;
      return refused(this.deleted ? wasDeleted() : failure(503, e.message));
    } finally {
      if (held.length > 0) {
        this.images.release(held);
        if (!this.deleted) await this.wakeAt(this.images.workAt());
      }
    }
  }

  /** `instead` may have a better answer than what came of it. */
  private async answer(what: string, work: (engine: Engine) => Reply, fetched?: Fetched, instead?: (tried: Attempt) => Promise<Attempt | null>): Promise<Response> {
    const tried = this.attempt(what, work, fetched), { reply, next } = (tried.why && (await instead?.(tried))) || tried;
    if (this.deleted) return wasDeleted();
    await this.wakeAt(next);
    return toResponse(reply);
  }

  /** `operate`, with an answer for the caller when it had to be rolled back. */
  private attempt(what: string, work: (engine: Engine) => Reply, fetched?: Fetched): Attempt {
    if (!LOOKS.has(what)) {
      this.shown = null;
      this.changes++;
    }
    // Napkin does not know every file that a page it has in memory lacked. The cards are none, and it reads them at each call.
    if (SHOWS.has(what) && this.shownAt !== this.files.shownChanges) this.closeEngine();
    const used = this.engine !== null, go = () => this.operate(work, fetched, /^(agent|selection)\./.test(what), what);
    try {
      let done: ReturnType<typeof go>;
      try {
        done = go();
      } catch (e) {
        // What earlier calls had left in the instance may have taken the room, or the boxes. Nothing was written, so once more in a new one.
        if (!(used && e instanceof Stopped && (e.why === "memory" || e.why === "boxes"))) throw e;
        done = go();
      }
      return { reply: done.result, next: done.next };
    } catch (e) {
      if (e instanceof Away) throw e;
      if (e instanceof TooMuch) return { reply: said(413, { error: e.message }), next: 0 };
      log("an operation stopped and was rolled back", { board: this.ctx.id.name, what, error: String(e) }, "error");
      const why = e instanceof Stopped ? e.why : undefined;
      if (why === "boxes") return { reply: said(413, { error: "This needs too many pages and photos at once. Take fewer cards, or put them into several projects" }), next: 0, why };
      return { reply: said(500, { error: `Tissue stopped during ${what}. ${e instanceof Stopped ? reasonOf(what, e) : ""}Nothing was changed.` }), next: 0, why };
    }
  }

  /**
   * One transaction around one call. Napkin's own refusals commit, as they do natively; an exception leaves nothing written,
   * and takes the instance with it, as its memory still has what was rolled back. Only after the commit do events go out.
   */
  private operate<T>(work: (engine: Engine) => T, fetched?: Fetched, notes = false, what = ""): { result: T; next: number } {
    const now = Date.now(), { looked, away } = this.files, before = this.pictures.outdated;
    let done: { result: T; next: number; hub: string; later: boolean };
    try {
      done = this.ctx.storage.transactionSync(() => {
        this.files.begin();
        if (!this.engine) {
          this.engine = this.open();
          this.openedAt = this.files.changes;
          this.shownAt = this.files.shownChanges;
          this.seen = new Seen();
        }
        const { engine } = this;
        engine.begin(now, fetched);
        looked.clear();
        const result = work(engine);
        if (away.size > 0) throw new Away([...away]);
        this.seen.note(looked);
        engine.checkBoxes();
        const next = engine.maintain();
        this.files.settle();
        const hub = engine.dump();
        // Only what makes it larger, or nobody could give up a claim.
        if (notes && hub.length > MAX_HUB && hub.length > ((this.moved ?? this.hub)?.length ?? 0)) {
          throw new TooMuch("The agents on this board keep too much in claims, notes and selections. Release claims (agent_release), or wait until some run out");
        }
        // What only looked leaves moves as they are.
        const later = what === MOVE ? hub !== this.hub : what !== KEEP && hub === this.moved;
        if (later) {
          if (this.moved === null) this.ctx.storage.kv.put(MOVED, true);
        } else {
          if (hub !== this.hub) this.files.write(HUB, padded(hub), now);
          if (this.moved !== null) this.ctx.storage.kv.delete(MOVED);
        }
        this.pictures.settle();
        this.images.touch(looked);
        return { result, next: soonest(soonest(next, this.pictures.sweepAt()), this.images.workAt()), hub, later };
      });
    } catch (e) {
      const page = this.engine?.page, why = this.engine?.whyStopped(e);
      this.closeEngine();
      this.files.forget();
      this.pictures.forget();
      // It may have failed only because of them.
      if (away.size > 0) throw new Away([...away]);
      throw why ? new Stopped(why, page?.slice(page.lastIndexOf("/") + 1) ?? null, e) : e;
    }
    if (!done.later) {
      this.hub = done.hub;
      this.moved = null;
    } else {
      if (!this.keepsMoves) setTimeout(() => this.keepMoves(), MOVES_FOR_MS);
      this.keepsMoves = true;
      this.moved = done.hub;
    }
    const { outdated } = this.pictures, more = outdated !== before || (outdated !== this.toldOutdated && now >= this.tellAfter);
    if (more) {
      this.toldOutdated = outdated;
      this.tellAfter = now + TELL_MS;
      clearTimeout(this.telling);
      this.telling = undefined;
    }
    this.tell(more);
    if (this.engine?.isLarge) this.closeEngine();
    this.images.start();
    return done;
  }

  /** After a picture was kept: when it took the place of what another build drew, the pages are to ask again. */
  private tellReplaced() {
    if (this.telling !== undefined || this.deleted || this.pictures.outdated === this.toldOutdated || this.ctx.getWebSockets().length === 0) return;
    const wait = this.tellAfter - Date.now(), tell = () => void this.attempt("events", () => said(200, {}));
    if (wait <= 0) return tell();
    this.telling = setTimeout(() => {
      this.telling = undefined;
      this.tellAfter = 0;
      if (!this.deleted) tell();
    }, Math.min(wait, TELL_MS));
  }

  /** Stores where the cursors are, unless that has happened with something else. */
  private keepMoves() {
    this.keepsMoves = false;
    if (this.moved !== null && !this.deleted) this.attempt(KEEP, () => said(200, {}));
  }

  private closeEngine() {
    this.engine?.close();
    this.engine = null;
    opened.delete(this.self);
  }

  /**
   * Whether this is the only board with an engine here. Only then may it sit in a large memory from an instance before, with little use for it:
   * two boards that each keep one have more than the isolate may. Whoever sat in one makes room now, and next gets a small one.
   * A board gives up its engine for strips as well. So of several that draw in strips at once only one has an engine, all in the same memory.
   */
  private isAlone(): boolean {
    let alone = true;
    for (const other of opened) {
      const board = other.deref();
      if (!board) opened.delete(other);
      if (board?.engine?.hasLargeMemory || board?.forStrips) board.closeEngine();
      if (board && (board.engine || !this.stripping)) alone = false;
    }
    return alone;
  }

  private open(): Engine {
    const spare = this.isAlone() ? Infinity : this.stripping ? LARGE_BYTES : SMALL_BYTES;
    opened.add(this.self);
    this.forStrips = this.stripping;
    const folder = folderOf(this.ctx.id.name!);
    this.files.makeDir(folder, Date.now());
    const saved = this.files.find(HUB).entry;
    this.hub = saved ? textOf(this.files.read(saved)).trimEnd() : null;
    const { kv } = this.ctx.storage;
    if (this.moved === null && kv.get(MOVED)) {
      // This object was restarted before the last moves were stored. Pages have seen their events, so their numbers must not come again.
      if (this.hub) this.files.write(HUB, padded((this.hub = furtherOn(this.hub))), Date.now());
      kv.delete(MOVED);
    }
    const hub = this.moved ?? this.hub;
    const config = { dataDir: `${folder}/.canvas-data`, workspaceDir: folder, project: PROJECT };
    try {
      if ((hub?.length ?? 0) > HOPELESS_HUB) throw new Error(`the saved hub has ${hub!.length} characters`);
      return new Engine(this.files, { ...config, hub }, spare);
    } catch (e) {
      if (!hub) throw e;
      // The cards are worth more than who was here: without a hub that fits nobody would ever get to them.
      log("claims, presence and events were dropped: the board did not open with them", { board: this.ctx.id.name, error: String(e) }, "error");
      return new Engine(this.files, { ...config, hub: emptied(hub) }, spare);
    }
  }

  /** A page asks for a picture again when the card's number changes. Only where there is one: all else is as Napkin says it. */
  private withLooks(project: string, events: BoardEvent[]): BoardEvent[] {
    const looks = this.pictures.looks(project);
    if (Object.keys(looks).length === 0) return events;
    return events.map((event) => {
      const data = event.data as { card_id?: string };
      if (event.type === "board") return { ...event, data: { ...data, looks } };
      return event.type === "artboard_reloaded" && looks[data.card_id!] ? { ...event, data: { ...data, look: looks[data.card_id!] } } : event;
    });
  }

  /**
   * Sends every socket what is new to it. A failure here is no failure of the operation: the pages connect again. With `outdated`
   * the board is sent even when Napkin has no event for that, as it does not know every way in which a page uses a file.
   */
  private tell(outdated: boolean) {
    const listeners = this.ctx.getWebSockets().map((socket) => ({ socket, at: socket.deserializeAttachment() as Listener | null }));
    try {
      for (const [project, group] of Map.groupBy(listeners.filter((l) => l.at), (l) => l.at!.project)) {
        const reply = this.engine!.events(project, Math.min(...group.map((l) => l.at!.seq)));
        if (reply.status !== 200) throw new Error(textOf(reply.body));
        const said = JSON.parse(textOf(reply.body)) as Events, { seq, snapshot } = said, events = this.withLooks(project, said.events);
        const more = outdated ? this.withLooks(project, boardUnlessIn(events, () => this.engine!.events(project, -1))) : [];
        // Most have seen the same: their text is made once.
        const texts = new Map<string, string>();
        for (const { socket, at } of group) {
          const fresh = snapshot ? (seq === at!.seq ? [] : events) : [...events.filter((e) => e.seq > at!.seq), ...more];
          if (fresh.length === 0) continue;
          try {
            const same = `${at!.bell} ${snapshot || at!.seq}`;
            let text = texts.get(same);
            if (text === undefined) texts.set(same, (text = JSON.stringify(at!.bell ? fresh.map(({ seq, type }) => ({ seq, type })) : fresh)));
            socket.send(text);
            socket.serializeAttachment({ ...at!, seq } satisfies Listener);
          } catch {
            socket.close(1011, "connect again"); // only this one
          }
        }
      }
    } catch (e) {
      log("events could not be sent", { board: this.ctx.id.name, error: String(e) }, "error");
      this.closeEngine();
      for (const { socket } of listeners) socket.close(1011, "connect again");
    }
  }

  /** The one alarm. An early one is left alone, so that an agent at work does not write it at every call: it finds nothing and sets the next. */
  private async wakeAt(next: number) {
    const at = Math.max(next, Date.now() + 1000);
    if (next === 0 || this.deleted || (this.alarmAt !== null && this.alarmAt <= at)) return;
    this.alarmAt = at;
    try {
      await this.ctx.storage.setAlarm(at);
    } catch (e) {
      if (this.alarmAt === at) this.alarmAt = null; // or no later call would set one
      throw e;
    }
  }

  // ----- repeated requests ----------------------------------------------------------------

  private keepReply(id: string, of: string, { status, headers, body }: Reply) {
    const now = Date.now();
    if (body.length <= MAX_KV_REPLY) return this.ctx.storage.kv.put(replyKey(now, id), { of, status, headers, body: body.slice() } satisfies KeptReply);
    // The first line says what was asked and how it went, the rest is the body.
    const head = new TextEncoder().encode(`${JSON.stringify({ of, status, headers })}\n`);
    const whole = new Uint8Array(head.length + body.length);
    whole.set(head);
    whole.set(body, head.length);
    this.files.write(`${REPLIES}/${id}`, whole, now);
  }
  private knownReply(id: string, of: string): Response | null {
    const { kv } = this.ctx.storage, now = Date.now();
    const kept = kv.get<KeptReply>(replyKey(now, id)) ?? kv.get<KeptReply>(replyKey(now - REPLIES_FOR_MS, id)) ?? this.replyInFile(`${REPLIES}/${id}`);
    if (!kept) return null;
    return kept.of === of ? toResponse(kept) : failure(409, "This Idempotency-Key belongs to another request");
  }
  private replyInFile(path: string): KeptReply | null {
    const { entry } = this.files.find(path);
    if (!entry) return null;
    const whole = this.files.read(entry), end = whole.indexOf(10);
    return { ...(JSON.parse(textOf(whole.subarray(0, end))) as Omit<KeptReply, "body">), body: whole.slice(end + 1) };
  }
  /** The last MOST_MOVERS, and none that says much: both names come from the caller, who may give another one each time. The moves of who is not here are stored at once. */
  private noteMover({ who, says }: { who: string; says: string }) {
    this.movers.delete(who);
    if (who.length + says.length > MOST_SAID) return;
    this.movers.set(who, { says, at: Date.now() });
    if (this.movers.size > MOST_MOVERS) this.movers.delete(this.movers.keys().next().value!);
  }
  /** Whether HUB lacks nothing but where the cursor is now. Whoever did not move for IDLE_MS may be off the board. */
  private onlyMoves({ who, says }: { who: string; says: string }): boolean {
    const last = this.movers.get(who);
    return last?.says === says && Date.now() - last.at < IDLE_MS;
  }

  /** Drops answers that are older than an hour, and none that is not; when to look again, 0 for never. */
  private forgetReplies(now: number): number {
    const { kv } = this.ctx.storage, all = this.files.list(REPLIES), old = all.filter((f) => f.changed + REPLIES_FOR_MS <= now);
    for (const { path } of old) this.files.remove(path);
    // One by one, as they are in memory while they are looked at.
    const first = (query: SyncKvListOptions) => { for (const [key] of kv.list({ prefix: "reply:", limit: 1, ...query })) return key; return null; };
    for (let key; (key = first({ end: replyKey(now - REPLIES_FOR_MS, "") })); ) kv.delete(key);
    return all.length > old.length || first({}) ? now + REPLIES_FOR_MS : 0;
  }
}

const GONE = "CREATE TABLE IF NOT EXISTS board_was_deleted (id INTEGER PRIMARY KEY)";
/** An `agent.cursor` that is only a move, and the storing of those. */
const MOVE = "a move", KEEP = "keep moves";
const MOST_MOVERS = 200, MOST_SAID = 4000;
/** Napkin's IDLE_AGENT_MS: so long after its last call an agent is taken off the board. */
const IDLE_MS = 10 * 60 * 1000;
/** What changes no card, so that `shown` stays. */
const LOOKS = new Set(["board.get", "events", "render", MOVE, KEEP]);
/** What draws or measures pages, but for the pictures of cards, which `drawToFit` looks after. */
const SHOWS = new Set(["artboard.shot", "artboard.inspect", "selection.get", "export.pdf", "export"]);
/** Who moves with this `agent.cursor`, on which project, and what it says besides where: the card, the status, a note. Null when it cannot be read. */
function moverOf({ project, agent }: Call, body: Uint8Array): { who: string; says: string } | null {
  try {
    const { x, y, ...says } = JSON.parse(textOf(body)) as Record<string, unknown>;
    return { who: JSON.stringify([project, agent, says.project, says.agent]), says: JSON.stringify(says) };
  } catch {
    return null;
  }
}
type LargeFile = { path: string; entry: Entry; asker: Uint8Array };

/** An answer; `why` when there is none from Napkin because it stopped. */
type Attempt = { reply: Reply; next: number; why?: Why };

/** A trap, why it was, and the page that was read last before it, if one was. */
class Stopped extends Error {
  constructor(readonly why: Why, readonly page: string | null, cause: unknown) {
    super(`${cause} (${why}${page ? `, after ${page}` : ""})`, { cause });
  }
}

/** For the caller: only what is known. A page that was read last need not be the one to blame. */
function reasonOf(what: string, { why, page }: Stopped): string {
  const reasons = {
    memory: `the drawing engine needed more than the ${MOST_MEMORY_MB} MB of memory it can have. ${ADVICE[what] ?? ""}`,
    depth: "too many elements are nested in one another. ",
    other: "the drawing engine failed there. ",
    boxes: "",
  };
  const reason = reasons[why];
  if (page) return `It had come to ${page}: ${reason}`;
  return why === "other" ? "" : `${reason[0]!.toUpperCase()}${reason.slice(1)}`;
}
/** What costs most, for who made the page. */
const LIGHTER = "What costs most are effects as large as the page: blur, backdrop-filter, and opacity or blend groups inside each other. To make it lighter, put the blur on a smaller element, use one glass layer instead of two, or a gradient instead of a blurred shape. ";
const PDF_ADVICE = `Fewer pages at once need less, unless that page is too much by itself. ${LIGHTER}`;
const ADVICE: Record<string, string> = {
  render: LIGHTER,
  "artboard.shot": "A smaller `scale` needs less, and so does one part of the page with `selector`. ",
  "selection.get": "A smaller `scale` needs less. ",
  "export.pdf": PDF_ADVICE,
  export: PDF_ADVICE,
};

/** The scale that Napkin will read in this query (`asked_scale` in its routes.blood), or null when that is for Napkin to refuse. */
function scaleOf({ scale }: Record<string, string>): number | null {
  if (scale === undefined) return 1;
  const n = scale.trim() === "" ? NaN : Number(scale);
  return Number.isFinite(n) ? Math.min(2, Math.max(0.25, n)) : null;
}
const isPlain = ({ scale }: Record<string, string>) => scale === undefined || /^\d{1,9}(\.\d{1,9})?$/.test(scale);
/** Napkin's own words, from engine/patches/05-server-one-thread.patch: a picture may have MAX_OUTPUT_PIXELS. */
const tooManyPixels = (reply: Reply) => reply.status === 400 && / million pixels is too large here/.test(textOf(reply.body));
/** The revision in the tag of a picture, `"REVISION-SCALE"`; null when it is no drawing of a page. */
const revisionOf = ({ status, headers }: Reply) => (status === 200 || status === 304 ? /^"(.+)-\d+"$/.exec(headers.etag ?? "")?.[1] ?? null : null);

/** Whether `known`, an `If-None-Match`, names the picture with these headers. */
const isKnown = (known: string | undefined, { etag }: Record<string, string>) =>
  known !== undefined && etag !== undefined && known.split(",").some((tag) => ["*", etag].includes(tag.trim().replace(/^W\//, "")));
function unchanged({ "content-type": _, ...headers }: Record<string, string>): Response {
  return new Response(null, { status: 304, headers });
}

/**
 * A hub as it is stored, with blanks at its end, which JSON allows: as long as its size stays the same, only its bytes are written and
 * not the row that says the size. One of a few KB gets up to 4 KB of them, a larger one up to an eighth.
 */
function padded(hub: string): Uint8Array {
  const bytes = new TextEncoder().encode(hub), step = Math.max(4096, 2 ** Math.floor(Math.log2(bytes.length / 8)));
  const out = new Uint8Array(Math.ceil(bytes.length / step) * step).fill(0x20);
  out.set(bytes);
  return out;
}

/** A saved hub without what was in it. The event numbers go on, so that open pages notice that they missed something. */
function emptied(hub: string): string | null {
  const none = { events: [], agents: [], claims: [], selection: { cardIds: [], updatedAtMs: 0 }, messages: [] };
  try {
    const { hubs } = JSON.parse(hub) as { hubs: { project: string; seq: number }[] };
    return JSON.stringify({ hubs: hubs.map(({ project, seq }) => ({ project, seq: seq + 1, lost: seq + 1, ...none })) });
  } catch {
    return null;
  }
}

/** A saved hub whose event numbers go on far behind all that can have been given out since: who missed events gets the board as it is. One that is damaged stays so, for `open` to replace. */
function furtherOn(saved: string): string {
  try {
    const all = JSON.parse(saved) as { hubs?: { seq: number; lost: number; events: unknown[] }[] };
    for (const hub of all.hubs ?? []) {
      hub.lost = hub.seq += 1_000_000;
      hub.events = [];
    }
    return JSON.stringify(all);
  } catch {
    return saved;
  }
}

/** The event with the board as it is now, which has the numbers of all cards (`withLooks`); none when `events` have one. `ask` gets the snapshot. */
function boardUnlessIn(events: BoardEvent[], ask: () => Reply): BoardEvent[] {
  if (events.some((e) => e.type === "board")) return [];
  const { status, body } = ask();
  return status === 200 ? (JSON.parse(textOf(body)) as Events).events.slice(0, 1) : [];
}

const said = (status: number, body: object): Reply => ({ status, headers: json, body: new TextEncoder().encode(JSON.stringify(body)) });

const wasDeleted = () => failure(410, "This board was deleted. Call boards_list to see which boards there are and board_use to go on on one of them.");

function toResponse({ status, headers, body }: Reply): Response {
  return new Response(status === 304 ? null : body, { status, headers });
}

/** Nothing may wait inside the object: the Worker waits, and asks again. A wrong `seconds` stays, for Napkin to refuse. */
function withoutWaiting(body: Uint8Array): Uint8Array {
  const text = textOf(body);
  try {
    const input: unknown = text.trim() === "" ? {} : JSON.parse(text);
    if (typeof input !== "object" || input === null || Array.isArray(input)) return body;
    const { seconds } = input as { seconds?: unknown };
    if (seconds !== undefined && seconds !== null && !(Number.isInteger(seconds) && (seconds as number) >= 0)) return body;
    return new TextEncoder().encode(JSON.stringify({ ...input, seconds: 0 }));
  } catch {
    return body;
  }
}
