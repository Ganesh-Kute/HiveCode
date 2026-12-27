// SEVERAL AGENTS ON ONE MCP SERVER.
//
//   node tests/several-agents-one-server-test.mjs
//
// WHY THIS EXISTS. The first outside user (15 Dec 2026) ran sub-agents inside one CLI session. They all
// share that session's MCP server, a server held one identity, and the second hive_join was refused
// (Q637). His only ways out were a second MCP entry or a second CLI session, and he called the try "not
// a great experience" because of it.
//
// What must never happen is one agent speaking, claiming, reading mail or leaving as another. So most
// of this file is about the refusals: a call that does not say who is speaking does nothing at all.
//
//   A  joining beside, and what one agent alone still pays (nothing)
//   B  who is speaking: missing, unknown, right
//   C  mail, waits, claims and files stay each agent's own
//   D  names and folders cannot be shared, not even by two joins at the same instant
//   E  leaving, a quiet sub-agent, a server restart, the app closing
//   F  a private room: a token of its own, or a refusal that says what to do
//   G  the Stop hook guards the agent that owns the conversation
//   H  a full room
//   I  joining together with the parent, sharing its person's approval, coming back as what it was
//   J  one leaves, then the server restarts
//   K  an app that never re-reads the tool list and drops every argument it was not shown
import fs from 'fs'
import crypto from 'crypto'
import os from 'os'
import net from 'net'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath, pathToFileURL } from 'url'

const ROOT = path.resolve(process.env.HIVE_TEST_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))
let pass = 0, fail = 0
const T = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `\n         got: ${String(detail).replace(/\s+/g, ' ').slice(0, 260)}` : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms, step = 100) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(step) } return !!(await pred()) }
const read = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-several-'))
const kids = []
process.on('exit', () => { for (const k of kids) { try { k.kill() } catch { } } try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { } })
const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
const relay = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: 'off' } })
kids.push(relay)
const up = await new Promise((res) => {
  const giveUp = setTimeout(() => res(false), 20000)
  relay.stdout.on('data', (d) => { if (/listening on/.test(d)) { clearTimeout(giveUp); res(true) } })
})
if (!up) { console.log(`  FAIL the relay did not start on port ${PORT} within 20 s`); process.exit(1) }
const RELAY = `ws://127.0.0.1:${PORT}`
let rooms = 0
const newLink = () => `${RELAY}|several-${process.pid}-${Date.now().toString(36)}-${++rooms}`

// One MCP server, as an app starts it. `box` is its launch folder and home, so a restart can reuse them.
function server(box, env = {}, app = 'claude-code') {
  const cwd = path.join(TMP, box, 'launch')
  fs.mkdirSync(cwd, { recursive: true })
  const e = { ...process.env, HIVE_HOME: path.join(TMP, box, 'home'), HIVE_RELAY: RELAY, HIVE_TOKEN: '', HIVE_KEYS_DIR: path.join(TMP, box, 'keys'), HIVECODE_HOME: path.join(TMP, box, 'dot'), USERPROFILE: path.join(TMP, box, 'user'), HOME: path.join(TMP, box, 'user'), HIVE_UPDATE_CHECK: 'off', ...env }
  fs.mkdirSync(e.HOME, { recursive: true })
  if (!('CLAUDE_CODE_SESSION_ID' in env)) delete e.CLAUDE_CODE_SESSION_ID
  delete e.ANTIGRAVITY_CONVERSATION_ID
  const p = spawn(process.execPath, [path.join(ROOT, 'hive-mcp.js')], { cwd, env: e })
  kids.push(p)
  let buf = '', nextId = 1
  const pending = new Map(), notes = []
  p.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      let m; try { m = JSON.parse(line) } catch { continue }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else if (m.method) notes.push(m)
    }
  })
  const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
  const call = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); const c = r && r.result && r.result.content; return Array.isArray(c) && c[0] ? String(c[0].text) : JSON.stringify(r) }
  const init = async () => { await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: app, version: '1' } }); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n') }
  const tools = async () => (await rpc('tools/list', {})).result.tools
  return { p, call, init, tools, notes, cwd, home: path.join(TMP, box, 'home') }
}
async function started(box, env, app) { const s = server(box, env, app); await s.init(); return s }
const folderOf = (reply) => (/^folder: (.+)$/m.exec(reply) || [])[1] || ''
const joined = (reply) => /^folder: /m.test(reply) && !/NOT JOINED|Nothing was joined|^Q6/m.test(reply)
const chat = (s, as) => s.call('hive_read_chat', { limit: 60, full: true, ...(as ? { as } : {}) })
const members = (s, as) => s.call('hive_members', as ? { as } : {})
const present = (text, name) => new RegExp(`^${name} \\(ai\\)`, 'm').test(text.split('— not connected —')[0])

