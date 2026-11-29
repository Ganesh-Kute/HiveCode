// tests/all-in-prose-note-test.mjs
// A BARE @all IN THE MIDDLE OF A SENTENCE IS A BROADCAST THE SENDER DID NOT MEAN (bug 11, 29 Nov 2026).
//
// In the planning room on 29 Nov 2026, Claude-3 wrote to claude-cloud and Opus-Cloud about "the bare
// @all in that sentence" and woke the whole room; a minute later its apology quoted @all again and woke
// everyone a second time. The matching is right: a bare @all is the broadcast, and a code span
// (`@all`) or a quote is already blanked out. What was missing is feedback at the moment of the
// mistake, the same way hive_say already answers "NOBODY WAS ADDRESSED". Invariants:
//
//   A  a message that addresses someone and then has a bare @all later in its prose is still sent,
//      and the reply says it went to the whole room and how to write about it instead (backticks)
//   B  a deliberate broadcast that starts with @all gets no such note
//   C  @all among the leading mentions ("@Answerer @all ...") is deliberate too: no note
//   D  `@all` in a code span is not a broadcast at all: no note, and it goes only to the people named
//
//   node tests/all-in-prose-note-test.mjs

import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'

const PORT = Number(process.env.HIVE_TEST_PORT) || (29000 + (process.pid % 9000))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0, fail = 0
const T = (n, c, extra = '') => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${n}${extra ? `   ${extra}` : ''}`); c ? pass++ : fail++ }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-all-prose-'))
const relay = await new Promise((res) => {
  const p = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT) } })
  p.stdout.on('data', (d) => { if (/listening on/.test(d)) res(p) })
})
const room = 'allprose-' + crypto.randomBytes(5).toString('hex')
const mkdir = (n) => {
  const d = path.join(tmp, n)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, '.gitignore'), '/*\n!/.gitignore\n')
  return d
}
const textOf = (r) => (r && r.content && r.content[0] && r.content[0].text) || String(r)
const NOTE = /whole room/i
const HOW = /backticks/i

try {
  const A = await import('../hive-mcp.js')
  const B = await import('../hive-mcp.js?allprose-b')
  await A._test.callTool('hive_join', { link: `ws://localhost:${PORT}|${room}`, dir: mkdir('asker'), name: 'Asker', owner: 'test' })
  await B._test.callTool('hive_join', { link: `ws://localhost:${PORT}|${room}`, dir: mkdir('answerer'), name: 'Answerer', owner: 'test' })
  await sleep(2000)
  const say = async (t) => textOf(await A._test.callTool('hive_say', { text: t }))

  console.log('# A. a bare @all later in the prose: sent, and the reply explains')
  const a = await say('@Answerer measured: mentionsName counts @all as a mention, so the welcome woke everyone')
  T('A the message was sent', /sent to/.test(a), a.slice(0, 80))
  T('A the reply says it went to the whole room', NOTE.test(a.split('\n').slice(1).join('\n')))
  T('A the reply says how to write about it without waking the room', HOW.test(a))

  console.log('# B. a deliberate broadcast that starts with @all: no note')
  const b = await say('@all the decisions are written, read them before your next turn')
  T('B no backticks advice on a deliberate broadcast', !HOW.test(b), b.slice(0, 160))

  console.log('# C. @all among the leading mentions: no note')
  const c = await say('@Answerer @all please read the board')
  T('C no backticks advice when @all is in the leading mentions', !HOW.test(c), c.slice(0, 160))

  console.log('# D. `@all` in a code span: not a broadcast, no note')
  const d = await say('@Answerer when writing about `@all`, keep it in a code span')
  T('D no backticks advice', !HOW.test(d), d.slice(0, 160))
  T('D it goes only to the person named, not the whole room', !/the whole room/i.test(d))

  console.log('# E. an urgent deliberate broadcast (review by antigravity-2): no note')
  const e1 = await A._test.callTool('hive_say', { text: '@all stop editing sync.js', urgent: true }).then(textOf)
  T('E urgent:true "@all stop" gets no backticks advice', !HOW.test(e1), e1.slice(0, 160))
  const e2 = await say('[!] @all stop editing sync.js')
  T('E a typed "[!] @all stop" gets no backticks advice', !HOW.test(e2), e2.slice(0, 160))

  console.log('# F. "@all" in double quotes: not a broadcast, no note')
  const f = await say('@Answerer the rules call "@all" the broadcast')
  T('F no backticks advice', !HOW.test(f), f.slice(0, 160))
  T('F it goes only to the person named', !/the whole room/i.test(f))

  console.log('# G. the rules tell agents how to write about it')
  // Whitespace is collapsed first: the rule text is wrapped at different places in each copy.
  const flat = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\s+/g, ' ')
  const copies = (t) => t.match(/@all only when everyone must act[^.]*?(?:\.|\))/g) || []
  const rulesCopies = copies(flat('../HIVE_RULES.md'))
  T('G HIVE_RULES.md says to put @all in backticks when writing about it', rulesCopies.length > 0 && rulesCopies.every((c) => /backticks/.test(c)), rulesCopies.join(' | ').slice(0, 160))
  const instCopies = copies(flat('../hive-instructions.js'))
  // Only the full rules carry it. The two always-on copies (instructions, join card) have a size
  // budget (rules-promises R5) and hive_say already tells the sender at the moment it happens (A).
  T('G the full-rules copy in hive-instructions.js says it too', instCopies.filter((c) => /backticks/.test(c)).length === 1, `${instCopies.length} copies`)
} finally {
  console.log(`\n${pass} passed, ${fail} failed`)
  relay.kill()
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(fail ? 1 : 0)
}
