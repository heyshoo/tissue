/**
 * What the app and the board Worker agree on. Types only: the app imports this file with `import type`.
 * The app has checked who asks and what they may do, from D1, for this very request. The board Worker keeps nothing of it.
 * Every method is reachable only through a service binding to the entrypoint `Boards`, never from the internet.
 * Changes are additive, and the board Worker is deployed first.
 */

export type Right = "view" | "edit";

/** One organization's boards. `id` names the index object and is never shown; `slug` is the organization in addresses. */
export type Space = { id: string; slug: string; right: Right };

export type Caller = {
  /** The person's id in the app. For an agent: the person it works for. */
  person: string;
  /** The person's short name, unique in the app, 1 to 10 of [a-z0-9]. An agent is shown as `Claude-<handle>`. */
  handle: string;
};

export type BoardInfo = { id: string; name: string };

/** A refusal is a value and not an exception, so that its status reaches the person. `error` is a text for people. */
export type Refused = { status: 400 | 404 | 409 | 410; error: string };

export interface BoardService {
  /**
   * The board's page and everything it asks for, also for a key that uploads files. The path of `request` has lost `base`
   * ("/b/<org>/<board>"): "/", "/app.js", "/api/…", "/render/…", "/media/…", "/files/…", "/export/…". Its origin is the public one.
   * `board` is an id, never a name. A board of another organization answers 410.
   */
  page(input: { caller: Caller; space: Space; board: string; base: string }, request: Request): Promise<Response>;

  /**
   * One MCP request. `spaces` are the organizations where this person's agents may work, each with the narrower of role and scope;
   * it may be empty. A board's address, as agents are told it, is `<origin of request>/b/<slug>/<board id>`.
   */
  mcp(input: { caller: Caller; spaces: Space[] }, request: Request): Promise<Response>;

  // For the app's own screens. The app has checked that the person is a member, or an owner or admin where that is needed.
  // `board` is an id.
  listBoards(space: string): Promise<BoardInfo[]>;
  createBoard(space: string, name: string): Promise<BoardInfo | Refused>;
  renameBoard(space: string, board: string, name: string): Promise<BoardInfo | Refused>;
  /** Also when it is deleted already. */
  deleteBoard(space: string, board: string): Promise<{ deleted: string } | Refused>;

  /** Ends all open streams and waits of a person in these spaces. Who may still come connects again. May be repeated. */
  drop(spaces: string[], person: string): Promise<void>;
  /** Deletes every board of a space, for good. May be repeated. Throws for every id that is not a UUID, so also for "index". */
  deleteSpace(space: string): Promise<void>;
}