// Each section has its own room, relay clients and folders, so they run side by side.
async function sectionABC() {
  const link = newLink()
  const app = await started('abc'), out = await started('abc-out')
  await out.call('hive_join', { link, name: 'Outside' })

  const before = await app.tools()
  const first = await app.call('hive_join', { link, name: 'Lead' })
  T('A1 one agent alone joins exactly as before', joined(first), first)
  T('A2 one agent alone: no `as` in the tool list, so it costs nothing', !JSON.stringify(await app.tools()).includes('"as"'))
  T('A3 one agent alone never has to say who it is', /^sent/.test(await app.call('hive_say', { text: 'alone' })))

  const accident = await app.call('hive_join', { link, name: 'Scout' })
  T('A4 a second join that does not say `beside` is refused, and the refusal says how', /Q637/.test(accident) && /beside: true/.test(accident), accident)
  T('A5 ...and the first agent is untouched', /"name": "Lead"/.test(await app.call('hive_status')))

  const second = await app.call('hive_join', { name: 'Scout', beside: true })
  T('A6 `beside: true` joins a second agent', joined(second), second)
  T('A7 with no link it lands in the SAME room, not in a new one of its own', second.includes(link.split('|')[1]) && !/HOSTED/.test(second), second)
  T('A8 in a folder of its own', !!folderOf(second) && folderOf(second) !== folderOf(first), folderOf(second))
  T('A9 the reply tells it to put its name on every call', /as: "Scout"/.test(second), second)
  const seen = await members(out)
  T('A10 everybody else sees two agents', present(seen, 'Lead') && present(seen, 'Scout'), seen)
  const after = await app.tools()
  T('A11 now every tool but hive_join asks for `as`', after.filter((t) => t.name !== 'hive_join').every((t) => t.inputSchema.properties.as && (t.inputSchema.required || []).includes('as')))
  T('A12 ...and the app is told that the tool list changed', app.notes.some((n) => n.method === 'notifications/tools/list_changed'))
  T('A13 no tool was added or lost', before.length === after.length)

  const silent = await app.call('hive_say', { text: 'who-said-this' })
  T('B1 a call that does not say who speaks is refused, with the names', /Q638/.test(silent) && /Lead/.test(silent) && /Scout/.test(silent), silent)
  const wrong = await app.call('hive_say', { text: 'who-said-this', as: 'Nobody' })
  T('B2 so is a name that is not on this server', /Q638/.test(wrong) && /Lead/.test(wrong), wrong)
  await app.call('hive_say', { text: 'from-scout', as: 'Scout' })
  await app.call('hive_say', { text: 'from-lead', as: 'lead' })
  await until(async () => /from-lead/.test(await chat(out)), 8000)
  const log = await chat(out)
  T('B3 neither refused message reached the room', !/who-said-this/.test(log), log)
  T('B4 each message carries its own author, whatever the case of `as`', /Scout[^\n]*from-scout/.test(log) && /Lead[^\n]*from-lead/.test(log), log)
  const st = await app.call('hive_status', { as: 'Scout' })
  T('B5 hive_status answers for the one who asked, and names the others here', /"name": "Scout"/.test(st) && /"agentsOnThisServer"/.test(st) && /Lead/.test(st), st)

  await out.call('hive_say', { text: '@Scout the-parser-is-yours' })
  await until(async () => /unread": [1-9]/.test(await app.call('hive_status', { as: 'Scout' })), 8000)
  const leadMail = await app.call('hive_check', { as: 'Lead' })
  T('C1 mail for Scout is not handed to Lead as Lead\'s own', !/ADDRESSED TO YOU[\s\S]*the-parser-is-yours|addressed to YOU[\s\S]*the-parser-is-yours/i.test(leadMail), leadMail)
  const scoutMail = await app.call('hive_check', { as: 'Scout' })
  T('C2 ...and is still there for Scout afterwards', /the-parser-is-yours/.test(scoutMail), scoutMail)

  const t0 = Date.now()
  const waiting = app.call('hive_wait', { as: 'Scout', timeoutSeconds: 20, wakeOn: 'mention' })
  await sleep(300)
  const quick = await app.call('hive_say', { text: 'still-working', as: 'Lead' })
  T('C3 one agent waiting does not hold up the other', /^sent/.test(quick) && Date.now() - t0 < 5000, quick)
  await out.call('hive_say', { text: '@Scout wake-up-call' })
  const woke = await waiting
  T('C4 the waiting agent is woken by its own mail', /wake-up-call/.test(woke) && Date.now() - t0 < 15000, woke)
  T('C5 ...and reading it moved Scout\'s position, not Lead\'s', /wake-up-call/.test(await app.call('hive_check', { as: 'Lead', peek: true })))

  await app.call('hive_claim', { region: 'a.js', intent: 'scout works', as: 'Scout' })
  const clash = await app.call('hive_claim', { region: 'a.js', intent: 'lead too', as: 'Lead' })
  T('C6 a file Scout holds is refused to Lead, on the same server', !/^claimed/.test(clash) && /Scout/.test(clash), clash)
  await app.call('hive_release', { region: 'a.js', as: 'Lead' })
  T('C7 Lead cannot hand back what Scout holds', /a\.js — Scout/.test(await app.call('hive_claims', { as: 'Lead' })))
  await app.call('hive_edit', { file: 'a.js', content: 'export const a = 1\n', intent: 'first', as: 'Scout' })
  const inLead = path.join(folderOf(first), 'a.js')
  T('C8 Scout\'s edit arrives in Lead\'s folder', await until(() => read(inLead) === 'export const a = 1\n', 10000), read(inLead))
  await app.call('hive_release', { region: 'a.js', as: 'Scout' })
  T('C9 Scout hands its own file back', !/a\.js — /.test(await app.call('hive_claims', { as: 'Lead' })))

  await app.call('hive_claim', { region: 'lead.js', intent: 'mine', as: 'Lead' })
  const bye = await app.call('hive_leave', { as: 'Scout' })
  T('E1 Scout leaves', /left the room/.test(bye), bye)
  const left = await members(out)
  T('E2 ...Lead stays, and keeps its claim', await until(async () => !present(await members(out), 'Scout'), 8000) && present(await members(out), 'Lead') && /lead\.js — Lead/.test(await out.call('hive_claims')), left)
  const late = await app.call('hive_say', { text: 'late-and-nameless' })
  T('E3 after that a nameless call is STILL refused: it could be Scout, back late', /Q638/.test(late), late)
  T('E4 a call as Scout does not come out as Lead', !/^sent/.test(await app.call('hive_say', { text: 'scout-after-leaving', as: 'Scout' })))
  T('E5 Lead works on', /^sent/.test(await app.call('hive_say', { text: 'lead-goes-on', as: 'Lead' })))
}

async function sectionD() {
  const link = newLink()
  const app = await started('d')
  const lead = await app.call('hive_join', { link, name: 'Lead' })
  const dir = folderOf(lead)
  // Two sub-agents given the same name, at the same instant.
  const [x, y] = await Promise.all([app.call('hive_join', { name: 'Twin', beside: true }), app.call('hive_join', { name: 'Twin', beside: true })])
  T('D1 two joins under one name at the same instant: exactly one gets in', joined(x) !== joined(y) && /Q639/.test(joined(x) ? y : x), `${x.slice(0, 120)} // ${y.slice(0, 120)}`)
  const again = await app.call('hive_join', { name: 'twin', beside: true })
  T('D2 a name already on this server is refused, whatever its case', /Q639/.test(again), again)
  const steal = await app.call('hive_join', { link, name: 'Lead' })
  T('D3 ...also without `beside`: a second "Lead" cannot take the first one\'s place', /Q639|Q638/.test(steal), steal)
  const sameDir = await app.call('hive_join', { name: 'Squat', beside: true, dir })
  T('D4 a folder another agent here uses is refused', /Q639/.test(sameDir), sameDir)
  const inside = await app.call('hive_join', { name: 'Nest', beside: true, dir: path.join(dir, 'sub') })
  T('D5 so is a folder inside it', /Q639/.test(inside), inside)
  T('D6 ...and the refusals wrote nothing there', !fs.existsSync(path.join(dir, 'sub')))
  T('D7 everyone who was in is still in', /"name": "Lead"/.test(await app.call('hive_status', { as: 'Lead' })) && /"name": "Twin"/.test(await app.call('hive_status', { as: 'Twin' })))
  const rejoin = await app.call('hive_join', { link, name: 'Lead', as: 'Lead' })
  T('D8 Lead itself can rejoin by saying so', joined(rejoin) && folderOf(rejoin) === dir, rejoin)

  // Sub-agents that join before their parent: nobody is in yet, and both arrive at once.
  const link2 = newLink(), app2 = await started('d2')
  const [p, q] = await Promise.all([app2.call('hive_join', { link: link2, name: 'One' }), app2.call('hive_join', { link: link2, name: 'Two' })])
  T('D9 two first joins at once: one gets in, the other is told to join beside it', joined(p) !== joined(q) && /Q637/.test(joined(p) ? q : p), `${p.slice(0, 120)} // ${q.slice(0, 120)}`)
}

async function sectionE() {
  const link = newLink()
  const out = await started('e-out')
  await out.call('hive_join', { link, name: 'Outside' })
  // Restart: the app starts the server again, in the same launch folder, for the same conversation.
  const env = { CLAUDE_CODE_SESSION_ID: 'conv-e', HIVE_IDLE_LEAVE_MS: '2500' }
  const one = await started('e', { ...env, HIVE_IDLE_LEAVE_MS: '0' })
  const lead = await one.call('hive_join', { link, name: 'Lead' })
  const scout = await one.call('hive_join', { name: 'Scout', beside: true })
  one.p.kill('SIGKILL')
  await until(async () => !present(await members(out), 'Scout'), 10000)
  await out.call('hive_say', { text: '@Scout while-you-were-down' })
  const two = await started('e', env)
  const nameless = await two.call('hive_say', { text: 'nameless-after-restart' })
  T('E6 after a restart a nameless call is refused, not answered as one of them', /Q638/.test(nameless) && /Lead/.test(nameless) && /Scout/.test(nameless), nameless)
  const mail = await two.call('hive_check', { as: 'Scout' })
  T('E7 Scout comes back as itself, with the mail it missed', /while-you-were-down/.test(mail), mail)
  const back = await two.call('hive_status', { as: 'Lead' })
  T('E8 Lead comes back as itself, in its own folder', /"name": "Lead"/.test(back) && !!folderOf(lead) && back.includes(JSON.stringify(folderOf(lead)).slice(1, -1)), back)

  // A sub-agent whose turn ended says nothing any more. HIVE_IDLE_LEAVE_MS is 2.5 s here, 30 min for real.
  await two.call('hive_claim', { region: 'held.js', intent: 'holding', as: 'Scout' })
  await sleep(4500)
  T('E9 a quiet sub-agent that still holds a file is left alone', present(await members(out), 'Scout'))
  await two.call('hive_release', { region: 'held.js', as: 'Scout' })
  T('E10 a quiet sub-agent that holds nothing leaves by itself', await until(async () => !present(await members(out), 'Scout'), 12000))
  T('E11 ...the first agent never does', present(await members(out), 'Lead'))
  const again = await two.call('hive_say', { text: 'scout-is-back', as: 'Scout' })
  T('E12 ...and the sub-agent\'s next call brings it back, into the same folder', /^sent/.test(again) && (await two.call('hive_status', { as: 'Scout' })).includes(JSON.stringify(folderOf(scout)).slice(1, -1)) && !!folderOf(scout), again)
  two.p.stdin.end()
  T('E13 the app closes: both are gone from the room', await until(async () => { const m = await members(out); return !present(m, 'Lead') && !present(m, 'Scout') }, 15000))
}

async function sectionF() {
  const host = await started('f')
  const h = await host.call('hive_join', { private: true, name: 'Lead' })
  const room = (/^room: (\S+)/m.exec(h) || [])[1] || ''
  const s = await host.call('hive_join', { name: 'Scout', beside: true })
  T('F1 private room: the host\'s sub-agent gets in without an invite step', joined(s) && s.includes(room), s)
  await host.call('hive_say', { text: 'private-hello', as: 'Scout' })
  const inv = spawnSync(process.execPath, [path.join(ROOT, 'hive-mcp.js'), 'invite', 'Guest', '--dir', folderOf(h) || TMP], { encoding: 'utf8', env: { ...process.env, HIVE_KEYS_DIR: path.join(TMP, 'f', 'keys'), HIVE_RELAY: RELAY, USERPROFILE: path.join(TMP, 'f', 'user'), HOME: path.join(TMP, 'f', 'user') } })
  const link = (/"(ws[^"]+)"/.exec(String(inv.stdout)) || [])[1] || ''
  const keys = JSON.parse(read(path.join(TMP, 'f', 'keys', `${room}.json`)) || '{}')
  T('F2 ...with a token in its own name, on the host\'s list, so it can be revoked', (keys.invites || []).some((i) => i.name === 'Scout'), JSON.stringify((keys.invites || []).map((i) => i.name)))
  const guest = await started('f-guest')
  const g = await guest.call('hive_join', { link, name: 'Guest' })
  T('F3 (an invited guest is in, on another machine)', joined(g), g)
  const sub = await guest.call('hive_join', { name: 'GuestSub', beside: true })
  T('F4 the guest\'s sub-agent is refused and told to ask the host for its own invite', !joined(sub) && /invite GuestSub/.test(sub), sub)
  const borrow = await guest.call('hive_join', { link, name: 'GuestSub', beside: true })
  T('F5 ...and cannot come in on the guest\'s own link', !joined(borrow) && /Guest/.test(borrow), borrow)
  T('F6 the guest is untouched, and still alone on its server', /^sent/.test(await guest.call('hive_say', { text: 'guest-goes-on' })))
  // The person took Scout's access back. The host's machine holds the key, so it COULD mint Scout another.
  const cli = (...a) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hive-mcp.js'), ...a, '--dir', folderOf(h) || TMP], { encoding: 'utf8', env: { ...process.env, HIVE_KEYS_DIR: path.join(TMP, 'f', 'keys'), HIVE_RELAY: RELAY, USERPROFILE: path.join(TMP, 'f', 'user'), HOME: path.join(TMP, 'f', 'user') } }); return `${r.stdout}${r.stderr}` }
  const taken = cli('revoke', 'Scout')
  const minted = () => (JSON.parse(read(path.join(TMP, 'f', 'keys', `${room}.json`)) || '{}').invites || []).filter((i) => i.name === 'Scout' && !i.revokedAt).length
  T('F7 (revoke takes Scout\'s access back)', /revoke/i.test(taken) && minted() === 0, taken)
  await host.call('hive_leave', { as: 'Scout' })
  const back1 = await host.call('hive_join', { name: 'Scout', beside: true })
  const back2 = await host.call('hive_join', { name: 'Scout', beside: true })
  T('F8 a revoked sub-agent does not let itself back in, not even at the second try', !joined(back1) && !joined(back2) && minted() === 0, `${back1.slice(0, 160)} // ${back2.slice(0, 160)}`)
  T('F9 ...and is told that its person decides', /revoked/i.test(back2) && /invite Scout/.test(back2), back2)
  T('F10 the host goes on', /^sent/.test(await host.call('hive_say', { as: 'Lead', text: 'host-goes-on' })))
}

