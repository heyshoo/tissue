// Puts what the Worker carries into gen/: the engine, the fonts, the page and the licences. `npm start` and `npm run deploy` run it first.
// With --token it also makes a token for this computer, in .dev.vars, unless there is one.
// The endings make them plain modules: .wasm is compiled, .bin is an ArrayBuffer, .txt is a string.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { join } from "./look/join.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), gen = path.join(here, "gen");
fs.rmSync(gen, { recursive: true, force: true });
fs.mkdirSync(path.join(gen, "fonts"), { recursive: true });

const wasm = path.join(here, "engine/napkin.wasm");
const module = new WebAssembly.Module(fs.readFileSync(wasm));
if (!WebAssembly.Module.exports(module).some((e) => e.name === "nw_open")) console.warn(`${wasm} has no nw_open: it draws, but it is no board yet`);
const { bytes, least, most } = withMemoryOfTheHost(fs.readFileSync(wasm));
fs.writeFileSync(path.join(gen, "napkin.wasm"), bytes);
fs.writeFileSync(path.join(gen, "memory.ts"), `/** What the wasm asks for, in pages of 64 KB, and where it keeps the end of what it ever used. */
export const MEMORY_PAGES = ${least}, MOST_MEMORY_PAGES = ${most}, HEAP_END_AT = ${heapEndAt(bytes, least, most)};
`);

// The page: page/ is Napkin's with our patches (engine/page.mjs), and look/ goes on top of it.
const page = ["index.html", "app.css", "app.js"], joined = join(Object.fromEntries(page.map((name) => [name, fs.readFileSync(path.join(here, "page", name), "utf8")])));
for (const name of page) fs.writeFileSync(path.join(gen, `${name}.txt`), joined[name]);
fs.copyFileSync(path.join(here, "look/onest.woff2"), path.join(gen, "onest.woff2.bin"));

// What NOTICES.md says has to go with them: src/worker.ts serves it at /licenses, and the page's files say so.
const ship = fs.readFileSync(path.join(here, "NOTICES.md"), "utf8").split(/^## /m).find((part) => part.startsWith("Files to ship")) ?? "";
const files = [...ship.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]);
if (files.length < 20 || !files.includes("licences/napkin/LICENSE")) throw new Error("NOTICES.md no longer lists the files to ship");
fs.writeFileSync(path.join(gen, "notices.txt"), `This server is Tissue. It is built on Napkin Canvas (https://github.com/rassul-red/napkin-canvas), changed to run on Cloudflare Workers, and is not affiliated with it: its drawing engine and server are compiled to WebAssembly,
and its page is changed: it shows changed files, takes dropped and pasted files, has a right-click menu and more ways to edit. Below are its licence and those of everything in it.
${files.map((name) => `\n${"=".repeat(100)}\n${name}\n${"=".repeat(100)}\n\n${fs.readFileSync(path.join(here, name), "utf8").trim()}\n`).join("")}`);
const notice = "Tissue, built on Napkin Canvas, Copyright (c) 2026 The napkin-canvas contributors, MIT License. All licences: /licenses";
for (const [name, start, end] of [["app.css", "/*", "*/"], ["app.js", "/*", "*/"], ["index.html", "<!--", "-->"]]) {
  const file = path.join(gen, `${name}.txt`), text = fs.readFileSync(file, "utf8"), at = /^<!doctype[^>]*>\n?/i.exec(text)?.[0].length ?? 0;
  fs.writeFileSync(file, `${text.slice(0, at)}${start} ${notice} ${end}\n${text.slice(at)}`);
}

