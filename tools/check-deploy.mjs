#!/usr/bin/env node
// Checks a deployed Worker in under a minute, then removes the board and project it made.
//
//   TISSUE_TOKEN=... node tools/check-deploy.mjs --url https://your-worker.workers.dev
//
// Do not pass the token on the command line. It is read from TISSUE_TOKEN and is never printed.
// Plain Node 18+, no packages, no downloads. Exit code 0 means every check passed; 1 means one failed.

import { createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

const USAGE = `Usage: TISSUE_TOKEN=... node tools/check-deploy.mjs --url URL`;

const args = process.argv.slice(2);
let said = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--url") said = args[++i] ?? "";
  else if (args[i] === "--help" || args[i] === "-h") { console.log(USAGE); process.exit(0); }
  else { console.error(`Unknown argument ${args[i]}\n${USAGE}`); process.exit(2); }
}
const token = (process.env.TISSUE_TOKEN ?? "").trim();
if (!said) { console.error(`--url is required\n${USAGE}`); process.exit(2); }
if (token.length < 24) { console.error("TISSUE_TOKEN must be set and at least 24 characters. It was not printed."); process.exit(2); }
let base;
try {
  const parsed = new URL(said);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("not http(s)");
  if (parsed.username || parsed.password) throw new Error("put no credentials in --url");
  base = parsed.origin + parsed.pathname.replace(/\/+$/, "");
} catch (e) {
  console.error(`--url is not a usable address: ${e.message}`);
  process.exit(2);
}

const START = performance.now();
const BUDGET_MS = 55_000;
const auth = { authorization: `Bearer ${token}` };
const redact = (value) => String(value).split(token).join("<token>");
const line = (kind, text) => console.log(`${kind.padEnd(4)} ${redact(text)}`);
const ok = (text) => line("ok", text);
const info = (text) => line("info", text);
const ms = (n) => `${Math.round(n)} ms`;
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

function remaining(cap = 30_000) {
  const left = BUDGET_MS - (performance.now() - START);
  if (left <= 250) throw new Error(`the ${BUDGET_MS / 1000} second test budget is used up`);
  return Math.max(250, Math.min(cap, left));
}