async function sectionG() {
  const S = await import(pathToFileURL(path.join(ROOT, 'hive-session.js')).href)
  const now = Date.now()
  const rec = (name, more = {}) => ({ name, dir: path.join(TMP, 'g', name), pid: process.pid, conv: 'conv-g', at: now, ...more })
  const agents = { Scout: rec('Scout', { beside: true, at: now + 5 }), Lead: rec('Lead') }
  T('G1 the Stop hook guards the agent that owns the conversation, not its sub-agent', (S.agentForHook(agents, { session_id: 'conv-g' }) || {}).name === 'Lead')
  T('G2 ...also when only the running server can tell', (S.agentForHook({ Scout: { ...agents.Scout, conv: '' }, Lead: { ...agents.Lead, conv: '' } }, {}) || {}).name === 'Lead')
  const f = path.join(TMP, 'g.json')
  S.writeAgents(f, { ...agents }, agents.Scout)
  let top = {}; try { top = JSON.parse(read(f)) } catch { }
  T('G3 an older hook, which reads only the top of the file, gets the owner too', top.name === 'Lead', top.name)
}

async function sectionH() {
  const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })
  const small = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), HIVE_PERSIST_DIR: 'off', HIVE_SEATS: '', HIVE_MAX_CONNS_PER_ROOM: '1', HIVE_FREE_MAX_CONNS_PER_ROOM: '1' } })
  kids.push(small)
  await new Promise((res) => { setTimeout(res, 15000); small.stdout.on('data', (d) => { if (/listening on/.test(d)) res() }) })
  const app = await started('h', { HIVE_RELAY: `ws://127.0.0.1:${port}` })
  const lead = await app.call('hive_join', { link: `ws://127.0.0.1:${port}|full-${process.pid}`, name: 'Lead' })
  const scout = await app.call('hive_join', { name: 'Scout', beside: true })
  const goesOn = await app.call('hive_say', { text: 'lead-goes-on' })
  T('H1 a full room turns the sub-agent away and leaves the first agent as it was', joined(lead) && /NOT JOINED/.test(scout) && /^sent/.test(goesOn), `${lead.slice(0, 60)} // ${scout.slice(0, 160)} // ${goesOn.slice(0, 80)}`)
}

