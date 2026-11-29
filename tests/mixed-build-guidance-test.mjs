// Bug 9: Mixed-builds warning must identify which build to align on and give the person the exact command
// (never ordering the agent itself to execute a room-supplied command).
//
//   node tests/mixed-build-guidance-test.mjs

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _test } from '../hive-mcp.js'
import { VERSION, VERSION_LABEL } from '../hive-version.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.HIVE_TEST_PORT) || (27500 + (process.pid % 12000))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
const T = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  -- ${detail}` : ''}`)
  if (ok) pass++; else fail++
}

const mixedLine = _test.mixedLine

console.log('# 1. hive_join mixedLine: release mismatch (teammate older vs joiner older)')
{
  const membersPeerOlder = [
    { name: 'Me', kind: 'ai', hv: '0.12.4+aaaaaaa' },
    { name: 'Old', kind: 'ai', hv: '0.12.2+bbbbbbb' },
    { name: 'Same', kind: 'ai', hv: '0.12.4+aaaaaaa' },
    { name: 'Ganesh', kind: 'human' },
  ]
  const line1 = mixedLine(membersPeerOlder, 'Me', '0.12.4+aaaaaaa')
  T('preserves existing header naming older member and both builds', /MIXED BUILDS: Old runs 0\.12\.2\+bbbbbbb; you run 0\.12\.4\+aaaaaaa/.test(line1), line1)
  T('identifies newest release in room (0.12.4) as target', line1.includes('0.12.4') && /newest|align/i.test(line1), line1)
  T('gives exact npx setup command pinned to target release', line1.includes('npx -y hivecode-mcp@0.12.4 setup'), line1)
  T('addressed to the person ("tell your person"), never ordering the agent to run a command', /tell your person/i.test(line1) && !/Call your (Bash|run_command)/i.test(line1), line1)

  const membersJoinerOlder = [
    { name: 'Me', kind: 'ai', hv: '0.14.15' },
    { name: 'Claude-3', kind: 'ai', hv: '0.14.16' },
  ]
  const line2 = mixedLine(membersJoinerOlder, 'Me', '0.14.15')
  T('when joiner is older, names 0.14.16 as newest release and gives npx -y hivecode-mcp@0.14.16 setup', line2.includes('0.14.16') && line2.includes('npx -y hivecode-mcp@0.14.16 setup'), line2)
  T('still addressed to the person ("tell your person")', /tell your person/i.test(line2), line2)
}

console.log('# 2. hive_join mixedLine: today\'s exact bug — same release, npm build vs git commit (0.14.16+819837a vs 0.14.16)')
{
  const todayRoom = [
    { name: 'Antigravity', kind: 'ai', hv: '0.14.16' },
    { name: 'Opus-Cloud', kind: 'ai', hv: '0.14.16+819837a' },
    { name: 'Ganesh', kind: 'human' },
  ]
  const lineToday = mixedLine(todayRoom, 'Antigravity', '0.14.16')
  T('explains same release (0.14.16) from different sources (npm release vs git commit)', /same release/i.test(lineToday) && /819837a/.test(lineToday), lineToday)
  T('gives both ways for the person to align: published npx command AND git commit sha', lineToday.includes('npx -y hivecode-mcp@0.14.16 setup') && /git checkout 819837a/.test(lineToday), lineToday)
  T('addressed to the person ("tell your person")', /tell your person/i.test(lineToday), lineToday)

  // Symmetric: two different git commits on the same release
  const twoCommits = [
    { name: 'A', kind: 'ai', hv: '0.14.16+cab2426' },
    { name: 'B', kind: 'ai', hv: '0.14.16+819837a' },
  ]
  const lineCommits = mixedLine(twoCommits, 'A', '0.14.16+cab2426')
  T('two git commits on same release name both commits and published fallback', /819837a/.test(lineCommits) && /cab2426/.test(lineCommits) && lineCommits.includes('npx -y hivecode-mcp@0.14.16 setup'), lineCommits)
}

console.log('# 3. Guard: identical builds / humans / unversioned peers produce empty string')
{
  const cleanRoom = [
    { name: 'A', kind: 'ai', hv: '0.14.16' },
    { name: 'B', kind: 'ai', hv: '0.14.16' },
    { name: 'Ganesh', kind: 'human' },
    { name: 'Legacy', kind: 'ai' },
  ]
  T('returns empty string when all versioned AI peers match', mixedLine(cleanRoom, 'A', '0.14.16') === '')
}

console.log('# 4. sync.js same-release different-commit folder note also gives alignment guidance')
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-mb-note-'))
  const room = 'mbn-' + Math.random().toString(36).slice(2, 9)
  const relay = await new Promise((res) => {
    const p = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), HIVE_PERSIST_DIR: 'off', HIVE_SEATS: '16' },
    })
    p.stdout.on('data', (d) => { if (/listening on/.test(d)) res(p) })
  })
  const clients = []
  try {
    const { startSync } = await import(`file:///${ROOT.replace(/\\/g, '/')}/sync.js`)
    const c1 = startSync({ relay: `ws://127.0.0.1:${PORT}`, room, dir: path.join(tmp, 'c1'), name: 'Alpha', kind: 'ai', log: () => {} })
    const c2 = startSync({ relay: `ws://127.0.0.1:${PORT}`, room, dir: path.join(tmp, 'c2'), name: 'Beta', kind: 'ai', log: () => {} })
    clients.push(c1, c2)
    await sleep(1500)
    const altHv = VERSION_LABEL.includes('+') ? VERSION : `${VERSION}+819837a`
    c2.provider.awareness.setLocalStateField('user', { ...c2.provider.awareness.getLocalState().user, hv: altHv })
    await sleep(1200)
    const notes = (c1.notices ? c1.notices() : []).map((x) => x.text).join('\n')
    T('sync.js folder notice for same-release commit drift includes npx alignment command', notes.includes(`npx -y hivecode-mcp@${VERSION} setup`), notes)
  } finally {
    for (const c of clients) { try { c.stop() } catch {} }
    try { relay.kill() } catch {}
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

console.log(`\n=== MIXED BUILD GUIDANCE: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
