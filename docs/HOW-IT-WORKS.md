# How it works

Notes for whoever wants to change something, more than you need to use it. "Napkin" is [Napkin Canvas](https://github.com/rassul-red/napkin-canvas),
whose engine, server and page Tissue is built on. `src/worker.ts` answers requests, one Durable Object per board (`src/board.ts`) keeps its files in SQLite and
runs Napkin as wasm (`engine/wasm/ABI.md` says how), and one more (`src/index-object.ts`) keeps the list of boards.

| Folder | What is in it |
|---|---|
| `src/` | The Worker and its Durable Objects, TypeScript |
| `page/`, `look/` | Napkin's page with our patches, and our own look on top of it. `build.mjs` joins them |
| `engine/` | The compiled engine, and all that it is made of (`engine/README.md`) |
| `mcp/`, `fonts/` | The words of the MCP tools; the fonts every board has |
| `tools/` | Push a folder of designs, make view-only links, check a deploy, look after uploaded images |

On your own computer the boards are in `.wrangler/state`; delete that folder to begin anew. To put a folder of designs on a board:
`TISSUE_TOKEN=... node tools/push.mjs FOLDER --url http://127.0.0.1:8787 --project NAME`.

## The token

One token opens everything, so it has to be long: 24 characters or more. `npm start` makes one for your own machine; for a deployed Worker make one with

```sh
openssl rand -hex 24
```

and set it as the secret `TISSUE_TOKEN`; the first deploy needs it in a file, `npx wrangler deploy --secrets-file FILE` (`docs/DEPLOY.md`). The sign-in cookie is the same for everybody and lasts 30 days. Signing out only removes it from that browser: a copy of it still works.
**To sign everybody out, change `TISSUE_TOKEN`.** Sign-ins are limited to about 20 a minute from one address; other requests with a wrong token are not, so it is the length that protects.

## The address for agents

`POST /mcp` is Napkin's MCP server, with its 38 tools, for anything that speaks MCP over HTTP (2026-07-28, and the clients of 2025 before it). `src/mcp.ts` turns each tool call into one operation under `/api`; the tools' words are in `mcp/tools.json`, as `napkin mcp` says them, and `CHANGED` in `src/mcp.ts` has what is different over the web.

No request knows of the one before it. So the index object remembers, for each agent name, the board and project it is on, until 8 hours without a call. `?board=`, `?agent=` in the address set the first board and a name for agents that do not say theirs. A share link does not open `/mcp`.

## View-only links

With the token, `share.create {label?}` makes a link for the request's board and project and answers `{share, url}`; the secret in `url` is shown that one time. `share.list` lists the links that still work, and `share.withdraw {id}` closes one (also when repeated; 404 for an unknown id).

A visitor opens `/s/<secret>`, which leads to `/s?board=<secret>`. That page sees one board of one project and nothing else: `GET /api/auth/me`, `POST /api/board.get`, `GET /api/events`, `GET /render/<project>/<card>` (scale 0.25, 0.5, 1 or 2; with `tile=X,Y` 2, 4 or 8) and `GET /picture/<name>`, each built anew from the allowed fields in `docs/SHARE-LINKS.md`. Everything else is 403; a hidden card or a picture that cannot be drawn is 404, and one that failed in a way that may pass 503; a wrong, withdrawn or deleted link is 404 with the same body. `/view.css`, which the page loads, hides the controls. The links live in the index object, as the SHA-256 of their secret.

## Saved pictures

A page is drawn once for each scale and kept for all viewers until something it shows changes; `src/pictures.ts` begins with the rule. The bytes are in the R2 bucket `PICTURES`; the board's SQLite has a small row for each. Each row has the paths that were looked up
for its picture, there or not, and is marked outdated in the same transaction in which one of them changes; triggers on the table `files` remove any row that was not. So a new kind of file that a drawing can depend on needs nothing, and an upload that no page looks
for costs nothing. An image card's picture is its file as it is, saved the same way: another file or other bytes make a new one, and the page loads it again; another size of the card does not. It has no preview and no name in `ready`. Another build (`gen/build.ts`, from `build.mjs`, which leaves out the files that do not draw) draws each picture again when it is asked for.

**What the page loads** (`engine/patches/33-web-picture-loader.patch`): only designs on the screen or near it, the middle first, at the smallest scale that is sharp there, 16 at once; also while the board is moved, and up to half a screen ahead. A sharper picture replaces a softer one, never the other way round, and the old one stays until the new one is there.
`board.get?ready=1`, and always a visitor's, has two things for it. `ready.previews` is a picture of 32 px and 16 colours of each design (about 370 bytes, in the board's SQLite, made from the first picture drawn after a change; when that is too large, a small picture is drawn as well; `src/preview.ts`); it goes with its row, so it is never of an older design.
`ready.objects`, only for visitors, is the name in the bucket of each stored picture: the page gets it as `/picture/<name>`, which asks the index about the link and the bucket for the bytes, but not the board.
Who sees a design before it is stored has it from `/render`, and so loads it once more, by its name, on the next visit.