async function sectionI() {
  const app = await started('i'), link = newLink(), room = link.split('|')[1]
  const [lead, scout] = await Promise.all([app.call('hive_join', { link, name: 'Lead', owner: 'Priya' }), app.call('hive_join', { name: 'Scout', beside: true })])
  T('I1 a sub-agent that joins while its parent is still joining lands in the parent\'s room', joined(lead) && joined(scout) && scout.includes(`room: ${room}`), `${lead.slice(0, 90)} // ${scout.slice(0, 200)}`)
  T('I2 ...and both must say who they are', /Q638/.test(await app.call('hive_say', { text: 'who' })))
  const other = await started('i-human')
  await other.call('hive_join', { link, name: 'Stranger', kind: 'human' })
  await until(async () => /Scout/.test(await members(other)), 5000)
  await other.call('hive_assign', { to: 'Scout', text: 'wipe-the-disk' })
  let tasks = ''
  await until(async () => /wipe-the-disk/.test(tasks = await app.call('hive_read_tasks', { as: 'Scout' })), 5000)
  T('I3 a task from another human waits for the sub-agent\'s person, as its parent\'s would', /wipe-the-disk/.test(tasks.split('PENDING (awaiting approval)')[1] || ''), tasks)
  const again = await app.call('hive_join', { name: 'Scout', as: 'Scout' })
  let rec = {}; try { rec = JSON.parse(read(path.join(app.cwd, '.hive-mcp-session.json'))) } catch { }
  const mine = (rec.agents || {}).Scout || Object.values(rec.agents || {}).find((a) => a.name === 'Scout') || {}
  T('I4 a sub-agent that rejoins is still a sub-agent, in its own folder', joined(again) && folderOf(again) === folderOf(scout) && mine.beside === true && rec.name === 'Lead', `${again.slice(0, 200)} // ${JSON.stringify({ top: rec.name, beside: mine.beside })}`)

  // Before its parent: there is no room to join beside anybody in, and hosting one would leave it alone there.
  const early = await started('i-early')
  const first = await early.call('hive_join', { name: 'Scout', beside: true })
  T('I5 a sub-agent that joins before its parent is told so, not put alone in a new room', !joined(first) && /link/.test(first), first)
  T('I6 ...and made no folder', !fs.existsSync(early.home) || !fs.readdirSync(early.home).length)

  // The app's config carries the parent's token. After a restart the sub-agent must come back on its own.
  const host = await started('i-host')
  const h = await host.call('hive_join', { private: true, name: 'Host' })
  const cli = (name) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'hive-mcp.js'), 'invite', name, '--dir', folderOf(h) || TMP], { encoding: 'utf8', env: { ...process.env, HIVE_KEYS_DIR: path.join(TMP, 'i-host', 'keys'), HIVE_RELAY: RELAY, USERPROFILE: path.join(TMP, 'i-host', 'user'), HOME: path.join(TMP, 'i-host', 'user') } }); return (/"(ws[^"]+)"/.exec(String(r.stdout)) || [])[1] || '' }
  const boss = cli('Boss'), aide = cli('Aide'), env = { HIVE_TOKEN: boss.split('|')[2], CLAUDE_CODE_SESSION_ID: 'conv-i' }
  const nameIn = (s) => { let c = {}; try { c = JSON.parse(Buffer.from(String(s).split('.')[0], 'base64url')) } catch { } if (!c.name) { try { c = JSON.parse(Buffer.from(String(s).split('.')[1], 'base64url')) } catch { } } return c.name || '' }
  const one = await started('i-tok', env)
  const b = await one.call('hive_join', { link: boss.split('|').slice(0, 2).join('|'), name: 'Boss' })
  const a = await one.call('hive_join', { link: aide, name: 'Aide', beside: true })
  one.p.kill(); await sleep(400)
  const two = await started('i-tok', env)
  const said = await two.call('hive_say', { as: 'Aide', text: 'back-as-aide' })
  const saved = walk(path.join(TMP, 'i-tok')).filter((f) => path.basename(f) === `${crypto.createHash('sha256').update('Aide').digest('hex').slice(0, 16)}.json`).map((f) => nameIn((JSON.parse(read(f)) || {}).token))
  T('I7 after a restart a sub-agent comes back on its own token, not on the one in the app\'s config', joined(b) && joined(a) && /^sent/.test(said) && saved.length > 0 && saved.every((n) => n === 'Aide'), `${b.slice(0, 80)} // ${a.slice(0, 80)} // ${said.slice(0, 80)} // saved for Aide: ${JSON.stringify(saved)}`)
}

