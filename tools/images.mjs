#!/usr/bin/env node
// Looks after the uploaded images of all boards in the bucket tissue-images. docs/DEPLOY.md says when.
//
//   TISSUE_TOKEN=... node tools/images.mjs copy --url URL [--board NAME]
//   TISSUE_TOKEN=... node tools/images.mjs back --url URL [--board NAME]
//
// `copy` copies each image that the bucket does not have, and compares every byte of those that it has with what was uploaded.
// `back` brings each image that is only in the bucket back into SQLite, before an older version of the Worker is deployed.
// Both may be stopped and repeated at any time. Exit code 0: all is well; 1: something is not; 2: wrong use.

import { parseArgs } from 'node:util'

const USAGE = `Usage: node tools/images.mjs copy | back   --url URL [--board NAME]
The token comes from the environment variable TISSUE_TOKEN, never from the command line.`

let said
try {
  said = parseArgs({ allowPositionals: true, options: { url: { type: 'string' }, board: { type: 'string' } } })
} catch (why) {
  console.error(`${why.message}\n${USAGE}`)
  process.exit(2)
}
const { values: { url, board: only }, positionals: [what, ...more] } = said
const token = (process.env.TISSUE_TOKEN ?? '').trim()
if (!url || !token || more.length || !['copy', 'back'].includes(what)) {
  console.error(USAGE)
  process.exit(2)
}

async function call(op, body) {
  const answer = await fetch(new URL(`/api/${op}`, url), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
  const text = await answer.text()
  if (!answer.ok) throw new Error(`${op}: ${answer.status} ${text.slice(0, 300)}`)
  return JSON.parse(text)
}

const COUNTS = ['images', 'bytes', 'inBoth', 'onlyInBucket', 'moved', 'movedBytes', 'strays']
const none = () => Object.fromEntries(COUNTS.map((name) => [name, 0]))
const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`
const line = (n) => `${n.images} images, ${mb(n.bytes)}; ${n.moved} ${what === 'copy' ? 'copied to the bucket' : 'brought back'}, ${mb(n.movedBytes)}; in both ${n.inBoth}, only in the bucket ${n.onlyInBucket}${n.strays ? `; ${n.strays} unknown objects, which go in 30 days` : ''}`

/** All steps of one board. */
async function walk(id) {
  const sum = none(), wrong = []
  for (let after = 0; after !== null;) {
    const step = await call(`images.${what}`, { board: id, after })
    for (const name of COUNTS) sum[name] += step[name]
    wrong.push(...step.mismatches)
    after = step.after
  }
  return { sum, wrong }
}

let failed = 0
try {
  const { boards } = await call('boards.list', {}), all = none()
  const chosen = only ? boards.filter((b) => b.id === only || b.name.toLowerCase() === only.toLowerCase()) : boards
  if (!chosen.length) throw new Error(only ? `there is no board ${JSON.stringify(only)}` : 'there are no boards')
  let mismatches = 0
  for (const { id, name } of chosen) {
    try {
      const { sum, wrong } = await walk(id)
      console.log(`${name} (${id}): ${line(sum)}`)
      for (const { path, why } of wrong) console.log(`  MISMATCH ${path}: ${why}`)
      for (const count of COUNTS) all[count] += sum[count]
      mismatches += wrong.length
    } catch (why) {
      // The others are looked at all the same.
      failed++
      console.log(`${name} (${id}): NOT DONE, ${why.message}`)
    }
  }
  console.log(`\n${chosen.length} boards: ${line(all)}\nmismatches: ${mismatches}; boards not done: ${failed}`)
  const missing = all.onlyInBucket || failed || mismatches
  if (what === 'back') console.log(missing ? 'Do NOT go back to an older version yet: some images are not in SQLite.' : only ? 'All images of this board are in SQLite. Do NOT go back to an older version before the same is said without --board.' : 'All images are in SQLite: an older version can take over.')
  const { noBoard } = only ? { noBoard: [] } : await call('images.copy', {})
  if (noBoard.length) console.log(`The bucket has objects of ${noBoard.length} boards that are not there any more (docs/DEPLOY.md):\n  ${noBoard.join('\n  ')}`)
  // `back` is about SQLite: what is in both was compared by `copy`.
  if (what === 'back' ? missing : mismatches || failed) process.exitCode = 1
} catch (why) {
  console.error(`error: ${why.message}`)
  process.exitCode = 1
}