Where a design ends inside a pixel (390 px at scale 0.25 are 97.5), Napkin draws one more column and leaves half of it white. The board cuts that off, so such a picture is a pixel smaller than native Napkin's; `artboard.shot` is as Napkin draws it.

For `/render`, the browser asks on each visit and gets a 304 for a picture it has: the ETag is the hash of the picture's bytes. An open page asks again when the card's number, in the picture's row or in the table `looks`, is another one,
as it is after each change. It comes with every `board.get` without an agent's name and every `board` event, as `looks` for the owner and inside `revision` for a visitor, so a page that missed events catches up.
After a deploy that changes how designs are drawn, each new picture is such a change. Open pages hear of the first at once and of all others together once a second (`TELL_MS` in `src/board.ts`), as each time they get the whole board.

For a picture that a browser does not have, the board checks the caller and answers with the key in the bucket, and the Worker gets the object (`src/stored.ts`). When the bucket has no such object, fails, or has not sent all of it after 3 s, the board draws the picture.

R2 is not part of the board's transactions. So no key is used twice, and the row names the object before it is written: when it never comes, the bucket says so to the first who asks, and the picture is drawn again. The row also keeps the names it had before, and the table `unwanted` has those of rows that are gone.
A page that changes twice within 30 s is being worked on: its pictures wait in memory until it has been left alone for 5 s, and only the last one is written. Until then its row says `waits`, and no visitor is told its name, also when the board stops before: then `/render` draws it again.
The board's alarm deletes old objects after 10 minutes, up to 1,000 in a call; deleting a board deletes all of its objects first. The bucket's rule in `docs/DEPLOY.md` takes what still slips through.

Every drawn picture is written once: a write costs less than half a cent for a thousand. After a write that failed or took longer than 10 s, the board writes none for a minute and draws what is asked for.
A deleted board whose objects cannot be deleted within that time stays closed, and the index tries again every minute, for all such boards at once.

## Seen from near

Up to 10x, a design is sharper than its whole picture at scale 2 can be: a picture at scale 8 of 1280x800 would have 65 million pixels. So the page (`engine/patches/35-web-zoom-tiles.patch`) lays tiles over that picture: `GET /render/<project>/<card>?scale=4&tile=X,Y`,
512 pixels each, at scale 2, 4 or 8. It asks only when the whole picture is not sharp enough, for what is on the screen and a quarter of a screen around it, the middle first, 6 at once and 2 when they are slow. While one is missing, the whole picture shows there.

**How one is drawn** (`src/tiles.ts`): as a small page that shows the design in a frame, enlarged and moved. Memory goes with the tile: 13 to 41 MB for designs without glass, where the whole of one heavy design at scale 4 needs 622 MB. With `backdrop-filter` or `mix-blend-mode`
there is a margin of 384 pixels around the tile, which is cut off again. A small picture of the design in a frame is compared with one of the design itself first; when they differ, as with glass on a page without a background of its own, it gets no tiles. `engine/patches/25-blur-margin.patch` lets the shadows of small drawings
reach as far as they should, so that they go on from one tile to the next; with an older wasm wide shadows show the edges of the tiles.

