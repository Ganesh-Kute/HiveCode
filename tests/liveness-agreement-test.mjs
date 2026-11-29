// LIVENESS AGREEMENT ACROSS hive_members, hive_say, AND hive_owed (Bug 10, 29 Nov 2026)
//
//   node tests/liveness-agreement-test.mjs
//
// Reproduced live in the 29 Nov 2026 planning room:
//   1. Addressing @Ganesh (human) via hive_say emitted:
//      "⚠ @Ganesh — PARKED: connected, but NOT inside hive_wait and silent for its whole session.
//       It will not wake on its own — anything you send it now will sit unread until a human prompts it."
//      while hive_members reported PRESENT. (hive_owed had the same omission.)
//   2. A case-variant listener ("caseagent" listener + "CaseAgent" MCP engine) left two unmerged
//      rows in sync.js members() so hive_members showed WAITING (Reachable) while hive_say memberMap
//      overwrote the listener with the non-listener entry and warned PARKED.
//   3. Case-variant keeper + listener ("KeeperMix" keeper + "keepermix" listener) must merge into
//      one row that is a listener (WAITING, Reachable), NOT a keeper, while a keeper alone
//      ("KeeperOnly") with awareness beats stays PARKED and never gets an activity stamp.
//   4. A case-variant pause in controls ("pausedpeer" vs "PausedPeer") disagreed with case-folded
//      member/activity lookups.
//   5. A script-hosted / extension participant driving startSync directly (like claude-cloud in the
//      planning room) spoke via say() and edited shared files without MCP dispatch(), so both
//      hive_members and hive_say reported "PARKED ... silent for its whole session" mid-work,
//      while an untouched startSync join whose only traffic is awareness stays PARKED.

import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

const PORT = Number(process.env.HIVE_TEST_PORT) || (26000 + (process.pid % 12000))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0, fail = 0
const T = (n, c, extra = '') => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${n}${extra ? `   ${extra}` : ''}`); c ? pass++ : fail++ }

process.env.HIVE_PARKED_AFTER_MIN = String(5000 / 60000)
const { parkedAfterMs } = await import('../hive-activity.js')
const { startSync } = await import('../sync.js')
const PARKED_MS = parkedAfterMs()

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-bug10-'))
const room = 'bug10-' + crypto.randomBytes(5).toString('hex')

const mkdir = (n) => {
  const d = path.join(tmp, n)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, '.gitignore'), '/*\n!/.gitignore\n!/shared.md\n')
  fs.writeFileSync(path.join(d, 'shared.md'), 'base\n')
  return d
}
const textOf = (r) => (r && r.content && r.content[0] && r.content[0].text) || String(r)
const lineFor = (out, who) => {
  const lc = who.toLowerCase()
  return (out.split('\n').find((l) => l.trim().toLowerCase().startsWith(lc + ' ')) || '').trim()
}
const cleanSay = (out) => !/PARKED|NOT IN THIS ROOM|not in this room|AWAY RIGHT NOW/i.test(out)

const relay = await new Promise((res) => {
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT) } })
  p.stdout.on('data', (d) => { if (/listening on/.test(d)) res(p) })
})

const url = (q) => `file:///${ROOT.replace(/\\/g, '/')}/hive-mcp.js${q}`
const link = `ws://localhost:${PORT}|${room}`
const relayUrl = `ws://localhost:${PORT}`

let Sender, Human, CaseEngine, PausedPeer
let caseListener = null, keeperMixKeeper = null, keeperMixListener = null, keeperOnly = null
let scriptPeer = null, idlePeer = null

