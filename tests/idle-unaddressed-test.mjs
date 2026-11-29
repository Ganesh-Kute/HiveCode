// Bug 2 (MEETING.md, 29 Nov 2026): does a listener's quiet timeout hide unaddressed messages?
//
//   node tests/idle-unaddressed-test.mjs
//
// The claim: on an idle timeout hive-await.js adds every message to the frontier it publishes as
// HANDED, so an unaddressed instruction is buried and hive_check never shows it. The reading of the
// code says HANDED only tags a mention (hive-mcp.js catchUp) and unread comes from the READ frontier,
// which the listener never moves. This test settles it with a real relay, a real MCP server and a
// real listener: whatever hive_check and hive_read_chat show for an unaddressed message with no
// listener, they must show the same after a listener timed out quietly over it.

import fs from 'fs'
import os from 'os'
import net from 'net'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { startSync, parseLink } = await import('../sync.js')
const RC = await import('../hive-receipts.js')
const SEEN = await import('../hive-seen.js')

let pass = 0, fail = 0
const T = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ok   ${name}`) } else { fail++; console.log(`  FAIL ${name}${detail ? `  -- ${detail}` : ''}`) }
}
const sec = (s) => console.log(`\n${s}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
async function until(pred, ms, step = 100) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(step) } return !!(await pred()) }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-idle-unaddr-'))
const PORT = await freePort()
const relay = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: '', HIVE_JWT_SECRET: '', HIVE_AUTH_MODE: '' },
})
await new Promise((res) => relay.stdout.on('data', (d) => /listening on/.test(d) && res()))

const kids = [relay]
let boss = null
process.on('exit', () => {
  for (const k of kids) { try { k.kill() } catch { } }
  try { boss && boss.stop() } catch { }
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { }
})

// The agent's MCP server, in a folder of its own so its session file cannot meet anyone else's.
function mcp(label) {
  const cwd = path.join(TMP, `${label}-mcp`)
  fs.mkdirSync(cwd, { recursive: true })
  const p = spawn(process.execPath, [path.join(ROOT, 'hive-mcp.js')], { cwd, env: { ...process.env, HIVE_RELAY: `ws://127.0.0.1:${PORT}`, HIVE_HOME: path.join(TMP, 'home') } })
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
  const notify = (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args || {} })
    const c = r && r.result && r.result.content
    return Array.isArray(c) && c[0] && typeof c[0].text === 'string' ? c[0].text : JSON.stringify(r)
  }
  return { rpc, notify, call }
}

// One listener, as an agent's shell would start it. Resolves {exited, out} after `ms` or on exit.
const AWAIT_TEMP = path.join(TMP, 'await-temp')
function listen(link, name, idle = '5') {
  const child = spawn(process.execPath, [path.join(ROOT, 'hive-await.js'), link, name, idle], { cwd: ROOT, env: { ...process.env, TEMP: AWAIT_TEMP, TMPDIR: AWAIT_TEMP } })
  kids.push(child)
  let out = '', err = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { err += d })
  let exited = false
  child.on('exit', () => { exited = true })
  return {
    ready: () => until(() => /listening in/.test(err), 20000),
    exited: () => exited,
    parsed: () => { try { return JSON.parse(out.trim().split('\n').pop()) } catch { return null } },
    kill: () => { try { child.kill() } catch { } },
  }
}

const ag = mcp('Ag')
await ag.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } })
ag.notify('notifications/initialized')
const joined = await ag.call('hive_join', { dir: path.join(TMP, 'ag-folder'), name: 'Ag' })
const link = (/invite link: (\S+)/.exec(joined) || [])[1]
T('setup: the agent joined through its MCP server', !!link, joined.slice(0, 120))
const { relay: R, room } = parseLink(link)
boss = startSync({ relay: R, room, dir: path.join(TMP, 'boss'), name: 'Boss', kind: 'human', syncFiles: false, log: () => { } })
await until(() => { try { return boss.connection().connected } catch { return false } }, 20000, 200)
await ag.call('hive_check', {}) // start from nothing unread
const unread = () => ag.call('hive_read_chat', { unreadOnly: true, full: true })

// ------------------------------------------------------------------ C
sec('C  control: with no listener, an unaddressed message is unread for the agent')
boss.say('the deploy freeze starts at 15:00 (note-zero)')
await sleep(1500)
const c0 = await unread()
T('C1 hive_read_chat unreadOnly shows the unaddressed message', /note-zero/.test(c0), c0.slice(0, 200))
const c1 = await ag.call('hive_check', {})
const controlShows = /note-zero/.test(c1)
console.log(`  (control: hive_check ${controlShows ? 'shows' : 'does not show'} an unaddressed message itself)`)

// ------------------------------------------------------------------ K
sec('K  control: a listener stopped BEFORE its timeout leaves the message unread')
const K = listen(link, 'Ag', '5')
T('K0 setup: the listener is up', await K.ready())
await sleep(500)
boss.say('the staging database is read-only today (note-kill)')
await sleep(2000)
K.kill()
await until(() => K.exited(), 5000)
const uk = await unread()
T('K1 with no timeout, the unaddressed message is still unread', /note-kill/.test(uk), uk.slice(0, 200))
await ag.call('hive_check', {})

// ------------------------------------------------------------------ I
sec('I  a listener that times out quietly over an unaddressed message')
const L = listen(link, 'Ag', '0.1') // 6 s
T('I0 setup: the listener is up', await L.ready())
await sleep(500)
boss.say('the release branch is frozen for review (note-one)')
await until(() => L.exited(), 20000)
const p = L.parsed() || {}
T('I1 the listener ended on its quiet timeout, not on a mention', L.exited() && p.reason === 'idle' && !/note-one/.test(JSON.stringify(p)), JSON.stringify(p).slice(0, 200))
await sleep(800)
const u1 = await unread()
T('I2 the unaddressed message is still unread for the agent after the quiet timeout', /note-one/.test(u1), u1.slice(0, 240))
const k1 = await ag.call('hive_check', {})
T('I3 hive_check treats it exactly as in the control (the quiet timeout changes nothing)', /note-one/.test(k1) === controlShows, k1.slice(0, 240))
T('I4 and it is not marked as already handed', !/note-one[^\n]*already handed/.test(k1) && !/note-one[^\n]*already handed/.test(u1), (k1 + u1).slice(0, 240))
L.kill()

console.log(`\n=== IDLE UNADDRESSED (bug 2): ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