async function request(path, { method = "GET", headers = {}, body, expect, timeout = 30_000 } = {}) {
  const limit = remaining(timeout), started = performance.now(), ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), limit);
  try {
    const res = await fetch(base + path, { method, headers, body, signal: ctrl.signal });
    const bytes = Buffer.from(await res.arrayBuffer());
    const took = performance.now() - started;
    if (expect !== undefined && res.status !== expect) {
      const snippet = bytes.subarray(0, 500).toString("utf8").replace(/\s+/g, " ");
      throw new Error(`${method} ${path}: HTTP ${res.status}, wanted ${expect}: ${snippet}`);
    }
    return { res, bytes, ms: took };
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error(`${method} ${path}: no answer in ${Math.round(limit)} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function jsonOf(answer, what) {
  const type = answer.res.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) throw new Error(`${what}: content-type is ${type || "missing"}, not JSON`);
  return JSON.parse(answer.bytes.toString("utf8"));
}

async function op(name, body = {}, { project = "", boardHeader = true, expect = 200, timeout = 30_000 } = {}) {
  const query = project ? `?project=${encodeURIComponent(project)}` : "";
  const headers = { ...auth, "content-type": "application/json" };
  if (boardHeader && boardId) headers["x-canvas-board"] = boardId;
  const answer = await request(`/api/${name}${query}`, { method: "POST", headers, body: JSON.stringify(body), expect, timeout });
  return { ...answer, json: jsonOf(answer, name) };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("answer is not a PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function checkPng(answer, width, height, what) {
  const type = answer.res.headers.get("content-type") ?? "";
  if (type !== "image/png") throw new Error(`${what}: content-type is ${type || "missing"}, not image/png`);
  const got = pngSize(answer.bytes);
  if (got.width !== width || got.height !== height) throw new Error(`${what}: picture is ${got.width}x${got.height}, wanted ${width}x${height}`);
  return got;
}

// ----- a 12-megapixel PNG made here, with no download --------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
/** A smooth, deterministic 4000x3000 RGB picture: 12,000,000 pixels, small enough to upload. */
function makePhotoPng(width, height) {
  const row = width * 3 + 1, raw = Buffer.allocUnsafe(row * height);
  for (let y = 0; y < height; y++) {
    const at = y * row;
    raw[at] = 0; // PNG filter: none
    for (let x = 0; x < width; x++) {
      const p = at + 1 + x * 3;
      const wave = (x + y) & 255;
      raw[p] = (x * 255 / (width - 1) + y * 20 / height) & 255;
      raw[p + 1] = (y * 255 / (height - 1) + wave * 0.2) & 255;
      raw[p + 2] = 255 - ((x * 80 / width + y * 160 / height + wave * 0.35) & 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function patternedBytes(size) {
  const out = Buffer.allocUnsafe(size);
  let x = 0x12345678;
  for (let i = 0; i < size; i += 4) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    out.writeUInt32LE(x >>> 0, i);
  }
  return out;
}

// ----- the checks ---------------------------------------------------------------------------

let boardId = null, boardName = "", project = "", pageId = "", photoId = "", deleted = false;
let failed = false;

async function step(what, work) {
  try {
    return await work();
  } catch (e) {
    failed = true;
    line("FAIL", `${what}: ${e?.message ?? e}`);
    return null;
  }
}

async function cleanup() {
  if (!boardId || deleted) return;
  const body = JSON.stringify({ board: boardId });
  try {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(`${base}/api/boards.delete`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-canvas-board": boardId },
      body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    clearTimeout(timer);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    deleted = true;
    ok(`deleted board ${boardName}`);
  } catch (e) {
    failed = true;
    line("FAIL", `delete board ${boardName || "(made by this run)"}: ${e?.message ?? e}`);
  }
}

const suffix = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
boardName = `deploy-check-${suffix}`;
project = `deploycheck-${suffix}`;

try {
  // 1. Health.
  await step("health", async () => {
    const answer = await request("/health", { expect: 200, timeout: 10_000 });
    const health = jsonOf(answer, "/health");
    if (health.ok !== true || health.service !== "napkin-canvas") throw new Error(`unexpected answer ${JSON.stringify(health).slice(0, 200)}`);
    ok(`health: ${health.service} ${health.version ?? ""} answered in ${ms(answer.ms)}`);
  });
  if (failed) throw new Error("stopped after health");

  // 2. Make a board and a project of our own.
  await step("make board and project", async () => {
    const made = await op("boards.create", { name: boardName }, { boardHeader: false });
    boardId = made.json.board?.id;
    if (typeof boardId !== "string" || !/^[0-9a-f]{12}$/.test(boardId)) throw new Error("answer has no board id");
    const proj = await op("projects.create", { name: project });
    if (proj.json.ok !== true || proj.json.name !== project) throw new Error(`unexpected answer ${JSON.stringify(proj.json).slice(0, 200)}`);
    ok(`made board ${boardName} and project ${project}`);
  });
  if (failed) throw new Error("stopped before page");

  // 3. Make a page.
  await step("make a page", async () => {
    const made = await op("artboard.create", {
      path: "first.html",
      title: "Deploy check",
      viewport: [1920, 1080],
      body: `<!doctype html><style>html,body{margin:0;width:100%;height:100%;background:#f5f1e8;font-family:sans-serif;display:grid;place-items:center}h1{font-size:96px;color:#17324d}</style><h1>Deploy check</h1>`,
    }, { project });
    pageId = made.json.id ?? made.json.cardId;
    if (typeof pageId !== "string" || !pageId) throw new Error(`artboard.create gave no card id: ${JSON.stringify(made.json).slice(0, 250)}`);
    const look = await op("board.get", {}, { project });
    if (!Array.isArray(look.json.cards) || !look.json.cards.some((c) => c.id === pageId)) throw new Error("the new page is not on the board");
    ok(`made page first.html as card ${pageId}`);
  });
  if (failed) throw new Error("stopped before pictures");

  // 4. No token: 401 on /api, /render, /media and /export.
  await step("refusal without a token", async () => {
    const cases = [
      ["/api", "/api/board.get", "POST", "{}"],
      ["/render", `/render/${project}/${pageId}?scale=1&board=${boardId}`, "GET", undefined],
      ["/media", `/media/${project}/photo.png?board=${boardId}`, "GET", undefined],
      ["/export", `/export/${project}/check.pdf?board=${boardId}`, "GET", undefined],
    ];
    for (const [label, path, method, body] of cases) {
      const answer = await request(path, { method, headers: body ? { "content-type": "application/json" } : {}, body, expect: 401, timeout: 10_000 });
      const saidJson = jsonOf(answer, label);
      if (saidJson.authRequired !== true || saidJson.error !== "Authentication required") throw new Error(`${label}: unexpected 401 body ${JSON.stringify(saidJson).slice(0, 200)}`);
      if (answer.res.headers.has("x-canvas-board")) throw new Error(`${label}: 401 named a board`);
    }
    ok("without a token: /api, /render, /media, /export all answer 401 Authentication required");
  });

  // 5. First picture and ten later pictures.
  await step("picture times", async () => {
    const path = `/render/${project}/${pageId}?scale=1&board=${boardId}`;
    const first = await request(path, { headers: auth, expect: 200, timeout: 30_000 });
    checkPng(first, 1920, 1080, "first picture");
    const later = [];
    for (let i = 0; i < 10; i++) {
      const one = await request(path, { headers: auth, expect: 200, timeout: 20_000 });
      checkPng(one, 1920, 1080, `picture ${i + 2}`);
      later.push(one.ms);
    }
    const sorted = [...later].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const total = later.reduce((a, b) => a + b, 0);
    ok(`first picture 1920x1080 in ${ms(first.ms)}, ${mb(first.bytes.length)}; 10 later: median ${ms(median)}, slowest ${ms(sorted.at(-1))}, average ${ms(total / later.length)}`);
  });

  // 6. A 2x picture.
  await step("2x picture", async () => {
    const answer = await request(`/render/${project}/${pageId}?scale=2&board=${boardId}`, { headers: auth, expect: 200, timeout: 35_000 });
    checkPng(answer, 3840, 2160, "2x picture");
    ok(`2x picture 3840x2160 in ${ms(answer.ms)}, ${mb(answer.bytes.length)}`);
  });

  // 7. A page with a 12-megapixel photo made here.
  await step("12-megapixel photo page", async () => {
    const photo = makePhotoPng(4000, 3000);
    const put = await request(`/files/${project}/photo.png?board=${boardId}`, { method: "PUT", headers: auth, body: photo, expect: 200, timeout: 30_000 });
    const written = jsonOf(put, "PUT photo.png");
    if (written.bytes !== photo.length || written.revision !== sha256(photo)) throw new Error("PUT photo.png answered with the wrong size or revision");
    const made = await op("artboard.create", {
      path: "photo.html",
      title: "12 MP photo",
      viewport: [1920, 1080],
      body: `<!doctype html><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}img{display:block;width:100%;height:100%;object-fit:cover}</style><img src="photo.png" alt="12 megapixel test photo">`,
    }, { project });
    photoId = made.json.id ?? made.json.cardId;
    if (typeof photoId !== "string" || !photoId) throw new Error("photo page gave no card id");
    const answer = await request(`/render/${project}/${photoId}?scale=1&board=${boardId}`, { headers: auth, expect: 200, timeout: 40_000 });
    checkPng(answer, 1920, 1080, "photo page picture");
    ok(`12 MP photo 4000x3000 ${mb(photo.length)} uploaded, page drew 1920x1080 in ${ms(answer.ms)} (${mb(answer.bytes.length)})`);
  });

  // 8. PDF.
  await step("PDF", async () => {
    const answer = await request(`/export/${project}/check.pdf?cardIds=${encodeURIComponent(pageId)}&board=${boardId}`, { headers: auth, expect: 200, timeout: 30_000 });
    const type = answer.res.headers.get("content-type") ?? "";
    if (!type.startsWith("application/pdf")) throw new Error(`content-type is ${type || "missing"}`);
    if (!answer.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("answer does not start with %PDF-");
    if (answer.res.headers.get("x-canvas-pdf-pages") !== "1") throw new Error(`x-canvas-pdf-pages is ${answer.res.headers.get("x-canvas-pdf-pages")}`);
    ok(`PDF one page in ${ms(answer.ms)}, ${answer.bytes.length} bytes`);
  });

  // 9. An event in an already open stream.
  await step("open event stream", async () => {
    const marker = `stream-${suffix}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), remaining(8000));
    const url = `${base}/api/events?project=${encodeURIComponent(project)}&board=${boardId}`;
    let reader;
    try {
      const res = await fetch(url, { headers: auth, signal: ctrl.signal });
      if (res.status !== 200) throw new Error(`stream: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) throw new Error("stream: content-type is not text/event-stream");
      reader = res.body.getReader();
      const before = performance.now();
      await op("card.add", { kind: "note", text: marker }, { project, timeout: 10_000 });
      const decoder = new TextDecoder();
      let buffer = "", found = null;
      while (!found) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          if (!block.includes(marker)) continue;
          const event = /^event: (.+)$/m.exec(block)?.[1] ?? "(unnamed)";
          found = { event, took: performance.now() - before };
        }
      }
      if (!found) throw new Error("stream ended or gave no matching event");
      ok(`open stream got event "${found.event}" with the new note in ${ms(found.took)}`);
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("no matching event arrived in the stream in time");
      throw e;
    } finally {
      clearTimeout(timer);
      ctrl.abort();
      try { await reader?.cancel(); } catch {}
    }
  });

  // 10. A 14 MB file there and back.
  await step("14 MB file", async () => {
    const size = 14 * 1024 * 1024, bytes = patternedBytes(size), digest = sha256(bytes);
    const put = await request(`/files/${project}/big.png?board=${boardId}`, { method: "PUT", headers: auth, body: bytes, expect: 200, timeout: 35_000 });
    const written = jsonOf(put, "PUT big.png");
    if (written.bytes !== size || written.revision !== digest) throw new Error("PUT big.png answered with the wrong size or revision");
    const read = await op("file.read", { path: "big.png", encoding: "base64" }, { project, timeout: 40_000 });
    if (read.json.bytes !== size || read.json.revision !== digest) throw new Error("file.read answered with the wrong size or revision");
    if (typeof read.json.content !== "string") throw new Error("file.read has no content");
    const back = Buffer.from(read.json.content, "base64");
    if (back.length !== size || sha256(back) !== digest) throw new Error("the bytes that came back differ");
    ok(`14 MB file: PUT in ${ms(put.ms)}, file.read in ${ms(read.ms)}, bytes match ${digest.slice(0, 12)}...`);
  });

  // 11. Twenty operations at the same time.
  await step("20 operations at once", async () => {
    const started = performance.now();
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      op("card.add", { kind: "note", text: `parallel-${suffix}-${i}` }, { project, timeout: 20_000 })
    ));
    const took = performance.now() - started;
    const ids = new Set(all.map((one) => one.json.id));
    if (ids.size !== 20) throw new Error(`only ${ids.size} of 20 cards have distinct ids`);
    const look = await op("board.get", {}, { project });
    const texts = new Set((look.json.cards ?? []).map((c) => c.text).filter(Boolean));
    for (let i = 0; i < 20; i++) if (!texts.has(`parallel-${suffix}-${i}`)) throw new Error(`note ${i} is not on the board`);
    ok(`20 operations at the same time: 20 of 20 answered 200 in ${ms(took)}, all 20 notes are on the board`);
  });

  // 12. A stranger learns no board id.
  await step("stranger learns no board id", async () => {
    const wrong = "wrong-token-0123456789abcdef";
    const cases = [
      ["POST", `/api/board.get?board=${boardId}`, "{}", null, 401],
      ["POST", "/api/board.get", "{}", wrong, 401],
      ["POST", "/api/boards.list", "{}", null, 401],
      ["POST", `/mcp?board=${boardId}`, "{}", null, 401],
      ["POST", `/mcp?board=${boardId}`, "{}", wrong, 401],
      ["GET", `/render/${project}/${pageId}?scale=1&board=${boardId}`, undefined, null, 401],
      ["GET", `/media/${project}/photo.png?board=${boardId}`, undefined, null, 401],
      ["GET", `/export/${project}/check.pdf?board=${boardId}`, undefined, null, 401],
      ["POST", `/?board=${boardId}`, "{}", null, 405],
      ["POST", `/?board=${boardId}`, "{}", wrong, 405],
      ["GET", `/?board=${boardId}`, undefined, null, 200],
      ["GET", `/api/auth/me?board=${boardId}`, undefined, null, 200],
    ];
    for (const [method, path, body, wrongToken, expect] of cases) {
      const headers = body ? { "content-type": "application/json" } : {};
      if (wrongToken) headers.authorization = `Bearer ${wrongToken}`;
      const answer = await request(path, { method, headers, body, expect, timeout: 10_000 });
      if (answer.res.headers.has("x-canvas-board")) throw new Error(`${method} ${path} sent x-canvas-board to a stranger`);
      for (const [name, value] of answer.res.headers) if (value.includes(boardId)) throw new Error(`${method} ${path} put the board id in header ${name}`);
      if (answer.bytes.toString("utf8").includes(boardId)) throw new Error(`${method} ${path} put the board id in the body`);
    }
    ok(`stranger checks: ${cases.length} answers without or with a wrong token contain no board id`);
  });

  // 13. The address for agents: its tools, and a picture through one of them.
  await step("/mcp for agents", async () => {
    const ask = async (method, params) => {
      const headers = { ...auth, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
      const answer = await request(`/mcp?agent=Check&board=${boardId}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), expect: 200 });
      const text = answer.bytes.toString("utf8"), data = text.startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data: {")).at(-1)?.slice(6);
      const { result, error } = JSON.parse(data ?? "{}");
      if (!result) throw new Error(`${method}: ${JSON.stringify(error)?.slice(0, 200)}`);
      return { result, ms: answer.ms };
    };
    const { tools } = (await ask("tools/list")).result;
    if (tools.length !== 38) throw new Error(`${tools.length} tools, not 38`);
    const { result, ms: took } = await ask("tools/call", { name: "artboard_shot", arguments: { cardId: pageId, project } });
    if (result.isError || result.content[1]?.type !== "image") throw new Error(`artboard_shot: ${JSON.stringify(result).slice(0, 200)}`);
    ok(`/mcp: 38 tools, and a picture through artboard_shot in ${ms(took)}`);
  });
} catch {
  // The failing step already printed its reason.
} finally {
  await cleanup();
}

if (!failed) {
  const took = performance.now() - START;
  if (took > 60_000) {
    failed = true;
    line("FAIL", `total time ${ms(took)} is not under a minute`);
  } else ok(`all checks passed in ${(took / 1000).toFixed(1)} s`);
}
if (failed) {
  info(`failed after ${((performance.now() - START) / 1000).toFixed(1)} s`);
  process.exitCode = 1;
}