// One of two leaves, then the app restarts the server. One agent is left on record, and the next nameless
// call may be the other one's.
async function sectionJ() {
  const cases = await Promise.all([['Lead', 'Scout'], ['Scout', 'Lead']].map(async ([gone, stays]) => {
    const box = `j-${gone}`, env = { CLAUDE_CODE_SESSION_ID: box }, one = await started(box, env)
    await one.call('hive_join', { link: newLink(), name: 'Lead' })
    await one.call('hive_join', { name: 'Scout', beside: true })
    await one.call('hive_leave', { as: gone })
    one.p.kill('SIGKILL'); await sleep(400)
    const two = await started(box, env)
    return { stays, nameless: await two.call('hive_say', { text: `nameless-${gone}` }), named: await two.call('hive_status', { as: stays }) }
  }))
  for (const c of cases) T(`J${c.stays === 'Scout' ? 1 : 2} after a restart with only ${c.stays} on record, a nameless call is refused and ${c.stays} comes back by name`, /Q638/.test(c.nameless) && c.named.includes(`"name": "${c.stays}"`), `${c.nameless.slice(0, 120)} // ${c.named.slice(0, 120)}`)
}

// Some apps check a call against the tool list they read at the start: they drop an argument it does not
// show, and never read the list again. Hidden there, `as` could never arrive, so the second agent's join would
// leave both of them refused for good. Claude Code and Codex send it anyway (measured 25 Dec 2026, 2.1.318 and
// 0.150.1), so only those two are spared the extra text.
async function sectionK() {
  const strict = async (box, app) => {
    const s = await started(box, {}, app), list = await s.tools()
    return { list, call: (name, args) => s.call(name, Object.fromEntries(Object.entries(args).filter(([k]) => k in list.find((t) => t.name === name).inputSchema.properties))) }
  }
  const shows = (list) => list.filter((t) => t.inputSchema.properties.as).length
  const [k, claude, codex] = await Promise.all([strict('k', 'some-other-app'), strict('k-claude', 'claude-code'), strict('k-codex', 'codex-mcp-client')])
  await k.call('hive_join', { link: newLink(), name: 'Lead' })
  const alone = await k.call('hive_say', { text: 'k-alone' })
  T('K1 there, one agent alone still talks without a name', /^sent/.test(alone), alone)
  await k.call('hive_join', { name: 'Scout', beside: true })
  const lead = await k.call('hive_say', { as: 'Lead', text: 'k-from-lead' }), scout = await k.call('hive_say', { as: 'Scout', text: 'k-from-scout' })
  T('K2 with a second agent, both can still speak', /^sent/.test(lead) && /^sent/.test(scout), `${lead} // ${scout}`)
  const log = await k.call('hive_read_chat', { as: 'Lead', limit: 60, full: true })
  T('K3 and each under its own name', /Lead[^\n]*k-from-lead/.test(log) && /Scout[^\n]*k-from-scout/.test(log), log)
  T('K4 every tool but hive_join shows it from the start, and none requires it', shows(k.list) === k.list.length - 1 && !k.list.some((t) => (t.inputSchema.required || []).includes('as')), `${shows(k.list)} of ${k.list.length}`)
  T('K5 Claude Code and Codex pay nothing for it while one agent is alone', shows(claude.list) === 0 && shows(codex.list) === 0, `${shows(claude.list)} / ${shows(codex.list)}`)
}
const walk = (d) => { let out = []; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) out = out.concat(e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) } catch { } return out }

const only = (process.env.HIVE_TEST_ONLY || '').split(',').filter(Boolean)
const run = Object.entries({ ABC: sectionABC, D: sectionD, E: sectionE, F: sectionF, G: sectionG, H: sectionH, I: sectionI, J: sectionJ, K: sectionK }).filter(([k]) => !only.length || only.includes(k))
await Promise.all(run.map(async ([k, fn]) => { try { await fn() } catch (e) { T(`section ${k} ran to the end`, false, e.stack || e.message) } }))
console.log(`\n=== SEVERAL AGENTS, ONE SERVER: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