**Not as in the whole picture:** Napkin, like Skia, blurs a shadow by 128 pixels (sigma) at most. So `box-shadow` or `text-shadow` with a blur above 32 px is somewhat tighter at scale 8 than in the softer picture before it, and above 64 px at scale 4.
Glass is drawn as large as it is and not as the tile, so its memory goes with its size: of 480x320 px it is refused at scale 8, of 1280x800 px also at 4, and the page takes the next smaller scale. Glass with a blur wider than 32 px at scale 4, or 64 px at 2, may show a faint edge.

**Not saved.** A design of 1280x800 has 260 tiles at scale 8, and most take a few hundredths of a second. A browser keeps those it has and asks each time: the ETag names the saved picture, which is another one when anything the design shows changes, so a 304 needs no drawing.
After a change the old tiles stay until the new whole picture is there, and go in the same moment. The tiles of the new one follow.

**What it may cost.** The board draws one after the other and does everything else that waits in between, so an edit waits for the tile that is being drawn: after each comes a pause of a tenth of its time, as an edit needs several turns. The owner's tiles come before those of visitors. What is not one of a card's tiles is refused before anything is drawn. Visitors of a board together may have it draw for 40 s in one go, then half of the time; then 429, and the page waits.
A tile that is too much for the memory answers 413, which the board remembers until the design changes, and the page takes the next smaller scale. After any other failure the page asks for the same again 5 s later, but not for a tile that the board says there is none of (400 or 404).

Scale 8 is the largest. That is sharp at 10x for a card of 480 px with a design of 1280 px on a screen of density 2; on a phone of density 3 it is stretched 1.4 times.

**A slow computer or server** (`engine/patches/38-web-slow-computer.patch`). A click counts from when it was made, not from when a busy page gets to it. Clicks in a design that was just opened wait for the answer that says
what is where. A form has the focus at once, so the first keys are not lost, and the cursor is not moved again under who types.

**A silent connection** (`engine/patches/43-web-silent-stream.patch`). A stream that says nothing for 40 s, not even a ping, is opened again, and the page gets the board as it is now.

**Memory of the page** (`engine/patches/36-web-one-layer.patch`). All of the board is painted into one layer of the screen's size. So nothing on it may be placed with `translate3d`, have `will-change`, or animate its `transform` or `opacity`: Safari
then gives it a layer of its own, at the size of the board and three times, and an iPhone closes the page. What fades or glides animates `--shown`, `--at-x` and `--at-y` in `app.css`, or is set step by step (`fadeIn`), which every browser paints like any other change.

The page's own process must not grow either. In Safari it did for three reasons, found by taking one after the other out:

- **A custom property of the board that changes with each step of a zoom.** It is a new style for everything that inherits it, and Safari keeps the old ones. So `scaleLabels` tells each title, cursor and handle its scale by itself, only when it changes, and titles only near the screen; the dots' properties are not inherited.
- **Badges made anew with every event of a cursor**, or with all that agents say. `isNews` lets only what changed touch the page, and `showEach` tells it to the badges that are there.
- **An animation of a custom property on each picture that comes**, 8 MB a minute where pictures come and go. `fadeIn` sets `opacity` by hand instead, only for what is seen.

Chrome kept other things:

- **What was unpacked with `decode()` and never painted**, also after the page let the picture go, 300 MB after a minute of moving about. So only what is seen is unpacked before it is shown.
- **An `<img>` that lost its address when it was off the page already**, until the page is closed. `letGo` takes the address first.
- **The file and the unpacked picture of each `<img>` it painted.** The same picture in a new `<img>` was another one to it. So in Chrome the `<img>` itself comes back (`PICTURES_KEPT`). Safari would keep more unpacked that way, and gets a new one from the file in its cache.

