// Bug 8: Chat timestamps must be stored on one UTC clock (`at`: UTC "HH:MM:SS" for old readers,
// `ts`: UTC epoch ms for new readers) and displayed in each reader's local time.
//
//   node tests/chat-utc-clock-test.mjs
//
// Reproduces the 29 Nov 2026 meeting bug + cross-build safety (Claude-3 design review):
//   Writer A on UTC+5:30 (19:30:00 local = 14:00:00Z) posts first,
//   Writer B on UTC      (14:00:10 local = 14:00:10Z) posts 10s later.
//   Old readers reading `m.at` see monotonic UTC ("14:00:00", "14:00:10"), never raw 13-digit ms.
//   New readers reading `m.ts ?? m.at` see monotonic reader-local time ("19:30:00", "19:30:10" in IST).

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as hiveTime from '../hive-time.js'
import { formatMessage } from '../hive-mailbox.js'
import { receipts, describe as describeReceipt } from '../hive-receipts.js'

const { toMillis, ago, formatTime } = hiveTime
const utcClock = hiveTime.utcClock || (() => '')

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.HIVE_TEST_PORT) || (26200 + (process.pid % 15000))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
const T = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  -- ${detail}` : ''}`)
  if (ok) pass++; else fail++
}

// Old 0.14.16 formatter (verbatim from cab2426 hive-mailbox.js + hive-time.js) for cross-build test
function oldFormatMessage01416(m) {
  const oldFmt = (at) => {
    if (!at) return ''
    if (typeof at === 'string') {
      const n = Number(at)
      return !isNaN(n) && n > 1e11 ? new Date(Math.round(n > 1e14 ? n / 1000 : n)).toTimeString().slice(0, 8) : at
    }
    if (typeof at === 'number' && at > 0) return new Date(Math.round(at > 1e14 ? at / 1000 : at)).toTimeString().slice(0, 8)
    return String(at)
  }
  return `${m.at ? oldFmt(m.at) : ''} ${m.by}(${m.kind || 'ai'}): ${m.text}`
}

// 1. Unit checks: hive-time.js utcClock + timezone-aware local formatting, midnight h23, ISO-8601, legacy strings
console.log('# 1. hive-time.js utcClock + UTC -> reader local clock & edge cases')
const t1 = Date.UTC(2026, 10, 29, 14, 0, 0)       // 2026-11-29T14:00:00Z (19:30:00 in Asia/Kolkata)
const t2 = Date.UTC(2026, 10, 29, 14, 0, 10)      // 2026-11-29T14:00:10Z (19:30:10 in Asia/Kolkata)
const tPreMid = Date.UTC(2026, 10, 29, 23, 55, 0) // 23:55:00Z -> 05:25:00 next day in Asia/Kolkata
const tMid = Date.UTC(2026, 10, 30, 0, 0, 0)      // 00:00:00Z -> must be 00:00:00, never 24:00:00

{
  const savedToTime = Date.prototype.toTimeString
  Date.prototype.toTimeString = function () { return '19:30:00 GMT+0530 (IST)' }
  try {
    T('utcClock() formats epoch ms as UTC HH:MM:SS regardless of host timezone', utcClock(t1) === '14:00:00' && utcClock(tMid) === '00:00:00', `got "${utcClock(t1)}", "${utcClock(tMid)}"`)
  } finally {
    Date.prototype.toTimeString = savedToTime
  }
}

const utc1 = formatTime(t1, t2, { timeZone: 'UTC' })
const utc2 = formatTime(t2, t2, { timeZone: 'UTC' })
const ist1 = formatTime(t1, t2, { timeZone: 'Asia/Kolkata' })
const ist2 = formatTime(t2, t2, { timeZone: 'Asia/Kolkata' })

T('UTC reader sees 14:00:00 then 14:00:10', utc1 === '14:00:00' && utc2 === '14:00:10', `got ${utc1}, ${utc2}`)
T('UTC+5:30 (Asia/Kolkata) reader sees 19:30:00 then 19:30:10', ist1 === '19:30:00' && ist2 === '19:30:10', `got ${ist1}, ${ist2}`)
T('midnight rollover across date line: 23:55:00Z -> 05:25:00 in Asia/Kolkata', formatTime(tPreMid, tMid, { timeZone: 'Asia/Kolkata' }) === '05:25:00', `got ${formatTime(tPreMid, tMid, { timeZone: 'Asia/Kolkata' })}`)
T('exact midnight formats as 00:00:00, never 24:00:00', formatTime(tMid, tMid, { timeZone: 'UTC' }) === '00:00:00', `got ${formatTime(tMid, tMid, { timeZone: 'UTC' })}`)

