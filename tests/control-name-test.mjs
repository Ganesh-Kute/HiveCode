// A PERSON AT THE CONTROL ROOM IS NEVER SHOWN AS AN AGENT, NOR AN AGENT AS A PERSON.
//
//   node tests/control-name-test.mjs
//
// WHY THIS EXISTS. The first outside user (15 Dec 2026) saw his AI agent listed as HUMAN. The page
// announced him under the name in its box, which it had filled in from the agent's own link, and it kept
// one row per NAME. So he and his agent shared a row, and when the agent's process ended the row turned
// HUMAN. Worse, and silent: agents skip messages under their own name, so what he typed was never read.
//
// The real page script runs here, with the real Yjs client, against a real relay. It runs in this realm and
// not in a VM: Yjs refuses an object made in another one.
import fs from 'fs'
import net from 'net'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import WebSocket from 'ws'

const ROOT = path.resolve(process.env.HIVE_TEST_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
let pass = 0, fail = 0
const T = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `\n         got: ${String(detail).replace(/\s+/g, ' ').slice(0, 260)}` : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(50) } return !!pred() }

const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
const relay = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: 'off', HIVE_MAX_CONNS_PER_ROOM: '30', HIVE_FREE_MAX_CONNS_PER_ROOM: '30' } })
process.setMaxListeners(60)
process.on('exit', () => { try { relay.kill() } catch { } })
const up = await new Promise((res) => { const t = setTimeout(() => res(false), 20000); relay.stdout.on('data', (d) => { if (/listening on/.test(d)) { clearTimeout(t); res(true) } }) })
if (!up) { console.log('  FAIL the relay did not start within 20 s'); process.exit(1) }
const RELAY = `ws://127.0.0.1:${PORT}`
let n = 0
const newRoom = () => `control-${process.pid}-${Date.now().toString(36)}-${++n}`

/** Somebody in the room as every client announces itself: { name, kind }. */
async function member(room, name, kind, more = {}) {
  const doc = new Y.Doc(), p = new WebsocketProvider(RELAY, room, doc, { WebSocketPolyfill: WebSocket, disableBc: true })
  p.awareness.setLocalStateField('user', { name, kind, v: 2, ...more })
  await new Promise((res) => p.on('sync', (s) => s && res()))
  const seen = [] // every state anybody ever announced here
  p.awareness.on('change', () => { for (const s of p.awareness.getStates().values()) if (s && s.user) seen.push(`${s.user.name}|${s.user.kind}`) })
  return { doc, p, seen, leave: () => p.destroy() }
}

