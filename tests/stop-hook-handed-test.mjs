// Bug 3 (MEETING.md, 29 Nov 2026): the Stop hook blocked the turn on a message the agent had
// already been handed (by its listener or by hive_check) or had already answered, and on `@all`
// broadcasts, saying it "arrived while you were working". Claude-3 measured it 5 times out of 5 on
// Claude Code for Windows, 0.14.16. Root cause, read in hive-stop-hook.js obligations(): the mail
// branch blocks on every mention missing from the hook's own fingerprint list. It never looks at
// what the agent was handed, never looks for a later reply, and counts a broadcast as mail.
//
// What the hook may now treat as NEW mail: a message that names this agent directly, that sits past
// what the agent was handed (its MCP's read cursor, or its listener's cursor), and that the agent has
// not answered since. A message that is handed but unanswered is still a debt (unansweredFor) and
// keeps its one nudge, worded as a debt, never as new mail.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { decide } from '../hive-stop-hook.js'
import { armedFile, awaitDir } from '../hive-listen.js'

let pass = 0, fail = 0
const T = (name, cond, info = '') => { if (cond) { pass++; console.log('  ok   ' + name) } else { fail++; console.log('  FAIL ' + name + (info ? '   ' + String(info).slice(0, 300) : '')) } }
const section = (s) => console.log('\n# ' + s)

const chat = (...lines) => ['# Hive Chat — header', '', ...lines].join('\n')
let clock = 0
const line = (by, text, kind = 'ai') => { clock++; return `- 19:${String(10 + Math.floor(clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}  ${by} (${kind}): ${text}` }
const NEW = 'arrived while you were working'
const run = (o) => decide({ tasks: '', me: 'Ada', seen: 0, taskBlocks: 0, ...o })

section('B3 unit: what counts as new mail')
{
  // B3a: the listener (or hive_check) handed it over and the agent answered: nothing to block on.
  const c = chat(line('Eve', '@Ada the suite is red, can you look?'), line('Ada', '@Eve looking now'))
  const d = run({ chat: c, handedAt: 1 })
  T('B3a handed over and answered: the turn may end', d.block === false, d.reason)

  // B3b: answered, though no cursor says it was handed (the agent read HIVE_CHAT.md, say).
  const d2 = run({ chat: c })
  T('B3b answered after it arrived: not new mail', !(d2.block && String(d2.reason).includes(NEW)), d2.reason)
  T('B3b and nothing else blocks either', d2.block === false, d2.reason)

  // B3c: a broadcast is not a reply owed by this agent, and its listener delivers it.
  const d3 = run({ chat: chat(line('Eve', '@all decisions are in MEETING.md')) })
  T('B3c an `@all` broadcast does not block the turn', d3.block === false, d3.reason)

  // B3d: handed over and NOT answered: a debt, nudged once, worded as a debt, never as new mail.
  const q = chat(line('Eve', '@Ada can you take the lock test?'))
  const d4 = run({ chat: q, handedAt: 1 })
  T('B3d handed over, not answered: never called new mail', !String(d4.reason || '').includes(NEW), d4.reason)
  T('B3d but still nudged once as a question owed a reply', d4.block === true && /waiting on a reply/.test(d4.reason), d4.reason)
  const d4b = run({ chat: q, handedAt: 1, handled: d4.handled, nudged: d4.nudged, seen: d4.seen })
  T('B3d and only once', d4b.block === false, d4b.reason)

  // B3e: a direct question nobody handed over and nobody answered: blocks, once (unchanged).
  const d5 = run({ chat: q })
  T('B3e not handed, not answered: blocks as new mail', d5.block === true && d5.reason.includes(NEW), d5.reason)
  const d5b = run({ chat: q, handled: d5.handled, nudged: d5.nudged, seen: d5.seen })
  T('B3e and only once', d5b.block === false, d5b.reason)

  // B3f (Claude-3's edge case): a plain instruction, no "?", from someone the agent spoke to last.
  // unansweredFor does not count it as owed, so if the hook dropped it too, the agent could end its
  // turn having never seen it. It arrived after everything handed: the hook shows it.
  const e = chat(line('Ada', '@Eve I will take the clock bug'), line('Eve', '@Ada take the lock test as well'))
  const d6 = run({ chat: e, handedAt: 1 })
  T('B3f a plain instruction past the hand-over is shown (never by neither)', d6.block === true && d6.reason.includes('take the lock test'), d6.reason)

  // B3g: the hand-over covers only what was handed. A later mention is still new.
  const g = chat(line('Eve', '@Ada first, can you look?'), line('Ada', '@Eve yes'), line('Sam', '@Ada second one: can you review?'))
  const d7 = run({ chat: g, handedAt: 2 })
  T('B3g a mention after the hand-over still blocks', d7.block === true && d7.reason.includes('second one'), d7.reason)
  T('B3g and the handed, answered one is not quoted', !d7.reason.includes('first, can you look'), d7.reason)

  // B3h: a reply names the sender. A reply to someone else does not discharge it.
  const h = chat(line('Eve', '@Ada can you look?'), line('Ada', '@Sam unrelated'))
  const d8 = run({ chat: h })
  T('B3h a reply to someone else does not count as answering: still new mail', d8.block === true && d8.reason.includes(NEW), d8.reason)
  // B3h2: a broadcast from the agent answers everyone (the rule unansweredFor already follows).
  const d8b = run({ chat: chat(line('Eve', '@Ada can you look?'), line('Ada', '@all on it, Eve: looking now')) })
  T('B3h2 a broadcast from the agent counts as answering', d8b.block === false, d8b.reason)

  // B3i: a cursor past the end belongs to a rebuilt room and must not hide anything.
  const d9 = run({ chat: q, handedAt: 50 })
  T('B3i a hand-over count past the end of chat is ignored', d9.block === true && d9.reason.includes(NEW), d9.reason)

  // B3j: a broadcast that also names the agent directly is direct mail.
  const d10 = run({ chat: chat(line('Eve', '@all heads up, and @Ada can you take the lock?')) })
  T('B3j `@all` plus a direct @Ada still blocks', d10.block === true, d10.reason)
}

