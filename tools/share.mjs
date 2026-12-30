#!/usr/bin/env node
// Makes, lists and withdraws view-only links to a board. docs/SHARE-LINKS.md says what a visitor sees.
//
//   TISSUE_TOKEN=... node tools/share.mjs new [LABEL] --url URL [--project NAME] [--board NAME]
//   TISSUE_TOKEN=... node tools/share.mjs list --url URL
//   TISSUE_TOKEN=... node tools/share.mjs withdraw ID --url URL
//
// A link is shown once, when it is made: the server keeps only its hash.

import { parseArgs } from 'node:util'

const USAGE = `Usage: node tools/share.mjs new [LABEL] | list | withdraw ID   --url URL [--project NAME] [--board NAME]
The token comes from the environment variable TISSUE_TOKEN, never from the command line.`

let said
try {
  said = parseArgs({ allowPositionals: true, options: { url: { type: 'string' }, project: { type: 'string', default: 'default' }, board: { type: 'string' } } })
} catch (why) {
  console.error(`${why.message}\n${USAGE}`)
  process.exit(2)
}
const { values: { url, project, board }, positionals: [what, word = '', ...more] } = said
const token = (process.env.TISSUE_TOKEN ?? '').trim()
if (!url || !token || more.length || !['new', 'list', 'withdraw'].includes(what) || (what === 'withdraw' && !word)) {
  console.error(USAGE)
  process.exit(2)
}

async function call(op, body) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(board && { 'x-canvas-board': board }) }
  const answer = await fetch(new URL(`/api/${op}?project=${encodeURIComponent(project)}`, url), { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
  const text = await answer.text()
  if (!answer.ok) throw new Error(`${op}: ${answer.status} ${text.slice(0, 300)}`)
  return JSON.parse(text)
}

try {
  if (what === 'new') {
    const { share, url: link } = await call('share.create', { label: word })
    console.log(`${link}\nIts id is ${share.id}. The link is not shown again.`)
  } else if (what === 'list') {
    const { shares } = await call('share.list', {})
    for (const s of shares) console.log(`${s.id}  ${new Date(s.createdAtMs).toISOString().slice(0, 16)}  ${s.project}  ${s.label}`)
    if (!shares.length) console.log('no links')
  } else {
    await call('share.withdraw', { id: word })
    console.log(`${word} no longer works`)
  }
} catch (why) {
  console.error(`error: ${why.message}`)
  process.exit(1)
}
