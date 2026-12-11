#!/usr/bin/env node
// The homepage, in a real browser. Every check here is one of the ways the page can go wrong for a
// stranger on their own machine, written down before the page was built (F1-F18 in
// docs/HOMEPAGE-SPEC.md). Each one is tested where it would actually show: a real headless Chrome, driven
// over the DevTools protocol, against public/ served from localhost.
//
//   node tests/site-home-test.mjs                 the shipped page
//   node tests/site-home-test.mjs --page=<file>   any other version of it (red proofs)
//
// Needs Chrome or Chromium. Set CHROME_PATH if it is not in a usual place. No Chrome is a FAILURE,
// not a skip: a suite that silently checks nothing has told you nothing.
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC = path.join(ROOT, 'public')
const pageArg = (process.argv.find((a) => a.startsWith('--page=')) || '').slice(7)
const PAGE = pageArg ? path.resolve(pageArg) : path.join(PUBLIC, 'index.html')

let pass = 0, fail = 0
const T = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '   ' + detail : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findChrome() {
  const c = [process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
  for (const p of c) if (p && fs.existsSync(p)) return p
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try { const p = execFileSync('which', [name], { encoding: 'utf8' }).trim(); if (p) return p } catch {}
  }
  return null
}
const CHROME = findChrome()
if (!CHROME) { console.log('FAIL no Chrome or Chromium found; set CHROME_PATH'); process.exit(1) }

// ── a static server for public/, with a feedback endpoint the test controls ────────────────────
let feedbackMode = 'ok'
const feedbackBodies = []
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' }
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://local')
  if (u.pathname === '/api/feedback') {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      feedbackBodies.push(body)
      if (feedbackMode === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') }
      else { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"Not sent: Discord did not answer."}') }
    })
    return
  }
  const file = u.pathname === '/' ? PAGE : path.join(PUBLIC, decodeURIComponent(u.pathname))
  if (file !== PAGE && !file.startsWith(PUBLIC)) { res.writeHead(403); return res.end() }
  if (/\.mp4$/.test(file)) { res.writeHead(404); return res.end() }          // videos are not under test
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }); res.end(data)
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const ORIGIN = `http://127.0.0.1:${server.address().port}`

// ── Chrome over the DevTools protocol ────────────────────────────────────────────────────────────
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-site-test-'))
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
const wsUrl = await new Promise((res, rej) => {
  let buf = ''
  chrome.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]) })
  setTimeout(() => rej(new Error('Chrome did not start within 20 s')), 20000)
})
const sock = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
await new Promise((r, j) => { sock.once('open', r); sock.once('error', j) })
let seq = 0
const pending = new Map(), listeners = new Set()
sock.on('message', (raw) => {
  const msg = JSON.parse(raw)
  if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result) }
  else for (const fn of listeners) fn(msg)
})
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej }); sock.send(JSON.stringify({ id, method, params, sessionId }))
})

// counts every animation frame the page asks for, and remembers the last pointerup's type
const PRE = `window.__raf = 0; (() => { const r = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => { window.__raf++; return r(cb) } })();
  window.__ev = {}; for (const t of ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'pointercancel']) addEventListener(t, (e) => { window.__ev[t] = (window.__ev[t] || 0) + 1 }, true);
  addEventListener('pointerup', (e) => { window.__lastUp = e.pointerType }, true);`