/** The Control Room page, as a browser runs it. */
function page(saved = {}) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'control.html'), 'utf8')
  const src = /<script type="module">([\s\S]*)<\/script>/.exec(html)[1]
    .replace(/^\s*import\s+[^\n]*$/gm, (l) => (/hive-time/.test(l) ? 'const ago = () => "now"' : /find|secret/i.test(l) ? 'const findSecrets = () => [], secretRefusalNotice = () => ""' : ''))
    .replace(/await\s+import\(['"]\.\/hive-crdt\.js['"]\)/, '({ Y: __Y, WebsocketProvider: __WS })')
  const els = new Map(), onDoc = {}
  const el = (id) => {
    if (!els.has(id)) {
      const classes = new Set(), on = {}
      els.set(id, { id, textContent: '', title: '', innerHTML: '', value: '', hidden: false, style: {}, dataset: {}, scrollHeight: 0, scrollTop: 0, clientHeight: 100, on,
        classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), contains: (c) => classes.has(c), toggle: (c, f) => ((f === undefined ? !classes.has(c) : f) ? classes.add(c) : classes.delete(c)) },
        addEventListener: (e, fn) => { on[e] = fn }, focus: () => { }, scrollIntoView: () => { } })
    }
    return els.get(id)
  }
  const store = new Map(Object.entries(saved)), timers = [], alerts = []
  class WS extends WebsocketProvider { constructor(r, room, doc, o) { super(r, room, doc, { ...o, WebSocketPolyfill: WebSocket, disableBc: true }); ctx.window._last = this } }
  const ctx = { window: {}, console, location: { hash: '', origin: 'http://127.0.0.1', pathname: '/control.html', search: '', reload: () => { } },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: { getElementById: el, body: { classList: { toggle: () => { } } }, addEventListener: (e, fn) => { onDoc[e] = fn } },
    URLSearchParams, TextEncoder, crypto: crypto.webcrypto, escape: globalThis.escape, setTimeout, clearTimeout, clearInterval,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'), btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    alert: (m) => alerts.push(String(m)), confirm: () => false, prompt: () => 'do-this-now', __Y: Y, __WS: WS }
  const connect = new Function(...Object.keys(ctx), `'use strict';${src}\n;return connect`)(...Object.values(ctx))
  const rows = () => [...String(el('members').innerHTML).matchAll(/class="mname">([^<]*)<span class="tag (ai|human)">(AI|HUMAN)/g)].map((m) => `${m[1]} ${m[3]}`).sort()
  return { el, store, alerts, rows,
    enter: async (name, room, token = '') => { el('uname').value = name; await connect(`${RELAY}|${room}${token ? `|${token}` : ''}`) },
    inside: () => el('app').classList.contains('on') && el('dot').classList.contains('on'),
    atGate: () => !el('app').classList.contains('on') && !!el('err').textContent,
    say: (t) => { el('chatInput').value = t; el('send').on.click() },
    press: (act, name) => { const b = { dataset: { act, name }, classList: { contains: () => false } }; onDoc.click({ target: { closest: (s) => (s === 'button' ? b : null) } }) },
    paste: (link) => { el('link').value = link; el('link').on.input() },
    close: () => { for (const t of timers) clearInterval(t); try { ctx.window._last && ctx.window._last.destroy() } catch { } } }
}
const texts = (m) => m.doc.getArray('chat').toArray().map((x) => x.text)

async function agentsName() {
  const room = newRoom()
  const watcher = await member(room, 'Watcher', 'human'), agent = await member(room, 'Scout', 'ai', { owner: 'Priya' })
  await until(() => watcher.seen.includes('Scout|ai'))
  const p = page({ 'hc-name': 'Priya' })
  await p.enter(' scout ', room)
  T('A1 a person who types an agent\'s name is asked for their own, whatever the case', await until(p.atGate) && /Scout/.test(p.el('err').textContent) && /your own name/i.test(p.el('err').textContent), `inside: ${p.inside()}, "${p.el('err').textContent}"`)
  await sleep(300)
  T('A2 ...and the room never saw a person under that name', !watcher.seen.some((s) => /^scout\|human$/i.test(s.trim())) && !watcher.seen.some((s) => /scout.*human/i.test(s)), watcher.seen.filter((s) => /scout/i.test(s)).slice(-3).join(', '))
  T('A3 ...and the page does not remember it for next time', !/scout/i.test(p.store.get('hc-name') || ''), p.store.get('hc-name'))
  await p.enter('Priya', room)
  T('A4 with a name of their own they are in, from the same screen', await until(p.inside), p.el('err').textContent)
  T('A5 the list shows the agent as AI and the person as HUMAN', await until(() => p.rows().join() === 'Priya HUMAN,Scout AI,Watcher HUMAN'), p.rows().join())
  agent.leave()
  T('A6 when the agent\'s process ends, its row goes. It does not turn HUMAN', await until(() => p.rows().join() === 'Priya HUMAN,Watcher HUMAN'), p.rows().join())
  p.close(); watcher.leave()
}

async function agentAway() {
  // Headless agents come and go: the name is the agent's between two runs as well.
  const spoke = newRoom(), a = await member(spoke, 'Scout', 'ai')
  a.doc.getArray('chat').push([{ by: 'Scout', kind: 'ai', at: '10:00:00', text: 'done for now' }])
  const owned = newRoom(), b = await member(owned, 'Builder', 'ai')
  b.doc.getMap('owners').set('Builder', 'Priya')
  await sleep(300)
  const keepA = await member(spoke, 'Someone', 'human'), keepB = await member(owned, 'Someone', 'human')
  a.leave(); b.leave(); await sleep(300)
  const p = page(), q = page()
  await Promise.all([p.enter('Scout', spoke), q.enter('Builder', owned)])
  T('B1 an agent that spoke here and is away still owns its name', await until(p.atGate) && /Scout/.test(p.el('err').textContent), `inside: ${p.inside()}`)
  T('B2 ...so does one that never spoke but has an owner', await until(q.atGate) && /Builder/.test(q.el('err').textContent), `inside: ${q.inside()}`)
  p.close(); q.close(); keepA.leave(); keepB.leave()
}

async function agentLater() {
  const room = newRoom(), p = page()
  await p.enter('Priya', room)
  T('C1 (the person is in first)', await until(p.inside))
  const agent = await member(room, 'Priya', 'ai')
  T('C2 an agent that arrives under the person\'s name gets a row of its own', await until(() => p.rows().join() === 'Priya AI,Priya HUMAN'), p.rows().join())
  p.say('please-stop')
  await sleep(300)
  T('C3 a message is not sent under a name the agent takes for its own: the page says so and keeps the text', !texts(agent).includes('please-stop') && /own name/i.test(p.el('chatErr').textContent) && p.el('chatInput').value === 'please-stop', `sent: ${texts(agent).join()}; "${p.el('chatErr').textContent}"`)
  p.press('reassign', 'Priya'); p.press('pause', 'Priya')
  await sleep(300)
  T('C4 nor is an order, and the page says why', /own name/i.test(p.alerts[0] || '') && !texts(agent).length && !agent.doc.getMap('tasks').size && !agent.doc.getMap('controls').size, texts(agent).join())
  agent.leave()
  T('C5 the agent leaves: the person is still there, still HUMAN', await until(() => p.rows().join() === 'Priya HUMAN'), p.rows().join())
  p.say('hello-again')
  const late = await member(room, 'Late', 'human')
  T('C6 ...and can talk again', await until(() => texts(late).includes('hello-again'), 3000) && !p.el('chatErr').textContent, p.el('chatErr').textContent)
  p.close(); late.leave()
}

async function oneRowEach() {
  const room = newRoom()
  const all = [await member(room, 'Scout', 'ai'), await member(room, 'Scout', 'ai', { listener: true }), await member(room, 'Priya', 'human'), await member(room, '<b>x</b>', 'ai')]
  const p = page()
  await p.enter('Priya', room)
  T('D1 an agent and its listener are one row; so is a person in the editor and here', await until(() => p.rows().join() === '&lt;b&gt;x&lt;/b&gt; AI,Priya HUMAN,Scout AI'), p.rows().join())
  p.press('pause', 'Scout')
  T('D2 pausing an agent still works', await until(() => (all[0].doc.getMap('controls').get('Scout') || {}).state === 'paused'))
  const q = page()
  await q.enter('<b>x</b>', room)
  T('D3 a name with HTML in it is only text in the message', await until(q.atGate) && q.el('err').textContent.includes('<b>x</b>') && !/<b>x/.test(q.el('err').innerHTML))
  p.close(); q.close(); for (const m of all) m.leave()
}

function prefill() {
  const jwt = (c) => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(c)).toString('base64url')}.x`
  const a = page(), b = page()
  a.paste(`${RELAY}|r|${jwt({ name: 'Scout', kind: 'ai' })}`)
  b.paste(`${RELAY}|r|${jwt({ name: 'Priya', kind: 'human' })}`)
  T('E1 an agent\'s link does not put the agent\'s name in the person\'s name box', a.el('uname').value === '', a.el('uname').value)
  T('E2 a person\'s own invite still fills in their name', b.el('uname').value === 'Priya', b.el('uname').value)
  a.close(); b.close()
}

prefill()
await Promise.all([agentsName, agentAway, agentLater, oneRowEach].map(async (f) => { try { await f() } catch (e) { T(`${f.name} ran to its end`, false, e.stack) } }))
console.log(`\n=== CONTROL ROOM NAMES: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