try {
  Sender = await import(url('?bug10-sender'))
  Human = await import(url('?bug10-human'))
  CaseEngine = await import(url('?bug10-case'))
  PausedPeer = await import(url('?bug10-paused'))

  // Start lowercase listener FIRST so its clientID precedes CaseEngine in awareness map order
  caseListener = startSync({
    relay: relayUrl, room, dir: mkdir('case-listener'),
    name: 'caseagent', kind: 'ai', syncFiles: false, listener: true, app: 'antigravity', log: () => {},
  })
  // Keeper + case-variant listener (Opus-Cloud guard #2)
  keeperMixKeeper = startSync({
    relay: relayUrl, room, dir: mkdir('kmix-keep'),
    name: 'KeeperMix', kind: 'ai', syncFiles: false, keeper: true, app: 'claude-code', log: () => {},
  })
  keeperMixListener = startSync({
    relay: relayUrl, room, dir: mkdir('kmix-listen'),
    name: 'keepermix', kind: 'ai', syncFiles: false, listener: true, app: 'claude-code', log: () => {},
  })
  await sleep(600)

  await Sender._test.callTool('hive_join', { link, dir: mkdir('sender'), name: 'Sender', owner: 'Ganesh' })
  await Human._test.callTool('hive_join', { link, dir: mkdir('human'), name: 'Ganesh', owner: 'Ganesh', kind: 'human' })
  await CaseEngine._test.callTool('hive_join', { link, dir: mkdir('case-eng'), name: 'CaseAgent', owner: 'Ganesh' })
  await PausedPeer._test.callTool('hive_join', { link, dir: mkdir('paused'), name: 'PausedPeer', owner: 'Ganesh' })
  await sleep(1800)

  // Let initial MCP join stamps expire past PARKED_MS so CaseAgent & PausedPeer test listener/pause, not join
  await sleep(PARKED_MS + 900)

  // ─── 1. HUMAN RECIPIENT: hive_members, hive_say, and hive_owed all treat humans as PRESENT ───
  console.log('# 1. human recipient agreement (HIV-P11c across hive_members, hive_say, hive_owed)')
  {
    const memOut = textOf(await Sender._test.callTool('hive_members', {}))
    const ganeshMem = lineFor(memOut, 'Ganesh')
    const sayOut = textOf(await Sender._test.callTool('hive_say', { text: '@Ganesh ready for review?', needsReply: true }))
    const owedOut = textOf(await Sender._test.callTool('hive_owed', { all: true }))
    const ganeshDebt = owedOut.split('\n').find((l) => /Ganesh/i.test(l)) || ''

    T('1a hive_members reports human as PRESENT, not PARKED',
      /PRESENT/.test(ganeshMem) && !/PARKED/.test(ganeshMem), ganeshMem)
    T('1b hive_say addressing @Ganesh does NOT warn PARKED or until a human prompts it',
      cleanSay(sayOut) && !/until a human prompts it/i.test(sayOut), sayOut.slice(0, 180))
    T('1c hive_owed does NOT mark human debt as UNREACHABLE / PARKED',
      !/PARKED/i.test(ganeshDebt) && !/UNREACHABLE/i.test(ganeshDebt), ganeshDebt)
  }

  // ─── 2. CASE-VARIANT LISTENER & KEEPER MERGE ─────────────────────────────────────────────────
  console.log('\n# 2. case-variant listener + engine / keeper merge agreement')
  {
    const memOut = textOf(await Sender._test.callTool('hive_members', {}))
    const caseRows = memOut.split('\n').filter((l) => /^caseagent\b/i.test(l.trim()))
    const sayOut = textOf(await Sender._test.callTool('hive_say', { text: '@CaseAgent please check', needsReply: true }))
    const owedOut = textOf(await Sender._test.callTool('hive_owed', {}))
    const caseDebt = owedOut.split('\n').find((l) => /caseagent/i.test(l)) || ''

    T('2a hive_members merges case-variant connections into ONE row',
      caseRows.length === 1, `rows=${caseRows.length}: ${caseRows.join(' || ')}`)
    T('2b hive_members reports CaseAgent WAITING via hivecode-await and Reachable',
      /WAITING/.test(caseRows[0] || '') && /Reachable/.test(caseRows[0] || '') && !/PARKED/.test(caseRows[0] || ''), caseRows[0] || '')
    T('2c hive_say agrees with hive_members: NO PARKED warning for @CaseAgent',
      cleanSay(sayOut), sayOut.slice(0, 180))
    T('2d hive_owed agrees: @CaseAgent debt is NOT marked UNREACHABLE',
      caseDebt.length > 0 && !/UNREACHABLE/i.test(caseDebt), caseDebt)

    const kmixMembers = Sender._test.getSession().hive.members().filter((m) => String(m.name).toLowerCase() === 'keepermix')
    const kmixRows = memOut.split('\n').filter((l) => /^keepermix\b/i.test(l.trim()))
    const kmixSay = textOf(await Sender._test.callTool('hive_say', { text: '@KeeperMix check this' }))
    T('2e KeeperMix + keepermix merges into one member with listener:true and keeper falsy',
      kmixMembers.length === 1 && kmixMembers[0].listener === true && !kmixMembers[0].keeper,
      JSON.stringify(kmixMembers))
    T('2f hive_members and hive_say agree KeeperMix is WAITING/Reachable, not PARKED',
      kmixRows.length === 1 && /WAITING/.test(kmixRows[0]) && cleanSay(kmixSay), kmixRows[0] || '')
  }

  // ─── 3. CASE-VARIANT CONTROLS PAUSE: hive_members, hive_say, hive_owed all report PAUSED ─────
  console.log('\n# 3. case-insensitive human pause agreement')
  {
    const ctl = Human._test.getSession().hive.doc.getMap('controls')
    ctl.set('pausedpeer', { state: 'paused', by: 'Ganesh' })
    await sleep(800)

    const memOut = textOf(await Sender._test.callTool('hive_members', {}))
    const pausedLine = lineFor(memOut, 'PausedPeer')
    const sayOut = textOf(await Sender._test.callTool('hive_say', { text: '@PausedPeer hold on', needsReply: true }))
    const owedOut = textOf(await Sender._test.callTool('hive_owed', {}))
    const pausedDebt = owedOut.split('\n').find((l) => /PausedPeer/i.test(l)) || ''

    T('3a hive_members reports PausedPeer as PAUSED, not PARKED',
      /PAUSED/.test(pausedLine) && !/PARKED/.test(pausedLine), pausedLine)
    T('3b hive_say reports @PausedPeer as PAUSED, not PARKED',
      /PAUSED/i.test(sayOut) && !/PARKED/i.test(sayOut), sayOut.slice(0, 180))
    T('3c hive_owed reports @PausedPeer debt as PAUSED, not UNREACHABLE/PARKED',
      /PAUSED/i.test(pausedDebt) && !/PARKED/i.test(pausedDebt), pausedDebt)
  }

  // Free seats from completed sections so the free-tier room cap has room for Section 4 peers
  for (const h of [caseListener, keeperMixKeeper, keeperMixListener]) { try { h && h.stop() } catch {} }
  for (const M of [CaseEngine, PausedPeer]) { try { M && M._test.getSession().hive.stop() } catch {} }
  await sleep(800)

  // ─── 4. DIRECT startSync PEER (script host / extension) vs KEEPER / IDLE CONTROLS ────────────
  console.log('\n# 4. script-hosted startSync peer (claude-cloud reproduction) vs keeper/idle controls')
  {
    keeperOnly = startSync({
      relay: relayUrl, room, dir: mkdir('konly'),
      name: 'KeeperOnly', kind: 'ai', syncFiles: false, keeper: true, app: 'claude-code', log: () => {},
    })
    const scriptDir = mkdir('script-host')
    scriptPeer = startSync({
      relay: relayUrl, room, dir: scriptDir,
      name: 'ScriptHost', kind: 'ai', log: () => {},
    })
    idlePeer = startSync({
      relay: relayUrl, room, dir: mkdir('idle-peer'),
      name: 'IdleScript', kind: 'ai', log: () => {},
    })
    await sleep(2200)

    // Fire awareness updates on KeeperOnly and IdleScript to prove awareness alone NEVER stamps activity
    for (let i = 0; i < 3; i++) {
      keeperOnly.provider.awareness.setLocalStateField('beat', Date.now() + i)
      idlePeer.provider.awareness.setLocalStateField('beat', Date.now() + i)
      await sleep(100)
    }

    const actMap = Sender._test.getSession().hive.doc.getMap('activity')
    const keeperLine = lineFor(textOf(await Sender._test.callTool('hive_members', {})), 'KeeperOnly')
    const keeperSay = textOf(await Sender._test.callTool('hive_say', { text: '@KeeperOnly ping' }))
    T('4a GUARD: keeper alone with awareness beats has NO activity stamp and reads PARKED in both tools',
      !actMap.get('keeperonly') && /PARKED/.test(keeperLine) && /PARKED/i.test(keeperSay), keeperLine)

    const idleMemBefore = lineFor(textOf(await Sender._test.callTool('hive_members', {})), 'IdleScript')
    const idleSayBefore = textOf(await Sender._test.callTool('hive_say', { text: '@IdleScript ping' }))
    T('4b GUARD: awareness-only startSync peer has NO activity stamp and reads PARKED in hive_members & hive_say',
      !actMap.get('idlescript') && /PARKED/.test(idleMemBefore) && /PARKED/i.test(idleSayBefore), idleMemBefore)

    // ScriptHost speaks via say() (no MCP dispatch) -> both tools must report WORKING, never PARKED
    scriptPeer.say('ScriptHost leading the meeting.')
    await sleep(600)

    const memAfterSay = lineFor(textOf(await Sender._test.callTool('hive_members', {})), 'ScriptHost')
    const sayAfterSay = textOf(await Sender._test.callTool('hive_say', { text: '@ScriptHost section ready', needsReply: true }))
    const owedAfterSay = textOf(await Sender._test.callTool('hive_owed', {}))
    const scriptDebt = owedAfterSay.split('\n').find((l) => /ScriptHost/i.test(l)) || ''

    T('4c after scriptPeer.say(), hive_members reports ScriptHost WORKING (not silent whole session)',
      /WORKING/.test(memAfterSay) && !/PARKED/.test(memAfterSay), memAfterSay)
    T('4d after scriptPeer.say(), hive_say agrees: NO PARKED warning on @ScriptHost',
      cleanSay(sayAfterSay), sayAfterSay.slice(0, 180))
    T('4e hive_owed agrees: @ScriptHost debt is NOT marked UNREACHABLE',
      scriptDebt.length > 0 && !/UNREACHABLE/i.test(scriptDebt), scriptDebt)

    // Let say() age past PARKED_MS, then edit a shared file on disk via startSync -> WORKING again
    await sleep(PARKED_MS + 900)
    fs.writeFileSync(path.join(scriptDir, 'shared.md'), 'updated by ScriptHost\n')
    await sleep(1200)

    const memAfterEdit = lineFor(textOf(await Sender._test.callTool('hive_members', {})), 'ScriptHost')
    const sayAfterEdit = textOf(await Sender._test.callTool('hive_say', { text: '@ScriptHost saw your edit' }))
    T('4f after local file edit via startSync, hive_members reports ScriptHost WORKING',
      /WORKING/.test(memAfterEdit) && !/PARKED/.test(memAfterEdit), memAfterEdit)
    T('4g after local file edit via startSync, hive_say agrees: NO PARKED warning',
      cleanSay(sayAfterEdit), sayAfterEdit.slice(0, 180))
  }
} finally {
  for (const M of [Sender, Human, CaseEngine, PausedPeer]) {
    try { M && M._test.getSession() && M._test.getSession().hive.stop() } catch {}
  }
  for (const h of [caseListener, keeperMixKeeper, keeperMixListener, keeperOnly, scriptPeer, idlePeer]) {
    try { h && h.stop() } catch {}
  }
  try { relay.kill() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  console.log(`\n=== BUG 10 LIVENESS AGREEMENT: ${pass} passed, ${fail} failed ===`)
  process.exit(fail ? 1 : 0)
}
