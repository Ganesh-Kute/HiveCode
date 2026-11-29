// Bug 3 follow-up (Claude-3's review, 29 Nov 2026): a mention that lands while the listener is already
// finishing must not be recorded as handed.
//
//   node tests/listener-flush-test.mjs
//
// hive-await.js wakes on the first mention, writes its cursor, publishes HANDED, and calls finish(),
// which waits up to ~1.7 s for the update to leave the socket before it prints and exits. chat.observe
// keeps firing during that wait, so a second mention landing then was scanned, written into the
// cursor and published as HANDED, but never printed: finish() returns at once when already finishing.
// The agent never saw it, its next listener started past it, and the Stop hook (which now trusts the
// listener's cursor) let the turn end without it.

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-flush-'))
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
await ag.call('hive_check', {})
const chat = boss.doc.getArray('chat')
const indexOf = (needle) => chat.toArray().findIndex((m) => String(m.text || '').includes(needle))
const cursorAt = () => { try { return JSON.parse(fs.readFileSync(path.join(AWAIT_TEMP, 'hive-await-Ag', `.await-cursor-${room}.json`), 'utf8')).at } catch { return null } }

sec('F  two mentions, the second while the listener is finishing')
const L = listen(link, 'Ag')
T('F0 setup: the listener is up', await L.ready())
await sleep(300)
boss.say('@Ag first job (job-a)')
await sleep(120) // inside the listener's ~1.7 s flush
boss.say('@Ag also take the lock test (job-b)')
await until(() => L.exited(), 15000)
const out = JSON.stringify(L.parsed() || {})
T('F1 the listener woke the agent with the first mention', /job-a/.test(out), out.slice(0, 200))
const printedB = /job-b/.test(out)
await sleep(300)
const at = cursorAt(), ib = indexOf('job-b')
T('F2 a mention it did not print is not inside its cursor', printedB || (at !== null && at <= ib), `printed=${printedB} cursor at=${at} job-b index=${ib}`)
const L2 = listen(link, 'Ag')
T('F3 setup: the next listener is up', await L2.ready())
await until(() => L2.exited(), 8000)
const out2 = JSON.stringify(L2.parsed() || {})
T('F4 the second mention reaches the agent once: printed by the first listener or by the next one', printedB !== /job-b/.test(out2), `first=${printedB} next=${out2.slice(0, 160)}`)
L2.kill()

console.log(`\n=== LISTENER FLUSH (bug 3 follow-up): ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
