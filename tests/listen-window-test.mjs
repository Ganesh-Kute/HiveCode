// Bugs 4 and 5 (MEETING.md, 29 Nov 2026): one listen window for every agent app, and a wrong comment.
//
//   node tests/listen-window-test.mjs
//
// The listener ends itself after a quiet window so the agent can start it again. It was 25 minutes
// for every app (hive-listen.js LISTEN_IDLE_MIN), measured against Claude Code, which stops a
// background task after about 30. Antigravity stops one far sooner: measured 29 Nov 2026 on
// Antigravity's VM, started 13:43:21Z with 25, killed at 13:53:14Z (9 min 53 s). A listener killed by
// its host never prints, so the agent is not woken to start it again, and hive_status said "not
// running" while the agent believed it was listening. Each app now gets a window that ends before its
// host's limit, and every line that tells an agent the window says the same number as the command.
import * as LISTEN from '../hive-listen.js'
const { listenIdleFor, listenCommand, listenOrder, listenHow, LISTEN_IDLE_MIN } = LISTEN
import fs from 'fs'

let pass = 0, fail = 0
const T = (name, ok, info = '') => { if (ok) { pass++; console.log('  ok   ' + name) } else { fail++; console.log('  FAIL ' + name + (info ? '   ' + String(info).slice(0, 240) : '')) } }

const CLAUDE_CAP_MIN = 30, ANTIGRAVITY_KILL_MIN = 9 + 53 / 60
T('W1 a window is known per app', typeof listenIdleFor === 'function')
const cc = typeof listenIdleFor === 'function' ? listenIdleFor('claude-code') : NaN
const ag = typeof listenIdleFor === 'function' ? listenIdleFor('antigravity') : NaN
T('W2 Claude Code: ends at least 2 minutes before its ~30-minute limit', cc > 0 && cc <= CLAUDE_CAP_MIN - 2, cc)
T('W3 Antigravity: ends at least 1 minute before the measured 9 min 53 s kill', ag > 0 && ag <= ANTIGRAVITY_KILL_MIN - 1, ag)
T('W4 an app nobody measured gets the default', typeof listenIdleFor === 'function' && listenIdleFor('') === LISTEN_IDLE_MIN)
const args = { relay: 'ws://h', room: 'r1', name: 'Ada' }
const cmdAg = listenCommand({ ...args, app: 'antigravity' })
const cmdCc = listenCommand({ ...args, app: 'claude-code' })
T('W5 the command for Antigravity carries its own window', new RegExp(`"Ada" ${ag} "antigravity"$`).test(cmdAg), cmdAg)
T('W6 the command for Claude Code carries its own window', new RegExp(`"Ada" ${cc} "claude-code"$`).test(cmdCc), cmdCc)
T('W7 an explicit window still wins', / 3 "antigravity"$/.test(listenCommand({ ...args, app: 'antigravity', idleMin: 3 })))
const orderAg = listenOrder(listenHow('antigravity'), cmdAg)
T('W8 the order an Antigravity agent is given names the same minutes as its command', orderAg.includes(`after ${ag} quiet minutes`), orderAg.slice(0, 220))
T('W9 and the Claude Code order names its own', listenOrder(listenHow('claude-code'), cmdCc).includes(`after ${cc} quiet minutes`))
const mcp = fs.readFileSync(new URL('../hive-mcp.js', import.meta.url), 'utf8')
T('W10 the join text does not print one fixed window for every app', !/after \$\{LISTEN_IDLE_MIN\} quiet minutes/.test(mcp))
const awaitSrc = fs.readFileSync(new URL('../hive-await.js', import.meta.url), 'utf8')
T('W11 (bug 5) no comment says Antigravity cannot be woken by a background task', !/Antigravity has no wake on a background task/i.test(awaitSrc))

// W12 (antigravity-2's review): run directly with the window left out, the listener used a fixed 10
// minutes whatever app it would wake, which is past Antigravity's kill. It now takes the app's own.
{
  const { spawn } = await import('child_process')
  const net = (await import('net')).default, os = (await import('os')).default, path = (await import('path')).default
  const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
  const relay = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: { ...process.env, PORT: String(port), HIVE_PERSIST_DIR: '', HIVE_JWT_SECRET: '', HIVE_AUTH_MODE: '' } })
  await new Promise((res) => relay.stdout.on('data', (d) => /listening on/.test(d) && res()))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hv-window-'))
  const startLine = (env) => new Promise((res) => {
    const clean = { ...process.env }; delete clean.CLAUDE_CODE_SESSION_ID; delete clean.ANTIGRAVITY_CONVERSATION_ID; delete clean.ANTIGRAVITY_AGENT; delete clean.HIVE_APP
    const c = spawn(process.execPath, [path.join(ROOT, 'hive-await.js'), `ws://127.0.0.1:${port}|room-window`, 'Ada'], { cwd: ROOT, env: { ...clean, TEMP: tmp, TMPDIR: tmp, ...env } })
    let err = ''
    const done = () => { try { c.kill() } catch { } res(err) }
    c.stderr.on('data', (d) => { err += d; if (/listening in/.test(err)) done() })
    setTimeout(done, 15000)
  })
  const ag = await startLine({ ANTIGRAVITY_AGENT: '1' })
  T('W12 Antigravity, window left out: the listener takes Antigravity\'s own window', new RegExp(`up to ${listenIdleFor('antigravity')} quiet min`).test(ag), ag.slice(0, 200))
  const cc = await startLine({ CLAUDE_CODE_SESSION_ID: 'S1' })
  T('W13 Claude Code, window left out: its own window', new RegExp(`up to ${listenIdleFor('claude-code')} quiet min`).test(cc), cc.slice(0, 200))
  const none = await startLine({})
  T('W14 no known app, window left out: the old 10 minutes', /up to 10 quiet min/.test(none), none.slice(0, 200))
  relay.kill(); fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n=== LISTEN WINDOW (bugs 4+5): ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
