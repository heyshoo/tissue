# Between wasm and its host

One wasm instance serves one board (one Durable Object). Every call is synchronous. Memory is a cache: the host may drop the
instance at any time and `nw_open` must bring back the same board from the files and the saved hub. Texts are UTF-8 (pointer,
length). After a trap, or an exception from an import, the host throws the instance away and never calls it again.

## Exports

| Export | Does |
|---|---|
| `nw_open(config)` -> 1 or 0 | Config JSON `{dataDir, workspaceDir, project, hub}`; `hub` is the text `nw_dump` gave last, or null. Keeps the AppState in a box (`std.hot.try_box_new`, `try_box_take`/`box_put`) |
| `nw_handle(op, caller, body)` | One operation through `AppState.run`. `caller` JSON `{project, agent, board, unreadableAgent, again}`; `again` (optional) is true when the host repeats a `*.wait` for a caller still waiting, so that the agent's status is not announced twice. Answers through `nw_reply` with the same status and JSON as `routes.blood`. Never waits: the host sets `seconds` to 0 |
| `nw_get(kind, project, name, query)` | `render`, `media`, `export`: what `routes.blood` answers to these GETs, headers included. `query` is JSON of the query string plus `ifNoneMatch` |
| `nw_events(project, since)` | JSON `{seq, events:[{seq,type,data}], snapshot}`. `since` -1, or older than what is kept, gives the snapshot `routes.blood` starts a stream with. Through `nw_reply` |
| `nw_dump()` | The whole hub as JSON: event numbers, kept events, presence, claims, selection, messages. Same text when nothing changed. Of events and messages it keeps 2 MB for all projects together: above that it first drops the older half of the largest project's, also from memory, and who asks for them gets the snapshot. A project where nothing ever happened is left out. Through `nw_reply` |
| `nw_maintain()` -> f64 | Drops what has expired; answers the time in ms of the next expiry, 0 for none (-1: no board is open). Safe to call twice |
| `nw_leave(project, agent)` | Takes the agent, and what it claimed, off the project, as `board.use` does on the board it leaves. 1, or 0 when no board is open |
| `nw_files_changed(paths)` | JSON list of files written from outside an operation (an upload): cards and reloads follow. 1, or 0 when it could not |
| `nw_render(path, width, height, scale)` | As in stage 1. The Worker draws tiles with it (`src/tiles.ts`): the path is a page that is there only for that call. Answers through `nw_answer(width, height, png, reach)`; `reach` is how many pixels beyond the picture count for what is on it, as blurs read them: a strip is drawn again with that much around it (`src/strips.ts`) |
| `nw_uncached_bytes()` -> f64 | Bytes of local font files opened after the 16 MB font cache filled. The host restarts an instance between calls above 64 MB of memory or when this value is above 16 MB |
| `nw_boxes_made()` -> u32 | How many `std.hot` boxes the instance has made, 1024 when there is room for no more. In wasm the place of a freed box is never used again, and each picture takes one or more. The host restarts an instance between calls above 400, and rolls back a call that ends at 1024: pictures may be missing from its answer. It does that call once more in a new instance |

## Imports (all answer at once; errors are minus the Linux number, never an exception)

Files as in `host.blood`, plus `nw_fs_write(path, bytes)`, `nw_fs_mkdir(path)` (with parents), `nw_fs_remove(path)`,
`nw_fs_rename(from, to)`. `nw_now_ms()` -> f64, the same value during one call, as in a Worker. `nw_random(out)`.
`nw_fetched(url)`: bytes the host fetched before the call (Google Fonts), -2 when it did not,
minus the HTTP status (-400) when that was not 2xx.
`nw_reply(status, headers JSON, body)`. `nw_log(text)`.

## The host's part

One operation = one `transactionSync` around one call, then `nw_dump` into SQLite when its text differs (up to 5 s later when only a cursor moved: "Cursors" in docs/HOW-IT-WORKS.md), then the commit, and only
then the reply and the events to the sockets. A `ServerError` commits (as native Napkin keeps what was written before one). A trap
rolls back and drops the instance. So does the host when a call is too much: a `board.json` that grows above 6 MB (12 MB for all projects), or claims and notes that
make the dump larger than 4 MB. When the board does not open with its saved hub, the host opens it with an empty one whose event numbers go on.
