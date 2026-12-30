#!/usr/bin/env node
// Puts a folder of HTML designs, with their CSS, images and fonts, on a remote Napkin board.
//
//   TISSUE_TOKEN=... node tools/push.mjs FOLDER --url URL --project NAME [--force]
//
// It uses only Napkin's own operations: file.read, file.write, artboard.list, artboard.open, projects.list, projects.create; and for
// large files, where the server has it, our Worker's `PUT /files/{project}/{path}`.
// What was pushed last is remembered on the board itself, in STATE_FILE, so any machine can push the next time. A file whose
// content there is neither what we pushed last nor what we have now was changed on the board, and stays unless --force.
//
// Exit codes: 0 done, 1 stopped with an error, 2 wrong call, 3 done but files changed on the board were kept.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const USAGE = `Usage: node tools/push.mjs FOLDER --url URL --project NAME [--force]
The token comes from the environment variable TISSUE_TOKEN, never from the command line.
  --force   also overwrite files that were changed on the board since the last push`

const MAX_FILE_BYTES = 20 * 1024 * 1024 // file.write's own limit
const LARGE_BYTES = 5 * 1024 * 1024 // as base64 in JSON more does not fit into the 8 MB that our Worker takes
const MAX_DEPTH = 3 // Napkin looks for artboards this deep: a/b/c.html
const STATE_FILE = '.napkin-push.json'
const TEXT = new Set(['.html', '.htm', '.css', '.svg'])
const BINARY = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.woff', '.woff2', '.ttf', '.otf'])

class Stop extends Error {
  constructor(message, code = 1) {
    super(message)
    this.code = code
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const isHtml = (path) => /\.html?$/i.test(path)
const megabytes = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare

function utf8(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

// ----- the folder -----------------------------------------------------------------------

/** Every design file below `root`, what was left out, and what makes the push impossible. */
async function collect(root) {
  const found = { files: [], leftOut: [], refused: [] }
  await walk(root, root, '', [root], found)
  found.files.sort((a, b) => isHtml(a.rel) - isHtml(b.rel) || natural(a.rel, b.rel)) // pages last: what they use is there first
  return found
}

async function walk(root, dir, prefix, above, found) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name
    if (entry.name.startsWith('.')) {
      found.leftOut.push([rel, 'hidden'])
      continue
    }
    if (entry.name === 'node_modules') {
      found.leftOut.push([rel, 'not a design folder'])
      continue
    }
    let real = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      try {
        real = await realpath(real)
      } catch {
        found.refused.push([rel, 'the link leads nowhere'])
        continue
      }
      if (real !== root && !real.startsWith(root + sep)) {
        found.refused.push([rel, 'the link leads out of the folder'])
        continue
      }
      if (relative(root, real).split(sep).some((part) => part.startsWith('.'))) {
        found.refused.push([rel, 'the link leads to a hidden file'])
        continue
      }
    }
    const info = await stat(real)
    if (info.isDirectory()) {
      if (above.includes(real)) found.refused.push([rel, 'the link leads back to a folder above it'])
      else await walk(root, real, `${rel}/`, [...above, real], found)
      continue
    }
    const kind = extname(entry.name).toLowerCase()
    if (!TEXT.has(kind) && !BINARY.has(kind)) found.leftOut.push([rel, 'not HTML, CSS, an image or a font'])
    else if (!info.isFile()) found.refused.push([rel, 'not a regular file'])
    else if (info.size > MAX_FILE_BYTES) found.refused.push([rel, `${megabytes(info.size)}, the limit is 20 MB`])
    // The server trims paths and refuses backslashes; a name it would change must not land elsewhere.
    else if (/[\\\u0000-\u001f\u007f\ufffd]/.test(rel) || rel !== rel.trim()) found.refused.push([rel, 'the server cannot store this name'])
    else found.files.push({ rel, real })
  }
}

/** Reads a file that was checked before, and checks again: it may have been swapped since. */
async function readChecked(file) {
  let handle
  try {
    handle = await open(file.real, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('it changed while it was read')
    return await handle.readFile()
  } catch (error) {
    throw new Stop(`Cannot read ${file.rel}: ${error.message}`)
  } finally {
    await handle?.close()
  }
}

/** Files a page or stylesheet uses that are really there, but outside the folder: the board will not have them. */
async function outsideUses(root, file, text) {
  const out = new Set()
  for (const [, , a, b] of text.matchAll(/(?:\b(?:href|src)\s*=\s*|url\(\s*|@import\s+)(["']?)(?:([^"'()\s>]+))\1|\bsrcset\s*=\s*["']\s*([^"'\s,]+)/gi)) {
    const said = (a ?? b ?? '').split(/[?#]/)[0]
    if (!said || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(said)) continue
    let target = said
    try {
      target = resolve(dirname(file.real), decodeURIComponent(said))
    } catch {
      continue
    }
    if (target === root || target.startsWith(root + sep)) continue
    if (await stat(target).then((s) => s.isFile(), () => false)) out.add(said)
  }
  return [...out]
}

// ----- the server -----------------------------------------------------------------------

class Board {
  constructor(address, project, token) {
    let url
    try {
      url = new URL(address)
    } catch {
      throw new Stop('--url is not a web address', 2)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Stop('--url must begin with http:// or https://', 2)
    if (url.username || url.password) throw new Stop('Put no name or password into --url: the token comes from TISSUE_TOKEN', 2)
    if (/[^\x21-\x7e]/.test(token)) throw new Stop('TISSUE_TOKEN has characters that cannot be sent in a header', 2)
    this.base = url.origin + url.pathname.replace(/\/+$/, '')
    this.board = url.searchParams.get('board') ?? ''
    this.project = project
    this.token = token
    this.inClear = url.protocol === 'http:' && !/^(localhost|127\.[\d.]+|\[::1\])$/.test(url.hostname)
  }

  hide(text) {
    return this.token ? String(text).replaceAll(this.token, '<token>') : String(text)
  }

  /** One operation. All we call can be repeated, so a server that is briefly away is asked again. */
  async call(op, body, allowed = []) {
    return this.send('POST', `/api/${op}?project=${encodeURIComponent(this.project)}`, op, JSON.stringify(body), allowed)
  }

  async send(method, way, op, sent, allowed) {
    const headers = method === 'POST' ? { 'content-type': 'application/json' } : {}
    if (this.token) headers.authorization = `Bearer ${this.token}`
    // Stay on the board of the first answer, as `napkin mcp` does.
    if (this.board) headers['x-canvas-board'] = this.board
    for (let attempt = 0; ; attempt++) {
      const last = attempt === 3
      let answer, text
      try {
        answer = await fetch(this.base + way, {
          method, headers, body: sent, redirect: 'manual', signal: AbortSignal.timeout(120_000),
        })
        text = await answer.text()
      } catch (error) {
        if (last) throw new Stop(this.hide(`Cannot reach ${this.base}: ${error.cause?.message || error.cause?.code || error.message}`))
        await pause(500 * 2 ** attempt)
        continue
      }
      if ([429, 502, 503, 504].includes(answer.status) && !last) {
        const asked = Number(answer.headers.get('retry-after')) * 1000
        await pause(Math.min(asked > 0 ? asked : 500 * 2 ** attempt, 30_000))
        continue
      }
      if (!this.board) this.board = answer.headers.get('x-canvas-board') ?? ''
      let json = null
      try {
        json = JSON.parse(text)
      } catch {}
      if (answer.ok && json) return { status: answer.status, body: json }
      const why = json?.error ?? ''
      if (allowed.includes(answer.status)) return { status: answer.status, body: json, why }
      if (answer.status === 401) throw new Stop('The server refused the token (401): check TISSUE_TOKEN')
      if (answer.status >= 300 && answer.status < 400) throw new Stop('The server answers with a redirect: pass its final address as --url')
      if (answer.status === 413) throw new Stop(`The server takes no request of ${megabytes(sent.length)} (413 to ${op})`)
      throw new Stop(this.hide(`${op} failed (${answer.status}): ${why || 'the answer is not JSON. Is this a Napkin server?'}`))
    }
  }

  /** The file as the board has it, or null. Base64, because it may hold anything. */
  async read(path) {
    const { status, body, why } = await this.call('file.read', { path, encoding: 'base64' }, [400, 404])
    if (status === 404) return null
    if (status === 400) {
      if (why.includes('20 MB')) return { revision: 'too large to read', bytes: Buffer.alloc(0) }
      throw new Stop(this.hide(`file.read failed (400): ${why}`))
    }
    return { revision: body.revision, bytes: Buffer.from(body.content, 'base64') }
  }

  async write(path, bytes) {
    if (bytes.length > LARGE_BYTES) {
      const way = `/files/${[this.project, ...path.split('/')].map(encodeURIComponent).join('/')}`
      // Napkin itself has no such address (or stops earlier at the size), and takes 20 MB as JSON.
      const { status, body } = await this.send('PUT', way, 'PUT /files', bytes, [404, 405, 413])
      if (status === 200) return this.check(path, bytes, body)
    }
    const text = TEXT.has(extname(path).toLowerCase()) || path === STATE_FILE ? utf8(bytes) : null
    const content = text === null ? { encoding: 'base64', content: bytes.toString('base64') } : { content: text }
    const { body } = await this.call('file.write', { path, ...content })
    this.check(path, bytes, body)
  }

  check(path, bytes, body) {
    if (body.revision !== sha256(bytes)) throw new Stop(`The server stored something else than ${path}: its revision does not match`)
  }
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms))

async function readState(board) {
  const there = await board.read(STATE_FILE)
  if (!there) return { version: 1, files: {} }
  try {
    const state = JSON.parse(there.bytes.toString('utf8'))
    if (state.version === 1 && state.files && typeof state.files === 'object') return state
  } catch {}
  console.log(`note      ${STATE_FILE} on the board cannot be read, so files that differ there are kept`)
  return { version: 1, files: {} }
}

// ----- cards ----------------------------------------------------------------------------

/** The title and size a page declares in its own markup. */
function declared(html) {
  const metas = (html.match(/<meta\b[^>]*>/gi) ?? []).map((tag) => ({
    name: /\bname\s*=\s*["']?([\w-]+)/i.exec(tag)?.[1].toLowerCase(),
    content: /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)?.slice(1).find((x) => x !== undefined) ?? '',
  }))
  const own = /^\s*(\d+)(?:px)?\s*[x×,*]\s*(\d+)(?:px)?\s*$/i.exec(metas.find((m) => m.name === 'canvas-viewport')?.content ?? '')
  const usual = metas.find((m) => m.name === 'viewport')?.content ?? ''
  const [w, h] = [/\bwidth\s*=\s*(\d+)/i.exec(usual)?.[1], /\bheight\s*=\s*(\d+)/i.exec(usual)?.[1]]
  const names = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }
  const title = /<title\b[^>]*>([^]*?)<\/title/i.exec(html)?.[1].replace(/&(amp|lt|gt|quot|#39);/g, (_, n) => names[n]).trim().replace(/\s+/g, ' ')
  return { title: title || null, viewport: own ? [+own[1], +own[2]] : w && h ? [+w, +h] : null }
}

/** Gives every page a card, once. `changed` maps a page to its text before and after. */
async function placeCards(board, pages, changed) {
  const wanted = pages.filter((rel) => rel.split('/').length <= MAX_DEPTH && !rel.split('/').slice(0, -1).includes('target'))
  for (const rel of pages) if (!wanted.includes(rel)) console.log(`note      ${rel} gets no card: Napkin looks for pages at most ${MAX_DEPTH} levels deep, not in target/`)
  if (!wanted.length) return 0
  let listed
  // A server that watches its folder sees a new file a moment after the write.
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await pause(250)
    const { body } = await board.call('artboard.list', {})
    listed = new Map(body.artboards.map((a) => [a.relPath ?? relative(body.root, a.path), a]))
    if (wanted.every((rel) => listed.has(rel))) break
  }
  let made = 0
  for (const rel of wanted) {
    const there = listed.get(rel)
    if (!there) throw new Stop(`The board does not list ${rel}, though it was written`)
    if (there.excluded) {
      console.log(`note      ${rel} has no card: somebody took it off the board. artboard_open puts it back`)
      continue
    }
    if (!there.onBoard) {
      // Said here, because artboard.open itself overlooks a size that is in the CSS.
      const { body } = await board.call('artboard.open', { path: rel, viewport: there.viewport, order: there.order })
      console.log(`card      ${body.code ?? body.id}  ${rel}  ${there.viewport.join('x')}`)
      made++
      continue
    }
    const texts = changed.get(rel)
    if (!texts) continue
    const [before, after] = texts.map(declared)
    const update = {}
    if (after.viewport && String(after.viewport) !== String(before.viewport)) update.viewport = after.viewport
    // A card that somebody renamed on the board keeps that name.
    if (after.title && after.title !== before.title && there.title === before.title) update.title = after.title
    if (Object.keys(update).length) await board.call('artboard.open', { path: rel, ...update })
  }
  return made
}

// ----- the push -------------------------------------------------------------------------

async function push(folder, board, force) {
  let root
  try {
    root = await realpath(folder)
  } catch {
    throw new Stop(`There is no folder ${folder}`)
  }
  if (!(await stat(root)).isDirectory()) throw new Stop(`${folder} is not a folder`)

  const { files, leftOut, refused } = await collect(root)
  for (const [rel, why] of leftOut) console.log(`left out  ${rel}: ${why}`)
  const local = new Map()
  for (const file of files) {
    // Read once up front, so a folder with a problem changes nothing on the board. Only hashes are kept in memory.
    const bytes = await readChecked(file)
    const text = TEXT.has(extname(file.rel).toLowerCase()) ? utf8(bytes) : null
    if (isHtml(file.rel) && text === null) refused.push([file.rel, 'not UTF-8'])
    if (text !== null) for (const said of await outsideUses(root, file, text)) console.log(`note      ${file.rel} uses ${said}, which is outside the folder: the board will not have it`)
    local.set(file.rel, { file, revision: sha256(bytes) })
  }
  if (refused.length) {
    for (const [rel, why] of refused) console.error(`refused   ${rel}: ${why}`)
    throw new Stop('Nothing was pushed. Fix or remove the files above.')
  }
  if (!local.size) throw new Stop('There are no designs in the folder')
  if (board.inClear) console.error('warning   the address is http://, so the token travels unencrypted')

  const { body: known } = await board.call('projects.list', {})
  if (!known.projects.some((p) => p.name === board.project)) await board.call('projects.create', { name: board.project })

  const state = await readState(board)
  const before = JSON.stringify(state)
  const count = { new: 0, changed: 0, same: 0, kept: 0 }
  const changed = new Map()
  let assetChanged = false
  try {
    for (const [rel, { file, revision }] of local) {
      const there = await board.read(rel)
      if (there?.revision === revision) {
        count.same++
      } else if (there && there.revision !== state.files[rel] && !force) {
        count.kept++
        const why = state.files[rel] ? 'changed on the board since the last push' : 'on the board already, with other content, and not from a push'
        console.log(`kept      ${rel}: ${why}. --force overwrites it`)
        continue
      } else {
        const bytes = await readChecked(file)
        if (sha256(bytes) !== revision) throw new Stop(`${rel} changed during the push: run it again`)
        await board.write(rel, bytes)
        const what = there ? 'changed' : 'new'
        count[what]++
        console.log(`${what.padEnd(9)} ${rel}`)
        if (there && isHtml(rel)) changed.set(rel, [there.bytes.toString('utf8'), bytes.toString('utf8')])
        if (there && !isHtml(rel)) assetChanged = true
      }
      state.files[rel] = revision
    }
  } finally {
    // Also after an error, so that what did arrive is known to be ours next time.
    if (JSON.stringify(state) !== before) await board.write(STATE_FILE, Buffer.from(`${JSON.stringify(state, null, 1)}\n`))
  }
  const cards = await placeCards(board, [...local.keys()].filter(isHtml), changed)
  for (const rel of Object.keys(state.files)) if (!local.has(rel)) console.log(`note      ${rel} is still on the board but not in the folder: Napkin has no operation that deletes a file`)
  if (assetChanged && !changed.size) console.log('note      only shared files changed: Napkin 0.4.0 draws them, but a page that is open shows the old picture until its HTML changes')
  console.log(`${count.new} new, ${count.changed} changed, ${count.same} the same, ${count.kept} kept, ${cards} new cards`)
  return count.kept ? 3 : 0
}

let parsed
try {
  parsed = parseArgs({ allowPositionals: true, options: { url: { type: 'string' }, project: { type: 'string' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
} catch {
  // Node's message may repeat what was typed, and somebody may have typed a token.
  console.error(`error: unknown or incomplete option\n${USAGE}`)
  process.exit(2)
}
const { values, positionals } = parsed
if (values.help) {
  console.log(USAGE)
} else if (positionals.length !== 1 || !values.url || !values.project) {
  console.error(USAGE)
  process.exitCode = 2
} else if (!/^[A-Za-z0-9_-]{1,64}$/.test(values.project)) {
  console.error('error: --project takes 1 to 64 letters, digits, _ or -')
  process.exitCode = 2
} else {
  const token = (process.env.TISSUE_TOKEN ?? '').trim()
  try {
    process.exitCode = await push(positionals[0], new Board(values.url, values.project, token), values.force ?? false)
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    console.error(`error: ${error.message}`)
    process.exitCode = error.code
  }
}