const fonts = fs.readdirSync(path.join(here, "fonts")).filter((n) => /\.(ttf|otf)$/.test(n)).sort();
for (const name of fonts) fs.copyFileSync(path.join(here, "fonts", name), path.join(gen, "fonts", `${name}.bin`));
fs.writeFileSync(path.join(gen, "fonts.ts"), `${fonts.map((n, i) => `import f${i} from "./fonts/${n}.bin";`).join("\n")}

/** The fonts of the machine, by their file's name. */
export const FONTS: [string, ArrayBuffer][] = [
${fonts.map((n, i) => `  [${JSON.stringify(n)}, f${i}],`).join("\n")}
];
`);
// Names what draws: the wasm, the fonts and the host around them. A board keeps no picture that another build drew (src/pictures.ts).
// These files only carry pictures and answers, so a change in them is no reason to draw every picture again. A new file counts.
const DRAWS_NOT = new Set(["again.ts", "auth.ts", "body.ts", "contract.ts", "edit-picture.ts", "env.d.ts", "front.ts", "images.ts", "index-object.ts", "mcp.ts", "mcp-check.ts", "reply.ts", "share.ts", "stored.ts", "streams.ts", "unwanted.ts", "worker.ts"]);
const build = createHash("sha256");
for (const file of [path.join(gen, "napkin.wasm"), ...fonts.map((n) => path.join(gen, "fonts", `${n}.bin`)), ...fs.readdirSync(path.join(here, "src")).filter((n) => !DRAWS_NOT.has(n)).sort().map((n) => path.join(here, "src", n))]) build.update(fs.readFileSync(file));
fs.writeFileSync(path.join(gen, "build.ts"), `export const BUILD = "${build.digest("hex")}";\n`);
fs.writeFileSync(path.join(gen, "modules.d.ts"), `declare module "*.wasm" { const module: WebAssembly.Module; export default module; }
declare module "*.bin" { const bytes: ArrayBuffer; export default bytes; }
declare module "*.txt" { const text: string; export default text; }
`);

if (process.argv.includes("--token")) {
  const file = path.join(here, ".dev.vars");
  if (!fs.existsSync(file)) fs.writeFileSync(file, `TISSUE_TOKEN=${randomBytes(16).toString("hex")}\n`, { mode: 0o600 });
  console.log(`Sign in with the token in ${file}`);
}

/**
 * The same wasm, but its memory is the import `env.memory`, so that src/module.ts can give one memory to one instance after another. Only
 * the two sections that say so change. What the linker would do for zeros at the start (`--import-memory`), `giveBack` does.
 */
function withMemoryOfTheHost(wasm) {
  const number = (at) => {
    let value = 0, shift = 0;
    for (;; shift += 7) {
      const byte = wasm[at++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return [value, at];
    }
  };
  const said = (value) => (value < 128 ? [value] : [(value & 127) | 128, ...said(Math.floor(value / 128))]);
  const IMPORTS = 2, MEMORIES = 5, sections = [];
  for (let at = 8; at < wasm.length; ) {
    const [size, start] = number(at + 1);
    sections.push({ id: wasm[at], body: wasm.subarray(start, start + size), start });
    at = start + size;
  }
  const memories = sections.find((s) => s.id === MEMORIES), imports = sections.find((s) => s.id === IMPORTS);
  // One memory, with a limit: the count, flags 1, and the two numbers.
  if (!memories || !imports || memories.body[0] !== 1 || memories.body[1] !== 1) throw new Error("the wasm has no memory of its own with a limit");
  const limits = memories.body.subarray(1), [least, next] = number(memories.start + 2), [most] = number(next);
  const [count, first] = number(imports.start), text = (s) => [s.length, ...Buffer.from(s)];
  imports.body = Buffer.concat([Buffer.from(said(count + 1)), wasm.subarray(first, imports.start + imports.body.length), Buffer.from([...text("env"), ...text("memory"), 2]), limits]);
  const parts = sections.filter((s) => s !== memories).flatMap(({ id, body }) => [Buffer.from([id, ...said(body.length)]), body]);
  return { bytes: Buffer.concat([wasm.subarray(0, 8), ...parts]), least, most };
}

/**
 * Where Blood's allocator keeps the end of its heap, which only grows. Nothing exports that, so it is found by watching: the one number
 * between the stack and the heap that is the end of the newest block, each time. Not exactly one stops the build.
 */
function heapEndAt(wasm, least, most) {
  const module = new WebAssembly.Module(wasm), memory = new WebAssembly.Memory({ initial: least, maximum: most });
  const env = Object.fromEntries(WebAssembly.Module.imports(module).map(({ name }) => [name, () => 0]));
  const { blood_alloc: take } = new WebAssembly.Instance(module, { env: { ...env, memory } }).exports;
  let found = null;
  for (const size of [1000, 70_000, 3_000_000, 200]) {
    const end = take(size, 16) + size, all = new Uint32Array(memory.buffer, 0, (least * 65536) / 4), here = [];
    for (let i = 0; i < all.length; i++) if (all[i] >= end && all[i] < end + 32 && (found === null || found.includes(i * 4))) here.push(i * 4);
    found = here;
  }
  if (found.length !== 1) throw new Error(`the end of the heap is kept at ${found.length} places`);
  return found[0];
}