async function open({ width = 1440, height = 900, mobile = false, dpr = 1, hash = '', noJs = false, reduced = false, pre = '', touch = false, settle = 500 } = {}) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const s = (m, p) => send(m, p, sessionId)
  const requests = []
  let loaded = false
  const on = (msg) => {
    if (msg.sessionId !== sessionId) return
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url)
    if (msg.method === 'Page.loadEventFired') loaded = true
  }
  listeners.add(on)
  await s('Page.enable'); await s('Network.enable'); await s('Runtime.enable')
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile })
  if (touch) await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  if (noJs) await s('Emulation.setScriptExecutionDisabled', { value: true })
  if (reduced) await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await s('Page.addScriptToEvaluateOnNewDocument', { source: PRE + pre })
  await s('Page.navigate', { url: ORIGIN + '/' + hash })
  for (let i = 0; i < 150 && !loaded; i++) await sleep(100)
  await sleep(settle)
  const ev = async (expression) => {
    const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text)
    return r.result.value
  }
  return {
    s, ev, requests,
    mouse: (x, y) => s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
    rafOver: async (ms) => { await ev('window.__raf = 0'); await sleep(ms); return ev('window.__raf') },
    close: async () => { listeners.delete(on); await send('Target.closeTarget', { targetId }) },
  }
}
const center = (id) => `(() => { const c = document.getElementById('${id}'); scrollTo({ top: c.offsetTop + c.offsetHeight / 2 - innerHeight / 2, behavior: 'instant' }); return scrollY })()`
// how far the dots are from where the current chapter says they belong (a sample of 60)
const offShape = `(() => { const f = window.__hcField, n = f.state().dots; let worst = 0;
  for (let k = 0; k < 60; k++) { const i = Math.floor(k * n / 60), a = f.node(i), b = f.target(i); worst = Math.max(worst, Math.hypot(a[0] - b[0], a[1] - b[1])) }
  return +worst.toFixed(2) })()`
async function check(name, fn) { try { await fn() } catch (e) { T(name, false, 'threw: ' + String(e.message || e).split('\n')[0]) } }

console.log(`# the homepage in Chrome: ${path.relative(ROOT, PAGE) || PAGE}`)

// ── anti-vacuity: the browser really animates, so "no frames" below means something ──────────────
await check('V0 the test browser runs animation frames and the page is visible', async () => {
  const pg = await open()
  const vis = await pg.ev('document.visibilityState')
  await pg.mouse(700, 450); const busy = await pg.rafOver(500)
  T('V0 the test browser runs animation frames and the page is visible', vis === 'visible' && busy > 10, `visibility ${vis}, ${busy} frames in 0.5 s of pointer movement`)
  await pg.close()
})

// ── F1 scripts blocked / F2 no IntersectionObserver: never a blank page ─────────────────────────
const hiddenHeadings = `(() => { const hs = [...document.querySelectorAll('h1, h2')]; const hidden = hs.filter((h) => {
  for (let e = h; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.opacity === '0' || cs.visibility === 'hidden' || cs.display === 'none') return true }
  return false }).map((h) => h.textContent.trim().slice(0, 36)); return { n: hs.length, hidden } })()`
await check('F1 scripts blocked: every heading on the page is visible', async () => {
  const pg = await open({ noJs: true })
  const r = await pg.ev(hiddenHeadings)
  T('F1 scripts blocked: every heading on the page is visible', r.n >= 10 && r.hidden.length === 0, `${r.n} headings; hidden: ${r.hidden.join(' | ') || 'none'}`)
  await pg.close()
})
await check('F2 a browser with no IntersectionObserver: every heading is visible', async () => {
  const pg = await open({ pre: 'delete window.IntersectionObserver;' })
  const gone = await pg.ev(`!('IntersectionObserver' in window)`)
  await pg.ev(center('c3')); await sleep(900)
  const r = await pg.ev(hiddenHeadings)
  T('F2 a browser with no IntersectionObserver: every heading is visible', gone && r.n >= 10 && r.hidden.length === 0, `observer removed: ${gone}; hidden: ${r.hidden.join(' | ') || 'none'}`)
  await pg.close()
})

// ── F3 a weak machine on a big screen: the cost of a frame, capped ───────────────────────────────
await check('F3 4K screen: at most ~1,400 dots and every chapter costs < 6 ms a frame', async () => {
  const pg = await open({ width: 3840, height: 2160 })
  const r = await pg.ev(`[0, 1, 2, 3, 4, 5].map((c) => window.__hcField.bench(c))`)
  const worst = Math.max(...r.map((x) => x.msPerFrame))
  T('F3 4K screen: at most ~1,400 dots and every chapter costs < 6 ms a frame', r[0].dots <= 1400 && worst < 6, `${r[0].dots} dots, worst chapter ${worst} ms (budget 16.7 ms)`)
  await pg.close()
  const lap = await open()
  const l = await lap.ev(`[0, 1, 2, 3, 4, 5].map((c) => window.__hcField.bench(c))`)
  console.log(`     (1440x900: ${l[0].dots} dots, worst chapter ${Math.max(...l.map((x) => x.msPerFrame))} ms)`)
  await lap.close()
})