Pictures on the cards take up to 96 MB unpacked, and on a small screen five times what fills it (about 50 MB on a phone), not counting the smallest ones. Above that the farthest from the screen go, large ones first, and come back before they are seen, from the browser's cache and without a request.

**Photos put straight on the board** (`engine/patches/38-web-photo-cards.patch`) are files of any size, and the server has no smaller picture of them. One of 12 million pixels takes 48 MB unpacked, and Safari keeps a quarter of that for each on the screen, however small it is seen.
So everywhere but in Chrome the page itself makes copies: 256, 512, 1024 or 2048 pixels on the longer side, when that size is needed first, and always the smallest. One photo after the other is unpacked for it, while up to 32 files are asked for at once, so that a slow connection is waited for once and not for each. No more than 48 MB of files wait for their copies: what the server says is larger than the room left is stopped and asked for again. Designs have places of their own and come first. Those copies follow the rules above, and the smallest stays on the card when a larger one is let go, so that no card is ever empty.
Safari keeps blobs in its network process, and all copies are dead when that ends. So the smallest is a `data:` address in the page itself, and a larger one that does not load any more is made again from the file.
From near the file itself is shown. GIFs, moving WebP, PNG and AVIF, and SVG are never copied. A copy is a JPEG only when the file is one by its first bytes, whatever its name: others may be transparent. Chrome unpacks a file only as large as it is seen, and drops that when it needs room; there copies took more than they saved, so it shows the files, and only loads them when they come near. Every page still loads each file once, as it is, but for those that were stopped.

Measured with 40 photos of 4000x3000 pixels, moving over all of them at 100% and 400% and back:

| Where | | Before | Now |
|---|---|---|---|
| Simulator, iPhone 16 Pro, iOS 18.3 | the whole board on the screen, after opening it | 489 MB | 39 MB |
| | the most in 200 s | 489 MB | 226 MB |
| Chrome on a Mac, screen of a phone | the page / the GPU's process, at the end | 72 / 357 MB | 94 / 336 MB |

Measured with 100 designs and ten cursors whose status, note and card change every 3 to 4 s:

| Where | What | The page's process |
|---|---|---|
| Simulator, iPhone 16 Pro, iOS 18.3 | 5 minutes of zooming between 8% and 1000% and moving about without a pause | 99 to 126 MB on average in each sixth of the time, 190 MB at most in the samples, 246 MB for a moment |
| Simulator, iPhone 16 Pro Max | 7 minutes, nobody touches the board, an edit each second | 68 to 73 MB, not growing |
| Chrome on a Mac | 8 minutes of zooming between 8% and 390% and moving about, an edit each second | climbs to 650 MB, as the page without this patch does; all processes together 1.0 to 1.7 GB |
| Chrome on a Mac | 12 s after moving about at 111%, nobody else there | 125 MB; all processes together 540 MB, without this patch 910 MB |

## Heavy designs

A picture that is too much for the wasm's 96 MB is drawn in strips (`src/strips.ts`, `Board.inStrips`): the frame of a tile, as wide as the picture. A strip that is too much as well is halved, down to 48 lines. What the strips give is compressed as it comes, so there is never a whole picture in memory.
Only when that does not work either comes the next smaller scale, and `x-canvas-scale` says which; the page tells who downloads or copies such a picture (`engine/patches/41-web-less-sharp-notice.patch`). When no scale works the answer is 422, which the page tells at once; after a 500 it tries three more times, 1, 4 and 15 s later, without a word (`engine/patches/40-web-quiet-retry.patch`), and the same for a photo. After that it asks only when it looks at what it needs anyway, as after a move: a minute after a refusal (4xx), 15 s after any other failure, and at once when its stream is open again (`engine/patches/44-web-picture-faults.patch`). Whoever zooms in gets tiles as soon as the picture that came is not sharp, not the one that was asked for (`engine/patches/42-web-sharp-after-less.patch`).

