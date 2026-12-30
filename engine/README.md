# The engine

`napkin.wasm` is [Napkin Canvas](https://github.com/rassul-red/napkin-canvas), its server and its drawing engine, compiled to WebAssembly.
It is written in Blood. The drawing is theirs; what is here makes it run inside a Cloudflare Durable Object.

You don't need to build it. The compiled file is in the repository, and `npm start` and the deploy use it as it is.

| Here | What |
|---|---|
| `NAPKIN-COMMIT` | The version of Napkin that everything here is made for |
| `patches/` | Our changes to Napkin: no threads, no file watcher, less memory, heavy designs in strips, PDFs page by page, and its web page |
| `wasm/` | What stands in for the disk, the clock and the network, and the functions the Worker calls (`wasm/ABI.md`) |
| `build.sh`, `Dockerfile`, `blood-wrap.sh` | Compile it: Docker on x86-64 Linux, about 9 GB of memory |
| `page.mjs` | Makes `page/` from Napkin's page and `patches/` |

```sh
engine/build.sh          # writes engine/napkin.wasm
node engine/page.mjs     # only when Napkin's page or a patch of it changed
npm run build && npm run test:real
```

`build.sh` is a tidied version of the script this `napkin.wasm` was made with. The tidied one has not been run from start to end yet,
so if it stops somewhere, please open an issue.