// ── F4 left open with nothing happening: the loop sleeps, even on the trembling chapter ─────────
await check('F4 idle for 4 s on chapter 02, pointer still over the page: no frames run', async () => {
  const pg = await open()
  await pg.ev(center('c2')); await pg.mouse(700, 450); await pg.mouse(720, 460)
  const busy = await pg.rafOver(400)
  await sleep(4000)
  const idle = await pg.rafOver(1000)
  T('F4 idle for 4 s on chapter 02, pointer still over the page: no frames run', busy > 5 && idle === 0, `${busy} frames while active, ${idle} in the idle second`)
  await pg.close()
})

// ── F5 a phone: the finger lifts, the ring goes, the loop sleeps ─────────────────────────────────
await check('F5 phone: after a touch ends, no ring and no frames', async () => {
  // A tap ends in pointerup. A drag ends in pointercancel, because the browser takes the finger over
  // to scroll -- which is what a real phone does, and the case the old page never handled.
  for (const [kind, moves, ends] of [['tap', [], 'pointerup'], ['drag', [[220, 470], [240, 560]], 'pointercancel']]) {
    const pg = await open({ width: 390, height: 844, mobile: true, dpr: 2, touch: true })
    await pg.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 400, id: 1 }] })
    for (const [x, y] of moves) await pg.s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] })
    await pg.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await sleep(4000)
    const evs = await pg.ev('window.__ev')
    const idle = await pg.rafOver(1000)
    const st = await pg.ev('window.__hcField ? window.__hcField.state() : null')
    T(`F5 phone ${kind}: once the finger is off, no ring and no frames`,
      (evs.pointerdown || 0) >= 1 && (evs[ends] || 0) >= 1 && idle === 0 && st && st.pointer === false,
      `events ${JSON.stringify(evs)}; ${idle} frames in the idle second; pointer still held: ${st ? st.pointer : 'n/a'}`)
    await pg.close()
  }
})

// ── F6 the address bar hides on an iPhone: the field does not rebuild under the reader ──────────
await check('F6 phone address bar (height-only resize): the dots stay put', async () => {
  const coarse = `(() => { const mm = window.matchMedia.bind(window); window.matchMedia = (q) => /pointer:\\s*coarse/.test(q)
    ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : mm(q) })();`
  const pg = await open({ width: 390, height: 700, mobile: true, dpr: 2, pre: coarse })
  await pg.ev(center('c3')); await sleep(1500)
  const before = await pg.ev(`[0, 50, 100, 150, 200, 250].map((i) => window.__hcField.node(i))`)
  await pg.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true })
  await sleep(700)
  const h = await pg.ev('innerHeight')
  const after = await pg.ev(`[0, 50, 100, 150, 200, 250].map((i) => window.__hcField.node(i))`)
  const moved = Math.max(...before.map((b, k) => Math.hypot(b[0] - after[k][0], b[1] - after[k][1])))
  // the control: a real change of screen (width) DOES rebuild, so the check above can see a rebuild
  await pg.s('Emulation.setDeviceMetricsOverride', { width: 430, height: 780, deviceScaleFactor: 2, mobile: true })
  await sleep(700)
  const rebuilt = await pg.ev(`[0, 50, 100, 150, 200, 250].map((i) => window.__hcField.node(i))`)
  const moved2 = Math.max(...after.map((b, k) => Math.hypot(b[0] - rebuilt[k][0], b[1] - rebuilt[k][1])))
  T('F6 phone address bar (height-only resize): the dots stay put', h === 780 && moved < 1 && moved2 > 5,
    `viewport now ${h}px tall; dots moved ${moved.toFixed(2)}px (a width change moved them ${moved2.toFixed(1)}px)`)
  await pg.close()
})