- **Around a strip** 16 pixels more are drawn and cut off. When glass (`backdrop-filter`) or a wide shadow on it reads further than that, the engine says how far, in pixels, whatever the units, `calc()` and transforms in the page (`engine/patches/28-reach-of-blurs.patch`), and the strip is drawn anew with that much around it. Those above it are drawn anew too, as the shadow may fall on them.
  Measured, largest difference to the whole picture: the eight test pages (`test/heavy-pages`) at scale 1 at most 1 of 255; glass at scale 2 0, in whatever units; a wide shadow up to 4. Single pixels on the slanted edges of turned, 3D and clipped shapes differ by up to 28, and an edge below a page-wide `blur(40px)` by up to 9 where it is soft anyway; neither shows where two strips meet.
- **At most 8 Mi pixels** (`MOST_PIXELS` in `src/board.ts`), in strips as in one go: a design of 1600x1500 comes at scale 1.5 when 2 is asked for, whatever was asked for before.
- **Not in strips:** glass on a page without a background of its own, which looks different in a frame. It comes smaller. So does what would take more than 10 s in strips (`STRIPS_MS` in `src/board.ts`), such as grain (`feTurbulence`) over a whole 4K page.
- **Changes meanwhile:** others have their turn between two strips, with a pause of a tenth of the time, as after a tile. When a file that the page uses changes, or its card, the picture is begun anew, up to three times, and then drawn in one go at a scale that fits. Such a smaller picture is not kept: who asks next, also with its tag, gets another try in strips. When the board is deleted, nothing is kept.
- **One after the other:** whole pictures of a board wait for each other, as each may need all the memory.
- `artboard.shot` does the same for an agent, who gets the scale asked for, and in `hint` what makes a page heavy.
- **The PDF** is made page by page (`engine/patches/27-pdf-page-by-page.patch`), with one set of fonts for all and words that stay words. One instance has 1,023 boxes (`engine/wasm/ABI.md`), of which each page and each photo takes one: more than about 1,000 of them together answer 413. To share, a deck with many small pictures without loss is made a second time in another way, which may be smaller; the first file is written before that, and stands when the boxes would run out. A 4K page with glass over all of it is too much for a PDF, as before these patches.

Measured on an old, slow processor with the wasm of these patches: the heaviest demo design at scale 2 needs 59 MB and 5.0 s, before it stopped at 96 MB. The heaviest test page, a page-wide glow, takes 5 to 15 s, depending on what else ran there, and the 112 of 114 designs without wide blurs keep their bytes at three scales.
A PDF of the 100 demo designs (`test/demo-100.txt`) takes 28 MB in a new instance and up to 66 MB right after pictures, in each of the three sizes; without these patches there was no memory for it. Photos count as large as their files: with one of 375 KB on 30 of the pages it takes 60 MB, and 71 MB to share. Too much in "original" and "lossless" is a file above 20 MB (`src/files.ts`).
To share, each photo is unpacked and made smaller, one after the other, so the pixels of the largest count too. A deck with nothing but one photo of 12 megapixels takes 70 to 73 MB, with four of 4 megapixels (2400x1700) 61 MB, with 30 of 1 megapixel (1200x800) 38 MB, and each MB of photos adds 2 to 3 MB. So with the 100 designs 12.9 MB of photos came when they were 1200x800 and smaller, but 8 photos of 2400x1700 (8.3 MB) and 2 of 4000x3000 (6.1 MB) did not; such decks come in "original". When a file to share stops and a photo has 4 megapixels or more, or all of them 8 MB, the answer names the photos and "Original" (`tooLargePhotos` in `src/board.ts`).
Not measured on Cloudflare, where one request may use 15 s of processor time (`wrangler.jsonc`): a drawing that is ended there goes on at the next smaller scale when it is asked for again, except the very first try in one go, of which nothing is noted.
Strips that are ended, also by a deploy, are drawn once more first, without the try in one go; when they are ended again the smaller scale follows.