section('B3 end to end: the hook reads what the agent was handed from disk')
{
  const HOOK = new URL('../hive-stop-hook.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-stophanded-'))
  const env = { TEMP: t, TMPDIR: t }
  const proj = path.join(t, 'proj'), roomDir = path.join(t, 'room')
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(path.join(roomDir, '.hive'), { recursive: true })
  fs.writeFileSync(path.join(roomDir, '.hive.json'), JSON.stringify({ relay: 'ws://127.0.0.1:9', room: 'r1' }))
  const session = (extra = {}) => fs.writeFileSync(path.join(proj, '.hive-mcp-session.json'), JSON.stringify({ dir: roomDir, name: 'Ada', owner: 'G', hiveDir: '.hive', ...extra }))
  const setChat = (...lines) => fs.writeFileSync(path.join(roomDir, '.hive', 'HIVE_CHAT.md'), chat(...lines) + '\n')
  // A listener running in this session, so the listener order never decides the outcome here.
  fs.mkdirSync(path.dirname(armedFile('Ada', 'r1', env)), { recursive: true })
  const armed = () => fs.writeFileSync(armedFile('Ada', 'r1', env), JSON.stringify({ pid: process.pid, at: Date.now(), beat: Date.now(), synced: true, session: 'S1' }))
  const listenerCursor = (at) => { fs.mkdirSync(awaitDir('Ada', env), { recursive: true }); fs.writeFileSync(path.join(awaitDir('Ada', env), '.await-cursor-r1.json'), JSON.stringify({ v: 2, frontier: {}, at, head: '' })) }
  const noListenerCursor = () => { try { fs.rmSync(path.join(awaitDir('Ada', env), '.await-cursor-r1.json')) } catch { } }
  const hook = () => {
    try { fs.rmSync(path.join(proj, '.hive-stop-hook.json')) } catch { }
    armed()
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: proj, session_id: 'S1' }), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 })
    let out = null; try { out = JSON.parse(r.stdout) } catch { }
    return { out, raw: r.stdout }
  }
  const q = line('Eve', '@Ada the suite is red, can you look?')

  setChat(q)
  session(); noListenerCursor()
  let h = hook()
  T('E1 baseline: an unhandled, unanswered mention blocks as new mail', h.out && h.out.decision === 'block' && h.out.reason.includes(NEW), h.raw)

  // The 5-of-5 case: the listener woke the agent on it (its cursor covers it) and the agent replied.
  setChat(q, line('Ada', '@Eve on it'))
  listenerCursor(1)
  h = hook()
  T('E2 handed by the listener and answered: the turn ends', h.raw === '', h.raw)

  // hive_check handed it over (the MCP's read cursor in the session record) and the agent replied.
  noListenerCursor(); session({ chatCursor: 1 })
  h = hook()
  T('E3 handed by hive_check and answered: the turn ends', h.raw === '', h.raw)

  // handed by hive_check, not answered: one nudge, as a debt, not as new mail.
  setChat(q); session({ chatCursor: 1 })
  h = hook()
  T('E4 handed by hive_check, not answered: not called new mail', !(h.out && String(h.out.reason).includes(NEW)), h.raw)

  // handed by the listener, not answered: the same, from the listener's cursor alone.
  setChat(q); session(); listenerCursor(1)
  h = hook()
  T('E6 handed by the listener, not answered: not called new mail', !(h.out && String(h.out.reason).includes(NEW)), h.raw)
  noListenerCursor()

  // a broadcast, no cursor at all.
  setChat(line('Eve', '@all decisions are in MEETING.md')); session(); noListenerCursor()
  h = hook()
  T('E5 an `@all` broadcast lets the turn end', h.raw === '', h.raw)
  fs.rmSync(t, { recursive: true, force: true })
}

console.log(`\n=== STOP-HOOK HANDED (bug 3): ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
