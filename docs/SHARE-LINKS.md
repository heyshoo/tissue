# View-only links

Whoever has the link sees one project of one board, live, and nothing else. Make one with **Share** on the board, or:

```sh
TISSUE_TOKEN=... node tools/share.mjs new "for Ada" --url https://YOUR-TISSUE.workers.dev
TISSUE_TOKEN=... node tools/share.mjs list --url https://YOUR-TISSUE.workers.dev
TISSUE_TOKEN=... node tools/share.mjs withdraw ID --url https://YOUR-TISSUE.workers.dev
```

A link is shown once, when it is made. The server keeps only its hash.

## What a visitor may do

A small router of its own takes `/s…` and every request whose `?board=` is a link's secret, before the token is looked at (`src/share.ts`).
It never falls through to the normal routes.

| Request | Answer |
|---|---|
| `GET /s/<secret>`, `GET /s?board=` | The redirect; the page |
| `GET /api/auth/me`, `POST /api/board.get`, `GET /api/events` | The board, filtered |
| `GET /render/<project>/<card>` | The picture of a visible card, at scale 0.25, 0.5, 1 or 2; with `tile=X,Y` a part of it at 2, 4 or 8 |
| `GET /picture/<name>` | A stored picture of this board and project |

**Everything else is 403.** A wrong, withdrawn or deleted link is 404, always with the same body.

**Filtered** means built anew from a list, so a new field of the engine stays hidden until somebody allows it:

- Kinds: `artboard image shape ink text area`. **Notes and ideas are left out**, as there the owner talks to agents.
- Fields: `id kind x y w h title text code group viewport order revision points ink color figure fill`, and of an image only its ending.

**What a visitor does see:** titles, or the file's name of a design without one. A picture card is the original file, with all that is in it,
such as a photo's place.

## Limits

600 requests a minute for one address, 1,500 for pictures and 1,500 for tiles, and 3,000 of each kind for one link; then 429. Cloudflare counts
roughly and per location: this protects the bill, not the secret. 500 people can have one link open at once.

## After you withdraw it

The page and the pictures refuse the link at once. A viewer's own browser may keep pictures it has seen for up to 7 days, though the page no
longer opens. With the optional Worker `tissue-pictures` (`docs/DEPLOY.md`), Cloudflare's cache may have them for about a minute more.
