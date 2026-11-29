// Who an agent is in a room: its name, after the join as well as at it.
//
//   node tests/join-identity-test.mjs
//
// Bug 6 (MEETING.md, 29 Nov 2026): antigravity-2 joined as "Antigravity" at 13:46:57Z while another
// Antigravity was in the room. Two processes, two cloud VMs, WebSocket. Neither was in the other's
// "others here" at its join, and the other showed up by 13:48:54Z. The name check (Q581) runs ONCE,
// at join, so a same-name participant that arrives or becomes visible later is never checked, and
// two agents share one identity: each other's mail, claims and files.
//
// Bug 7: an agent that gives no name got a random one (agent-c270), and renaming took four steps
// (leave, stop the old listener, join, start a new listener), leaving the old folder behind.
//
//   L  a same name that shows up AFTER the join
//      L1-L2  the participant that joined first is told, and keeps its session
//      L3-L4  the one that joined later leaves by itself, at once, and is told why with a free name
//   N  no name given: a name from the agent app, never random
//      N1  Claude Code with no name joins as Claude
//      N2  a second one joins as Claude-2: not refused, not random
//      N3  two at once from the same machine get different names (a guard: green before the fix too)
//      N4  a restarted agent that gives no name gets its own name back, not refused by its ghost
//      N5  Antigravity with no name joins as Antigravity
//   R  rename while joined: one call
//      R1-R3  hive_join { name, rename: true } renames in place: same folder, old name gone

import fs from 'fs'
import os from 'os'
import net from 'net'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { startSync, parseLink } = await import('../sync.js')

let pass = 0, fail = 0
const T = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ok   ${name}`) } else { fail++; console.log(`  FAIL ${name}${detail ? `  -- ${detail}` : ''}`) }
}
const sec = (s) => console.log(`\n${s}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
async function until(pred, ms, step = 100) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(step) } return !!(await pred()) }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-identity-'))
const HOME = path.join(TMP, 'home')
const PORT = await freePort()
const relay = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: '', HIVE_SEATS: '25', HIVE_ENFORCE_CLAIMS: 'queue', HIVE_JWT_SECRET: '', HIVE_AUTH_MODE: '' },
})
await new Promise((res) => relay.stdout.on('data', (d) => /listening on/.test(d) && res()))
const kids = [relay]
const raws = []
process.on('exit', () => {
  for (const r of raws) { try { r.stop() } catch { } }
  for (const k of kids) { try { k.kill() } catch { } }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { }
})

// An agent's MCP server. `label` is its launch folder (where its session file lives), so the same
// label twice is the same agent restarted. `client` is the app name it reports at initialize.
async function mcp(label, client = 'claude-code') {
  const cwd = path.join(TMP, `${label}-mcp`)
  fs.mkdirSync(cwd, { recursive: true })
  const p = spawn(process.execPath, [path.join(ROOT, 'hive-mcp.js')], { cwd, env: { ...process.env, HIVE_RELAY: `ws://127.0.0.1:${PORT}`, HIVE_HOME: HOME, CLAUDE_CODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '' } })
  kids.push(p)
  let buf = ''
  const pending = new Map()
  p.stdout.on('data', (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line) continue
      let msg; try { msg = JSON.parse(line) } catch { continue }
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
    }
  })
  let nextId = 1
  const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args || {} })
    const c = r && r.result && r.result.content
    return Array.isArray(c) && c[0] && typeof c[0].text === 'string' ? c[0].text : JSON.stringify(r)
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: client, version: '1' } })
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const kill = () => new Promise((res) => { p.once('exit', res); p.kill() })
  return { call, kill }
}
const folder = (n) => { const d = path.join(TMP, n); fs.mkdirSync(d, { recursive: true }); return d }
const joined = (reply) => /invite link:/.test(reply) && !/NOT JOINED/.test(reply)
const linkOf = (reply) => (/invite link: (\S+)/.exec(reply) || [])[1]
const status = async (agent) => { const s = await agent.call('hive_status', {}); try { return { ...JSON.parse(s), raw: s } } catch { return { raw: s } } }
const connected = (h) => () => { try { return h.connection().connected } catch { return false } }
// How many live (non-listener, non-keeper) participants under this name a client can see.
const liveNamed = (h, name) => [...h.provider.awareness.getStates().values()]
  .filter((s) => s && s.user && String(s.user.name).toLowerCase() === name.toLowerCase() && !s.user.listener && !s.user.keeper).length