## Cursors

An agent's cursor moves several times a second, and storing what the board knows costs a handful of rows each time. So an `agent.cursor` that says nothing new but where the agent is is not stored at once, but with whatever is stored next, or after 5 s
(`MOVES_FOR_MS` in `src/board.ts`). Another card, status or note than in its cursor before, an agent's first cursor, also after it joined, left or did nothing for ten minutes, joins and claims are stored before they are answered, as everything else. The board knows the last 200 names that moved; the moves of others are stored at once. When the object is restarted within those 5 s, the last moves are forgotten; the events' numbers then
jump ahead, so that a page that saw them gets the whole board.

## What an edit writes

Cloudflare bills each row that SQLite writes, and one more for each index. A `file.write` writes 7 and the redraw 1, on a board of 20 pages (`test/rows.spec.ts` counts them, and fails when they get more):

| Rows | For |
|---|---|
| 2 | the page: its bytes, and its size and time |
| 2 | `board.json`, the same |
| 1 | what the board knows (`/kept/hub.json`). It has blanks at its end, so that its size seldom changes |
| 1 | the answer, in case the request is repeated: under `reply:` in the object's key-value storage, for 1 to 2 hours. One above 1 MB is a file in `/kept/replies` |
| 1 | the picture is outdated |
| 1 | the new picture |

Later come:

| Rows | When | For |
|---|---|---|
| 1 | after 1 to 2 hours | the kept answer is deleted |
| 1 for each picture, however often it was drawn | after 10 minutes | the names of its old objects go from its row |
| 1 for each picture | when a page that is being worked on rests for 5 s | its object is in the bucket, so visitors may be told its name |

So an edit with its redraw costs about 9 rows in the end, and 10 to 11 when nothing follows it.

Napkin writes a temporary file and renames it. The board's transaction does the same work, so such a file waits in memory until the rename, or until the end of the operation if nobody renames it (`src/files.ts`). All of it is stored before the edit is answered.

## Uploaded images

`src/images.ts` begins with the rule. Every write lands in SQLite first, so no upload waits for R2 or is lost with it. The board then puts each png, jpg, gif, webp, avif or bmp into the bucket `IMAGES`, reads it back, and only when the bytes are the same makes a row
in the table `objects`. What fails goes to the end of the row and is tried again after 10 minutes. SVG, which agents edit as text, and fonts stay in SQLite alone. Triggers on `files` drop the row when the file is written again or deleted, and note new images in `uncopied`, also when an older version of this Worker writes them. A file that gets a name of no image, or goes to `/kept/`, leaves both tables; if its bytes are only in the bucket, its row stays until they are back in SQLite.

With `IMAGES_LEAVE_SQLITE` `"no"` that is all: SQLite keeps every image, and answers from it. With `"yes"`, SQLite keeps the images last used, up to 64 MB for a board and until a day after their last use. A drawing cannot wait in its middle, so an image that is only in the bucket is missing for it
and noted; the operation is rolled back, all that it missed is fetched and compared with its hash, and it is done again. The caller sees only the longer time. When an image does not come within 10 s, the answer is 503 with its name; nothing is changed and no picture saved, and what needs no image goes on.

Deleted and overwritten images stay in the bucket for 30 days, as long as a board's SQLite can be set back; deleting a board deletes all of them first. Without the bucket's binding everything works from SQLite, and the log says what is missing.
`images.copy {board, after}` and `images.back` with the token are the steps of `tools/images.mjs`.

## Limits

