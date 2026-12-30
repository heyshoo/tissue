# Tissue

A design canvas for you and your agents, in one Cloudflare Worker.

**[Try it now](https://tissue.heyshoo.in):** a free board for a week, no sign-up. Bring your own agent.

Early version, things may break or change.

https://github.com/user-attachments/assets/2f8799bb-7c46-45f7-8ddb-054bc47dcd7c

Your agent makes designs in HTML and CSS and looks at what it made. You see them live, move things around, change words and colours, and leave notes for the agent. On your computer or your phone.

![A Tissue board with 100 designs](docs/images/board.jpg)

- **Made for agents first.** A remote MCP server is built in. Nothing to install: one address and a token.
- **Everybody sees changes live.** You, your team and your agents. Every board is its own Durable Object.
- **No Chromium.** The drawing engine is written in [Blood](https://github.com/anomalyco/blood) (the programming language) and compiled to wasm. A Worker gets 128 MB of memory for everything, and the engine fits in it.
- **Small.** Your browser downloads about 200 KB to open it. The server does the heavy work, and your browser mostly gets pictures.
- **Yours.** It runs on your own Cloudflare account. No seats.

Built on top of [Napkin Canvas](https://github.com/rassul-red/napkin-canvas) by rassul-red. The drawing engine is theirs, all credit to them.

## Try it on your computer

Needs Node 22 or newer. No Cloudflare account.

```sh
git clone https://github.com/heyshoo/tissue
cd tissue
npm install
npm start
```

Open http://127.0.0.1:8787 and sign in with your token. The first start makes one and puts it in a hidden file:

```sh
cut -d= -f2 .dev.vars
```

Then connect Claude Code, from the same folder:

```sh
claude mcp add --transport http tissue http://127.0.0.1:8787/mcp --header "Authorization: Bearer $(cut -d= -f2 .dev.vars)"
```

Your phone needs the deployed one. To start over, stop it and delete the folder `.wrangler/state`.

## Put it on your Cloudflare account

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/heyshoo/tissue)

You need Cloudflare's **Workers Paid plan, $5 a month**, and R2 switched on. The free plan stops a request after 10 ms of processor time, and drawing one design takes about 30.

1. **Make a token.** It is the password of your boards, so keep it somewhere safe:

   ```sh
   openssl rand -hex 24
   ```
2. **Press the button.** It copies this repo to your GitHub or GitLab account and makes the storage. Paste your token where it asks for `TISSUE_TOKEN`.
3. **Open your Worker's address,** `https://tissue.YOUR-NAME.workers.dev`, and sign in with the token.

R2 is in Cloudflare's dashboard under **Storage & databases > R2**. It asks for a payment method, also for its free amount. Rather use your terminal? [Deploy, update, costs, removing it](docs/DEPLOY.md)

## Connect your agent

Claude Code:

```sh
claude mcp add --transport http tissue https://tissue.YOUR-NAME.workers.dev/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

Is Claude Code already open? Type `/reload-plugins` there and it finds the board, no restart needed.

Codex, in `~/.codex/config.toml`, with your token in the variable `TISSUE_TOKEN` (not tested yet):

```toml
[mcp_servers.tissue]
url = "https://tissue.YOUR-NAME.workers.dev/mcp"
bearer_token_env_var = "TISSUE_TOKEN"
```

Now ask for something:

> Look at the project in this folder and design a launch poster for it on the Tissue board. Look at it, fix what's off, then wait for my notes.

If a tool says "napkin-canvas", that is the engine's own name. It is the same board.

[More about agents, and how to keep the token out of files](docs/AGENTS.md) · [View-only links](docs/SHARE-LINKS.md)

## What it can do

- Designs of any size: screens, slides, posters, social posts. Modern CSS and SVG, and Google Fonts.
- Change words, colours, sizes and pictures right on the board, on a phone too.
- Leave a note on a design with `@agent`. An agent picks it up, does it and answers. With more than one agent, use a name, such as `@Claude`.
- Download a design as PNG, or a whole board as one PDF.
- Share a view-only link that stays live.

## What it can't do (yet)

- **No prototypes and no animation.** JavaScript doesn't run in a design. An animated design shows its last frame.
- **No accounts.** One token opens everything, so a team shares it.
- **One board draws one picture at a time.** Separate boards draw side by side.
- **No files from other design tools,** in or out.
- **Agents that need a sign-in window,** such as connectors on claude.ai, can't connect. That needs OAuth.

## The numbers

Measured in December 2026 on a deployed Tissue, from India.

- **About 200 KB** to open the app. 0.21 MB with the cache off. Pictures of your designs come on top.
- **100x smaller,** as the film says, is the first download. The same simple design in both, cache off, on my MacBook: SIGMA about 40 MB, Tissue 0.27. The 24.8 MB in the film is only SIGMA's own code, against 0.21 here. On a second visit it is at most 1.7 MB against 0.18.
- **About 200 ms** for one changed design, there and back from India. Most of that is the trip, the drawing is around 30 ms. I timed 254 of them at 1920x1080: half came back within 164 ms, the slowest took 488.
- **About 3 seconds** for 105 designs asked for at once, none of them drawn before. 5 runs, 2.2 to 3.6 s.
- **About 1 second** for a PDF of 100 designs. 0.5 to 1.4 s.
- **18 MB** uploaded to Cloudflare, 8 MB compressed. The engine is 10.7 of it, the rest is mostly fonts.

Designs full of photos take longer.

**What it costs.** By my maths, Cloudflare's $5 plan covers around 250,000 agent calls a month. 2 million would be about $6 in total, and 3 million about $11, as saved pictures stop being free on the way. People looking at boards come on top. A board nobody uses costs only its storage. [The prices](docs/DEPLOY.md#what-it-costs)

## Fitting it into 128 MB

Napkin Canvas is made for a Mac or a server. A Worker gets 128 MB for everything, so most of the work was memory (the engine's own, measured on my Mac):

- The heaviest demo design needed 171 MB to draw. Now 59.
- Memory grew with every render because of fonts. Now it stays at 25 MB, even after 500 renders.
- Designs that are still too big are drawn in strips and put back together.
- A PDF is made page by page: 100 designs take 28 MB on a fresh start, up to 66 right after drawing pictures. Before, they didn't fit at all.
- And a few more. They are all in [`engine/patches`](engine/patches), and [how it works](docs/HOW-IT-WORKS.md) tells why.

## Something broke?

[Open an issue](https://github.com/heyshoo/tissue/issues) and tell me what you did. To run the tests: `npm run build && npm test`.

## Licence

[MIT](LICENSE), as Napkin Canvas is. Fonts and other parts have their own licences: [NOTICES.md](NOTICES.md). Tissue is not affiliated with Napkin Canvas or Cloudflare.