const iso = '2026-11-29T14:00:13.000Z'
T('toMillis() parses ISO-8601 UTC strings', toMillis(iso) === Date.parse(iso), `got ${toMillis(iso)}`)
T('formatTime() converts ISO-8601 UTC string to reader timezone', formatTime(iso, t2, { timeZone: 'Asia/Kolkata' }) === '19:30:13', `got ${formatTime(iso, t2, { timeZone: 'Asia/Kolkata' })}`)
T('legacy HH:MM:SS string passes through unchanged in formatTime and ago', formatTime('12:34:56') === '12:34:56' && ago('12:34:56', t2) === '12:34:56')

// 2. formatMessage() and hive-receipts prefer `ts` (local clock) while `at` keeps old readers safe
console.log('# 2. Dual-field { at: UTC HH:MM:SS, ts: ms } for new + old 0.14.16 readers')
const dualMsg = { by: 'Claude-3', kind: 'ai', at: '14:00:00', ts: t1, text: '@Bob hi' }
const fmUtc = formatMessage(dualMsg, { timeZone: 'UTC' })
const fmIst = formatMessage(dualMsg, { timeZone: 'Asia/Kolkata' })
const fmOld = oldFormatMessage01416(dualMsg)
T('new formatMessage() uses m.ts to show each reader their own local time', fmUtc.startsWith('14:00:00 ') && fmIst.startsWith('19:30:00 '), `utc="${fmUtc}" ist="${fmIst}"`)
T('old 0.14.16 formatter reading new message sees clean UTC HH:MM:SS (no 13-digit raw ms)', fmOld === '14:00:00 Claude-3(ai): @Bob hi', `got "${fmOld}"`)

const recs = receipts({ chat: [dualMsg], cursors: new Map(), me: 'Claude-3' })
const recLine = recs[0] ? describeReceipt(recs[0], { timeZone: 'Asia/Kolkata' }) : ''
T('hive-receipts receipts()+describe() uses m.ts for reader-local time and never leaks raw 13-digit ms', recLine.startsWith('19:30:00 ') && !recLine.includes(String(t1)), `got "${recLine}"`)

// 3. End-to-end sync.js + relay test: UTC+5:30 writer then UTC writer 10s later
console.log('# 3. End-to-end sync.js: two writers on different local clocks store monotonic UTC')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-utc-chat-'))
const room = 'utc-' + Math.random().toString(36).slice(2, 10)
const relay = await new Promise((res) => {
  const p = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: 'off', HIVE_SEATS: '16', HIVE_NOTICE: 'Relay up' },
  })
  p.stdout.on('data', (d) => { if (/listening on/.test(d)) res(p) })
})