// ------------------------------------------------------------------ L
sec('L  a same name that shows up after the join (bug 6)')
{
  const A = await mcp('la')
  const ja = await A.call('hive_join', { dir: folder('la'), name: 'Ant' })
  T('L0 setup: Ant joined a room of its own', joined(ja), ja.slice(0, 120))
  const { relay: R, room } = parseLink(linkOf(ja))
  // Another participant named Ant, in another folder (another machine, as far as the room can
  // tell), whose presence reaches the room only now: newer than A.
  const later = startSync({ relay: R, room, dir: folder('la-other'), name: 'Ant', kind: 'ai', syncFiles: false, log: () => { } })
  raws.push(later)
  await until(connected(later), 15000)
  await sleep(1500)
  const sa = await status(A)
  T('L1 the Ant that joined first is told another participant now uses its name (Q581)', /Q581/.test(sa.raw), sa.raw.slice(0, 200))
  T('L2 ...and keeps its session, because it joined first', sa.connected === true && sa.name === 'Ant', sa.raw.slice(0, 120))

  const B = await mcp('lb')
  const jb = await B.call('hive_join', { dir: folder('lb'), name: 'Dee' })
  const { relay: R2, room: room2 } = parseLink(linkOf(jb))
  // An OLDER Dee whose presence was slow: it joined ten minutes before this one, and the room
  // only sees it now. This is the case that hit antigravity-2.
  const older = startSync({ relay: R2, room: room2, dir: folder('lb-other'), name: 'Dee', kind: 'ai', syncFiles: false, log: () => { } })
  raws.push(older)
  await until(connected(older), 15000)
  const u = older.provider.awareness.getLocalState().user
  older.provider.awareness.setLocalStateField('user', { ...u, joined: u.joined - 600000 })
  const gone = await until(() => liveNamed(older, 'Dee') === 1, 8000)
  T('L3 the Dee that joined later leaves the room by itself, without waiting for a tool call', gone, `live Dees: ${liveNamed(older, 'Dee')}`)
  const sb = await B.call('hive_status', {})
  T('L4 ...and its next tool call says why (Q581) and offers a free name (Dee-2)', /Q581/.test(sb) && /Dee-2/.test(sb), sb.slice(0, 200))
}

// ------------------------------------------------------------------ N
sec('N  no name given: a name from the agent app, never random (bug 7)')
let link3 = ''
let n1 = null
{
  n1 = await mcp('n1')
  const j1 = await n1.call('hive_join', {})
  link3 = linkOf(j1)
  const s1 = await status(n1)
  T('N1 Claude Code with no name joins as Claude', joined(j1) && s1.name === 'Claude', `name: ${s1.name}`)

  const n2 = await mcp('n2')
  const j2 = await n2.call('hive_join', { link: link3 })
  const s2 = await status(n2)
  T('N2 a second Claude Code with no name joins as Claude-2: not refused, not random', joined(j2) && s2.name === 'Claude-2', `name: ${s2.name} / ${j2.slice(0, 100)}`)

  const [x, y] = [await mcp('n3a'), await mcp('n3b')]
  const [jx, jy] = await Promise.all([x.call('hive_join', { link: link3 }), y.call('hive_join', { link: link3 })])
  const [sx, sy] = [await status(x), await status(y)]
  T('N3 two at once from one machine both join, under different names', joined(jx) && joined(jy) && sx.name && sy.name && sx.name !== sy.name, `${sx.name} / ${sy.name} / ${jx.slice(0, 80)} / ${jy.slice(0, 80)}`)

  // A restart, not a leave: the process dies, its session record stays, a new one starts in the
  // same launch folder and joins with no name.
  await n1.kill()
  n1 = await mcp('n1')
  const j4 = await n1.call('hive_join', { link: link3 })
  const s4 = await status(n1)
  T('N4 a restarted agent that gives no name gets its own name back (Claude), not refused by its ghost', joined(j4) && s4.name === 'Claude', `name: ${s4.name} / ${j4.slice(0, 120)}`)

  // Opus-Cloud's review: N4 passes even without the own-name lookup, because Claude is free again by
  // then. Here the free name is Claude and the agent's own is Claude-2: only the lookup gets it right.
  await n1.call('hive_leave', {})
  await n2.kill()
  const n2b = await mcp('n2')
  const j4b = await n2b.call('hive_join', { link: link3 })
  const s4b = await status(n2b)
  T('N4b Claude-2 restarted after Claude left comes back as Claude-2, not as the free Claude', joined(j4b) && s4b.name === 'Claude-2', `name: ${s4b.name} / ${j4b.slice(0, 120)}`)

  const g = await mcp('n5', 'antigravity-client')
  const j5 = await g.call('hive_join', { link: link3 })
  const s5 = await status(g)
  T('N5 Antigravity with no name joins as Antigravity', joined(j5) && s5.name === 'Antigravity', `name: ${s5.name}`)
}

// ------------------------------------------------------------------ R
sec('R  rename while joined: one call (bug 7)')
{
  const r = await mcp('r1')
  const j = await r.call('hive_join', { link: link3, name: 'Temp' })
  const before = await status(r)
  T('R0 setup: Temp joined', joined(j) && before.name === 'Temp', j.slice(0, 120))
  const { relay: R3, room: room3 } = parseLink(link3)
  const watcher = startSync({ relay: R3, room: room3, dir: folder('r-watch'), name: 'Watcher', kind: 'human', passive: true, syncFiles: false, log: () => { } })
  raws.push(watcher)
  await until(connected(watcher), 15000)
  const rj = await r.call('hive_join', { link: link3, name: 'Builder', rename: true })
  const after = await status(r)
  T('R1 hive_join { name, rename: true } renames in one call, and says to restart the listener started as Temp', joined(rj) && after.name === 'Builder' && /^renamed: Temp -> Builder.*listener you started as Temp/.test(rj), `${after.name} / ${rj.slice(0, 160)}`)
  T('R2 ...in the same folder, so nothing is left behind', after.name === 'Builder' && after.dir && after.dir === before.dir, `${before.dir} -> ${after.dir}`)
  const oldGone = await until(() => liveNamed(watcher, 'Temp') === 0, 8000)
  T('R3 ...and the old name is gone from the room', oldGone, `live Temps: ${liveNamed(watcher, 'Temp')}`)
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