| What | Most | Then |
|---|---|---|
| What an agent says in one `agent.*` or `selection.*` call | 64 KB | 413 |
| Claims, notes and selections kept for a board | about 4 MB | 413 to a call that would add more. Releasing claims always works |
| Events and messages kept for a board | 2 MB, all projects together | the older half goes; who asks for it gets the board as it is now |
| Cards of one project, as JSON; of all projects | 6 MB; 12 MB | 413 to what would make it larger. Files are not part of it |
| Saved pictures of a board | 1 GB (`MAX_PICTURE_BYTES` in `src/pictures.ts`): about 2,200 designs at four scales, at most 2 cents a month | those that come later are drawn each time, but still confirmed with a 304 |
| Tiles that visitors of one board have it draw | 40 s in one go, then half of the time; 24 waiting | 429 with `Retry-After: 3` |
| Requests of one visitor's address; pictures; tiles | 600; 1500; 1500 a minute | 429 with `Retry-After: 60` |
| Requests of one link: the page and its answers; `/picture`; `/render`; tiles | 3000 a minute each | the same |
| Uploaded images of a board in SQLite, when they are in the bucket too and `IMAGES_LEAVE_SQLITE` is on | 64 MB (`Images.mostBytes` in `src/images.ts`), for a day | those not used for longest go. An operation that needs more gets it, for as long as it runs |
| Images on their way from the bucket | 16 MB | the next ones wait |
| Open streams of one link | 500 | 429 |

## Memory

A Durable Object has 128 MB for everything in its isolate, and one wasm memory grows to 96 MB. A dropped one counts until V8 collects it. So the instance that is dropped (its files changed, it stopped, or it
needed more than 64 MB) gives its memory back, filled with zeros, and the next one starts in it (`src/module.ts`, which keeps one above 64 MB and one below). For that `build.mjs` turns the wasm's own memory into an import, and finds where the allocator keeps the end of its heap: the 64 MB
are what an instance used, not how large the memory was before it. Measured on a Mac with six heavy designs, changed and drawn at two scales: before, up to three memories with 240 MB; now one with 95 MB, and the same pictures.
Several boards may share an isolate. Then a board that sits in a large memory leaves it when the next one opens, and that one gets a small memory (`isAlone` in `src/board.ts`). So between two operations at most one memory
is larger than 64 MB. Without that, four boards that each drew one heavy picture and then did one small operation kept 89 MB each. The memory given back is held weakly, so V8 may collect it.
An engine that draws strips is given up as well when another board opens one, so of several boards that draw in strips at once only one has an engine. A board alone keeps its engine from strip to strip. Measured on a Mac, boards that each draw a heavy 900x1600 page at scale 2 at the same time, all engines of the isolate between two calls:

| Boards at once | Before | Now | Time before, median of 6 | Time now |
|---|---|---|---|---|
| 1 | 95 MB | 95 MB | 2.0 s | 1.8 s |
| 2 | 95 MB | 95 MB | 2.4 s | 2.4 s |
| 3 | 97 MB | 95 MB | 3.9 s | 4.0 s |
| 4 | 131 MB | 95 MB | 4.6 s | 4.4 s |

The times differ by less than from run to run. During one call it is more: a page is first tried in one go, up to 96 MB, and boards with nothing to draw keep their small engines beside it, 11 MB each: 131 MB with three of them, as before.

## Licences

`build.mjs` joins the files that `NOTICES.md` lists into one text, which the Worker serves to everybody at `/licenses`.

## The wasm

`engine/README.md` says how it is made. `build.mjs` copies it into `gen/`, with the fonts and the page, so start again after a new one.

## Tests

| Command | Shows |
|---|---|
| `npm run check` | The types |
| `npm test` | The Worker with a stand-in for the engine: restarts, traps, waits, streams, sign-in, limits |
| `npm run test:real` | The real wasm: eviction, uploads, changed stylesheets, memory, that no saved picture is ever outdated, that tiles and strips are the whole picture, and what happens when a bucket fails. `IMAGES=yes npm run test:real` does the same with no image left in SQLite |
| `ROWS=1 REAL=1 npx vitest run test/rows.spec.ts` | What each operation costs in rows, by statement |
| `TISSUE_TOKEN=... node tools/check-deploy.mjs --url ...` | A deployed Worker, in under a minute |

Run `npm run build` first. The tests that compare every picture with native Napkin's, and those of the page in real browsers, need a machine of their own and are not here.