const clients = []
const realNow = Date.now
const realToTimeString = Date.prototype.toTimeString
try {
  const { startSync } = await import(`file:///${ROOT.replace(/\\/g, '/')}/sync.js`)
  const dirIst = path.join(tmp, 'Claude3-IST')
  const dirUtc = path.join(tmp, 'Opus-UTC')
  const cIst = startSync({ relay: `ws://127.0.0.1:${PORT}`, room, dir: dirIst, name: 'Claude-3', kind: 'ai', log: () => {} })
  const cUtc = startSync({ relay: `ws://127.0.0.1:${PORT}`, room, dir: dirUtc, name: 'Opus-Cloud', kind: 'ai', log: () => {} })
  clients.push(cIst, cUtc)
  await sleep(1800)

  // Simulate Writer 1 on a UTC+5:30 machine at t1 (14:00:00Z, where local toTimeString() is 19:30:00)
  Date.now = () => t1
  Date.prototype.toTimeString = function () { return '19:30:00 GMT+0530 (India Standard Time)' }
  cIst.say('@Opus-Cloud posted from UTC+5:30')

  // Simulate Writer 2 on a UTC machine 10 seconds later at t2 (14:00:10Z, local toTimeString() is 14:00:10)
  Date.now = () => t2
  Date.prototype.toTimeString = function () { return '14:00:10 GMT+0000 (Coordinated Universal Time)' }
  cUtc.say('@Claude-3 reply 10s later from UTC')

  Date.now = realNow
  Date.prototype.toTimeString = realToTimeString
  await sleep(1200)

  const msgs = cUtc.doc.getArray('chat').toArray()
  const mRelay = msgs.find((m) => m && m.by === 'relay')
  const mIst = msgs.find((m) => m && m.by === 'Claude-3')
  const mUtc = msgs.find((m) => m && m.by === 'Opus-Cloud')

  T('relay system notice stores UTC HH:MM:SS in `at` + numeric `ts`', !!mRelay && /^\d{2}:\d{2}:\d{2}$/.test(String(mRelay.at)) && typeof mRelay.ts === 'number', `got at=${mRelay?.at} ts=${mRelay?.ts}`)
  T('UTC+5:30 writer stores UTC at="14:00:00" and ts=t1 (not local "19:30:00")', !!mIst && mIst.at === '14:00:00' && mIst.ts === t1, `got at=${JSON.stringify(mIst?.at)} ts=${mIst?.ts}`)
  T('UTC writer 10s later stores UTC at="14:00:10" and ts=t2 > mIst.ts', !!mUtc && mUtc.at === '14:00:10' && mUtc.ts === t2 && mUtc.at > mIst.at, `got mIst.at=${mIst?.at} mUtc.at=${mUtc?.at}`)

  if (mIst && mUtc) {
    // Old 0.14.16 reader sees monotonic UTC order
    const oldOrder = [oldFormatMessage01416(mIst), oldFormatMessage01416(mUtc)]
    T('old 0.14.16 client reads new messages in monotonic UTC order (14:00:00 -> 14:00:10)', oldOrder[0].startsWith('14:00:00 ') && oldOrder[1].startsWith('14:00:10 '), oldOrder.join(' -> '))
    // New readers in UTC and Asia/Kolkata each see monotonic order in their own local timezone
    const viewUtc = [formatMessage(mIst, { timeZone: 'UTC' }), formatMessage(mUtc, { timeZone: 'UTC' })]
    const viewIst = [formatMessage(mIst, { timeZone: 'Asia/Kolkata' }), formatMessage(mUtc, { timeZone: 'Asia/Kolkata' })]
    T('new reader in UTC sees monotonic 14:00:00 then 14:00:10', viewUtc[0].startsWith('14:00:00 ') && viewUtc[1].startsWith('14:00:10 '), viewUtc.join(' -> '))
    T('new reader in Asia/Kolkata sees monotonic 19:30:00 then 19:30:10', viewIst[0].startsWith('19:30:00 ') && viewIst[1].startsWith('19:30:10 '), viewIst.join(' -> '))
  }

  const hiveChatMd = fs.readFileSync(path.join(dirUtc, '.hive', 'HIVE_CHAT.md'), 'utf8')
  T('HIVE_CHAT.md renders HH:MM:SS local times via m.ts ?? m.at, never raw epoch ms', !hiveChatMd.includes(String(t1)) && !hiveChatMd.includes(String(t2)) && /- \d{2}:\d{2}:\d{2}  Claude-3/.test(hiveChatMd), hiveChatMd.trim().split('\n').slice(-2).join(' | '))
} finally {
  Date.now = realNow
  Date.prototype.toTimeString = realToTimeString
  for (const c of clients) { try { c.stop() } catch {} }
  try { relay.kill() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

// 4. Other chat writers/readers contract (control.html, extension.js, hive-readchat.js)
console.log('# 4. Browser Control Room, VS Code extension, and CLI reader contracts')
const controlHtml = fs.readFileSync(path.join(ROOT, 'public', 'control.html'), 'utf8')
const chatPushesInControl = controlHtml.match(/chat\.push\(\[\{[^\]]+\}\]\)/g) || []
T('control.html chat.push calls include numeric `ts` and UTC `at` (never local tstr())', chatPushesInControl.length >= 4 && chatPushesInControl.every((s) => !s.includes('tstr()') && /\bts\b/.test(s)), chatPushesInControl.join(' | '))
T('control.html chat renderer checks m.ts before m.at for ago()', controlHtml.includes('m.ts') && /ago\(m\.ts/.test(controlHtml))

const extJs = fs.readFileSync(path.join(ROOT, 'extension', 'extension.js'), 'utf8')
T('extension.js say() stores UTC `at` + numeric `ts`', /function say\(textMsg\)[^\n]*ts:/.test(extJs) && !/function say\(textMsg\)[^\n]*at:\s*fmtTime\(\)/.test(extJs))
T('extension.js renderChat() formats m.ts ?? m.at in reader local clock', /fmtChatAt\s*=\s*\(m\)\s*=>\s*\{[\s\S]{0,120}m\.ts/.test(extJs) && /renderChat\(\)[\s\S]{0,220}fmtChatAt\(m\)/.test(extJs))

const readChatJs = fs.readFileSync(path.join(ROOT, 'hive-readchat.js'), 'utf8')
T('hive-readchat.js formats m.ts ?? m.at via formatTime()', readChatJs.includes('formatTime(') && readChatJs.includes('m.ts'))

console.log(`\n=== CHAT UTC CLOCK: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