// ── F7 reduced motion: nothing animates, the shape is drawn still, the text has no fade ─────────
await check('F7 reduced motion: no animation loop, shape in place, no text fade', async () => {
  const pg = await open({ reduced: true })
  await pg.ev(center('c3')); await sleep(800)
  const frames = await pg.rafOver(1200)
  await pg.mouse(900, 400); await pg.mouse(950, 420)
  const afterPointer = await pg.rafOver(800)
  const st = await pg.ev('window.__hcField.state()')
  const off = await pg.ev(offShape)
  const fade = await pg.ev(`document.documentElement.classList.contains('js-fade')`)
  T('F7 reduced motion: no animation loop, shape in place, no text fade',
    st.still && frames === 0 && afterPointer === 0 && off < 0.5 && !fade && Math.abs(st.p - 3) < 0.3,
    `still=${st.still}, frames idle ${frames}, after pointer ${afterPointer}, dots ${off}px off the chapter-3 shape, fade class ${fade}`)
  await pg.close()
})

// ── F8 a hidden tab does not draw, whatever events it still receives ────────────────────────────
await check('F8 hidden tab: no frames even when events arrive', async () => {
  const pg = await open()
  await pg.ev(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'))`)
  await sleep(200)
  await pg.ev('window.__raf = 0')
  for (let i = 0; i < 6; i++) { await pg.mouse(300 + i * 40, 300); await pg.ev('scrollBy(0, 40)'); await sleep(80) }
  const frames = await pg.ev('window.__raf')
  T('F8 hidden tab: no frames even when events arrive', frames === 0, `${frames} frames requested while hidden`)
  await pg.close()
})

// ── F9 old links land, and a reload or a deep link starts in shape ──────────────────────────────
await check('F9 every old anchor exists; /#feedback lands; /#c3 starts in shape', async () => {
  const ids = ['primitives', 'works', 'proof', 'how', 'integrations', 'install', 'feedback']
  const pg = await open({ hash: '#feedback', settle: 900 })
  const missing = await pg.ev(`${JSON.stringify(ids)}.filter((id) => !document.getElementById(id))`)
  const top = await pg.ev(`Math.round(document.getElementById('feedback').getBoundingClientRect().top)`)
  await pg.close()
  T('F9a every anchor the old page had still exists', missing.length === 0, missing.length ? 'missing: ' + missing.join(', ') : ids.join(', '))
  T('F9b /#feedback lands on the form', top >= 0 && top < 300, `#feedback top at ${top}px`)
  const pg2 = await open({ hash: '#c3', settle: 150 })
  const st = await pg2.ev('window.__hcField.state()')
  const off = await pg2.ev(offShape)
  T('F9c /#c3 opens with the dots already in chapter 3\'s shape', Math.abs(st.p - 3) < 0.6 && off < 3, `at chapter ${st.p}, dots ${off}px off the shape 150 ms after load`)
  await pg2.close()
})

// ── F10 a copy button never claims a copy that did not happen ───────────────────────────────────
await check('F10 clipboard refused: the button does not say "copied", the command is selected', async () => {
  const refuse = `try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } }) } catch (e) {}
    document.execCommand = () => false;`
  const pg = await open({ pre: refuse })
  const r = await pg.ev(`(async () => { const b = document.querySelector('.cp'); b.click(); await new Promise((r) => setTimeout(r, 150));
    return { label: b.textContent, selected: String(getSelection()).trim() } })()`)
  T('F10a clipboard refused: the button does not say "copied", the command is selected',
    !/^copied$/i.test(r.label) && r.selected === 'npx -y hivecode-mcp@latest setup', `label "${r.label}", selection "${r.selected}"`)
  await pg.close()
  const allow = `window.__copied = null; try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copied = t; return Promise.resolve() } } }) } catch (e) {}`
  const pg2 = await open({ pre: allow })
  const r2 = await pg2.ev(`(async () => { const b = document.querySelector('.cp'); b.click(); await new Promise((r) => setTimeout(r, 150));
    return { label: b.textContent, copied: window.__copied } })()`)
  T('F10b clipboard allowed: "copied", and exactly the command (no "$ " prompt)', r2.label === 'copied' && r2.copied === 'npx -y hivecode-mcp@latest setup', `label "${r2.label}", copied "${r2.copied}"`)
  await pg2.close()
})

// ── F11 every screen: nothing off the side, no chapter's text spilling into the next ────────────
for (const [w, h, mobile] of [[375, 812, true], [768, 1024, true], [740, 360, true], [1024, 700, false], [1440, 900, false]]) {
  await check(`F11 ${w}x${h}: no sideways scroll, every chapter holds its text`, async () => {
    const pg = await open({ width: w, height: h, mobile, dpr: mobile ? 2 : 1 })
    const r = await pg.ev(`(() => { const over = document.documentElement.scrollWidth - innerWidth;
      const spill = [...document.querySelectorAll('.ch')].filter((c) => { const t = c.querySelector('.tx');
        return t.offsetTop + t.offsetHeight > c.offsetTop + c.offsetHeight + 1 }).map((c) => c.id);
      return { over, spill, chapters: document.querySelectorAll('.ch').length } })()`)
    T(`F11 ${w}x${h}: no sideways scroll, every chapter holds its text`, r.chapters === 6 && r.over <= 0 && r.spill.length === 0,
      `overflow ${r.over}px; chapters spilling: ${r.spill.join(', ') || 'none'}`)
    await pg.close()
  })
}

// ── F12 nothing loads from anyone else ───────────────────────────────────────────────────────────
await check('F12 every request the page makes is to its own origin', async () => {
  const pg = await open({ settle: 800 })
  await pg.ev(`(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo({ top: y, behavior: 'instant' }); await new Promise((r) => setTimeout(r, 40)) }
    document.querySelectorAll('details').forEach((d) => { d.open = true }) })()`)
  await sleep(800)
  const foreign = pg.requests.filter((u) => !u.startsWith(ORIGIN) && !u.startsWith('data:'))
  T('F12 every request the page makes is to its own origin', pg.requests.length > 3 && foreign.length === 0,
    `${pg.requests.length} requests; to other origins: ${foreign.slice(0, 3).join(', ') || 'none'}`)
  await pg.close()
})

// ── F13 the feedback form: "Sent" only when it was ────────────────────────────────────────────
await check('F13 feedback: a failed send keeps the text; a good one says Sent', async () => {
  const submit = (text) => `(async () => { const f = document.getElementById('fb'); f.elements.message.value = ${JSON.stringify(text)};
    f.requestSubmit(); const s = document.getElementById('fb-status');
    for (let i = 0; i < 100 && (s.textContent === '' || /Sending/.test(s.textContent)); i++) await new Promise((r) => setTimeout(r, 50));
    return { status: s.textContent, kept: f.elements.message.value } })()`
  const pg = await open()
  feedbackMode = 'fail'
  const bad = await pg.ev(submit('the dots are great'))
  T('F13a server fails: says "Not sent" and the text stays in the box', /Not sent/.test(bad.status) && bad.kept === 'the dots are great', `"${bad.status.slice(0, 60)}", box: "${bad.kept}"`)
  feedbackMode = 'ok'
  const good = await pg.ev(submit('the dots are great'))
  const last = JSON.parse(feedbackBodies[feedbackBodies.length - 1] || '{}')
  T('F13b server stores it: "Sent", box cleared, the message arrived', /^Sent/.test(good.status) && good.kept === '' && last.message === 'the dots are great' && feedbackBodies.length === 2,
    `"${good.status}", ${feedbackBodies.length} posts received`)
  await pg.close()
})

// ── F17 structure a screen reader can follow ─────────────────────────────────────────────────────
await check('F17 one h1, decorative canvas hidden, chapter links labelled', async () => {
  const pg = await open()
  const r = await pg.ev(`({ h1: document.querySelectorAll('h1').length, canvas: document.getElementById('kinetic-canvas').getAttribute('aria-hidden'),
    unlabelled: [...document.querySelectorAll('.rail a')].filter((a) => !a.getAttribute('aria-label')).length, rail: document.querySelectorAll('.rail a').length,
    noHeading: [...document.querySelectorAll('.ch')].filter((c) => !c.querySelector('h1, h2')).length })`)
  T('F17 one h1, decorative canvas hidden, chapter links labelled', r.h1 === 1 && r.canvas === 'true' && r.rail === 6 && r.unlabelled === 0 && r.noHeading === 0,
    JSON.stringify(r))
  await pg.close()
})

console.log(`\n=== SITE HOME: ${pass} passed, ${fail} failed ===`)
sock.close(); chrome.kill(); server.close()
await sleep(300)
try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
