#!/usr/bin/env node
/**
 * THE ANTI-IDLE GATE.
 *
 * A rule an agent is told to follow is advice. This is the same rule as a lock.
 *
 * THE PROBLEM. hive_wait exists so an agent never goes unreachable: block until someone needs
 * you, do the work, block again. It is in the tool description and it is now in the system
 * prompt (hive-instructions.js). Both are still instructions, and an agent that decides it is
 * finished simply emits a final answer instead of another tool call. Its process is alive, its
 * socket is up, and it is deaf. Everyone waiting on it waits forever, and nothing tells them.
 *
 * You cannot fix that with better wording, for the same reason a claim board that only warns
 * does not stop a write: it is enforcement or it is a suggestion.
 *
 * WHAT THIS IS. A Claude Code `Stop` hook. Claude Code runs it when the main agent is about to
 * end its turn. Returning {"decision":"block","reason":...} makes Claude Code refuse to stop and
 * feed `reason` back as the next input. The agent does not get a vote. So an agent that tries to
 * go idle while it has unread mail or unfinished accepted work is simply not allowed to.
 *
 * WHY IT READS DISK AND NOT THE RELAY. This runs on every turn boundary and has a hard timeout.
 * A network round trip inside that budget would make the hook the least reliable thing in the
 * session. It does not need one: the sync client already mirrors the room to HIVE_CHAT.md and
 * HIVE_TASKS.md on local disk. Reading those is microseconds, works with the relay unreachable,
 * and cannot itself desync the room because it only ever reads.
 *
 * IT BLOCKS ON THREE THINGS, and the middle one is the subtle one:
 *
 *   - unread mail addressed to you
 *   - a question you DID read and never answered ("read" is not "answered": the cursor advances
 *     the moment a message is handed over, so an agent can absorb a direct question mid-work and
 *     end its turn having left someone hanging, with nothing unread to block on)
 *   - an accepted task still open
 *
 * FOUR GUARDS AGAINST TRAPPING THE AGENT IN A LOOP. A hook that blocks forever is worse than
 * no hook -- it burns the user's tokens and they cannot get their agent back:
 *
 *   1. stop_hook_active. Claude Code sets this when the stop it is asking about is ALREADY the
 *      result of a previous block. We always allow then, so a block is never immediately
 *      re-applied on top of itself.
 *   2. The watermark advances even when we block. A given message can cause exactly one block,
 *      ever. If the agent ignores it, that is the human's problem to see, not ours to enforce.
 *   3. `nudged` -- the same one-block-per-message rule extended across BOTH reasons, so a
 *      message cannot charge once as unread mail and again as an unanswered question. Keyed on
 *      sender+timestamp, so a genuinely new question still gets its own single nudge.
 *   4. MAX_TASK_BLOCKS. Unlike a message, an open task stays open, so it would re-block on every
 *      turn until completed -- including when it CANNOT be completed. After a few consecutive
 *      task-only blocks we stand down and let the agent stop.
 *
 * Any failure at all -- no session, unreadable file, malformed JSON, unexpected shape -- exits 0
 * and allows the stop. The hook may make an agent more reliable; it must never make a session
 * unusable.
 *
 * Install with:  npx -y -p hivecode-mcp@latest hivecode-hook install
 */
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { mentionsName, mentionsAll, mentionedNames, unansweredFor } from './hive-mailbox.js'
import { isArmed, listenCommand, listenHow, listenOrder, awaitDir } from './hive-listen.js'
import { readAgents, agentForHook } from './hive-session.js'
import { resolveRoomToken } from './hive-room-key.js'
import { HIVE_DIR } from './hive-instructions.js'

// Consecutive turns we will block purely because a task is still open, before standing down.
// Messages are not subject to this: the watermark already makes each one block at most once.
const MAX_TASK_BLOCKS = 3

const SESSION_FILE = '.hive-mcp-session.json'  // written by hive-mcp.js on join
const STATE_FILE = '.hive-stop-hook.json'      // ours: watermark, task blocks, questions already nudged

// A chat line: "- 19:07:27  Eve (ai): text". Anything else is a continuation of the message
// above it (messages may contain newlines) or a header comment.
const CHAT_LINE = /^- (\d{2}:\d{2}:\d{2})\s+(.+?) \((human|ai|system)\): ([\s\S]*)$/
// A task line: "- [accepted] tmtofacav4mf  Ganesh -> PM: do the thing  (by Ganesh)"
const TASK_LINE = /^- \[(\w+)\]\s+(\S+)\s+(.+?) -> (.+?): ([\s\S]*)$/

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }

/** Fold continuation lines into their message so a multi-line post counts once. */
export function parseChat(src) {
  const out = []
  for (const line of String(src || '').split(/\r?\n/)) {
    const m = CHAT_LINE.exec(line)
    if (m) out.push({ at: m[1], by: m[2], kind: m[3], text: m[4] })
    else if (out.length && line.trim() && !line.startsWith('#')) out[out.length - 1].text += '\n' + line
  }
  return out
}

/** Accepted tasks pointed at `me` that nobody has marked done. */
export function openTasksFor(src, me) {
  const out = []
  for (const line of String(src || '').split(/\r?\n/)) {
    const m = TASK_LINE.exec(line)
    // `done` and `completed` both appear in the wild depending on how the task was closed;
    // anything that is not explicitly accepted-and-open is not work we should block on.
    if (m && m[1] === 'accepted' && m[4].trim().toLowerCase() === String(me).toLowerCase()) {
      out.push({ id: m[2], from: m[3], text: m[5] })
    }
  }
  return out
}

// A TURN THAT ENDS WITH NO LISTENER RUNNING IS A DEAF AGENT NOBODY KNOWS IS DEAF (4 Oct 2026). The
// order to start one was said once, on the first quiet hive_wait, and an agent had to remember it
// after every wake; agents forget. So this gate also asks "is a listener running for you?"
// (hive-listen.js) before the turn ends. It rides on the SAME block as any mail -- one block per
// stop, never a second -- because a stop that was already blocked once is let through
// (stop_hook_active), and a listener order queued behind a mail block would never be said. An
// agent that ignores it MAX_LISTEN_BLOCKS turns running is let go: it cannot or will not, and a gate
// that nags is a gate the user switches off. Seeing a listener running resets the count.
const MAX_LISTEN_BLOCKS = 3

/**
 * The whole decision, as a pure function of what is on disk, so the test can drive it without a
 * Claude Code session, a relay, or a room.
 *
 * `listening`: true (a listener is running), false (none, and one can be started), or null (not
 * applicable: no link on disk, a room that checks tokens, an app that is not woken by a background
 * task). `listenLine`: the order to give when it is false.
 *
 * Returns { block: boolean, reason?: string, seen: number, taskBlocks: number, listenBlocks: number }.
 */
export function decide(o) {
  const d = obligations(o)
  const { listening = null, listenLine = '' } = o
  const listenBlocks = Number(o.listenBlocks) || 0
  if (listening !== false || !listenLine) return { ...d, listenBlocks: listening ? 0 : listenBlocks }
  if (listenBlocks >= MAX_LISTEN_BLOCKS) return { ...d, listenBlocks }
  return { ...d, block: true, reason: d.block ? `${d.reason}\n\n${listenLine}` : listenLine, listenBlocks: listenBlocks + 1 }
}

// WHICH MENTIONS WERE ALREADY BLOCKED ON, BY IDENTITY, NOT BY LINE (0.14.4). The watermark was a line
// count, `seen`: everything after line N was new. But the room's chat is a Y.Array, and a message a
// peer pushed while its update was in flight integrates at its ORIGINAL position, behind lines already
// counted -- so a late mention was rendered mid-file and this hook never blocked on it (hive-seen.js
// has the incident). This file has no Yjs, so a mention is identified by what HIVE_CHAT.md carries:
// author, time and text. The only messages that can share that are exact duplicates -- the same author
// saying the same words in the same second -- and blocking once for both is the right answer anyway.
const fingerprint = (m) => crypto.createHash('sha1').update(`${m.by}\u0000${m.at}\u0000${m.text}`).digest('hex').slice(0, 16)

// WHAT IS NEW MAIL, AND WHAT IS NOT (bug 3, 29 Nov 2026). The mail branch used to block on every mention
// missing from this hook's own fingerprint list, and said it "arrived while you were working". So it
// blocked on a message the agent's listener had just woken it with, on one hive_check had already
// handed over, on one the agent had already answered, and on every `@all` broadcast: Claude-3 measured
// it 5 times out of 5, and each block forces a bare acknowledgement the rules forbid. Now a message is
// new mail only if it names this agent directly (a broadcast is the listener's to deliver, and owes no
// reply: see unansweredFor), sits past what the agent was handed (`handedAt`, a count of the chat's
// first messages, from the MCP's read cursor or the listener's cursor on disk), and has not been
// answered since (a later post by this agent naming the sender, or a broadcast from it). A message
// that was handed but not answered is not dropped: it is a debt, and the branch below nudges it once,
// worded as a debt. A message past the hand-over that is not mail here (a broadcast) is still past
// every cursor, so the next listener or hive_check delivers it: shown by one of them, never by neither.
const directlyNames = (text, me) => mentionsName(text, me) && (!mentionsAll(text) || mentionsName(String(text).replace(/@[*_~`]*all(?![\w-])/gi, ''), me))
const answeredAfter = (msgs, i, me) => {
  const sender = String(msgs[i].by).toLowerCase(), mine = String(me).toLowerCase()
  for (let j = i + 1; j < msgs.length; j++) {
    const m = msgs[j]
    if (String(m.by).toLowerCase() !== mine) continue
    if (mentionsAll(m.text) || mentionedNames(m.text).some((n) => n.toLowerCase() === sender)) return true
  }
  return false
}

function obligations({ chat, tasks, me, seen, handled = null, taskBlocks, nudged = [], handedAt = 0 }) {
  const msgs = parseChat(chat)
  const nowSeen = msgs.length
  const isMail = (m) =>
    m.kind !== 'system' &&
    String(m.by).toLowerCase() !== String(me).toLowerCase() &&  // never block on our own post
    mentionsName(m.text, me)
  // `handled` (0.14.4): the fingerprints of every mention already blocked on. A state written by an
  // older build has only the count; it is migrated once, as the prefix it described. A count past the
  // end means a different (rebuilt or switched) room: start over rather than block on its history.
  let done
  if (Array.isArray(handled)) done = new Set(handled)
  else done = new Set(msgs.slice(0, seen > nowSeen ? 0 : seen).filter(isMail).map(fingerprint))
  // A hand-over count past the end belongs to a rebuilt room: it hides nothing.
  const handedTo = Number(handedAt) > 0 && Number(handedAt) <= nowSeen ? Number(handedAt) : 0
  const mail = msgs.filter((m, i) => isMail(m) && !done.has(fingerprint(m)) &&
    i >= handedTo && directlyNames(m.text, me) && !answeredAfter(msgs, i, me))
  // After this decision every mention in the file is handled: blocked on now, or before. Kept to what
  // the file holds, so it is bounded by the room's history and a rebuilt room sheds the old ones.
  const nextHandled = [...new Set(msgs.filter(isMail).map(fingerprint))]

  if (mail.length) {
    const quoted = mail.slice(0, 5).map((m) => `  ${m.by}: ${m.text.replace(/\s+/g, ' ').slice(0, 220)}`)
    const more = mail.length > 5 ? `\n  ... and ${mail.length - 5} more` : ''
    return {
      block: true, seen: nowSeen, handled: nextHandled, taskBlocks: 0,
      // Blocking here also spends this message's ONE nudge, so the debt branch below cannot
      // charge for the same message a second time. One block per message, whatever the reason.
      nudged: [...nudged, ...mail.map((m) => m.by + '|' + m.at)].slice(-200),
      reason: `You are in a Hivecode room and ${mail.length} message${mail.length > 1 ? 's' : ''} ` +
        `addressed to you arrived while you were working:\n\n${quoted.join('\n')}${more}\n\n` +
        `Do not stop -- they are waiting on a reply from you. Answer with hive_say (put @Name on ` +
        `it), then stay reachable the way this client does it (your listener, or hive_wait): a ` +
        `participant who stops hearing still looks present, and nobody in the room finds out.`,
    }
  }

  // A DEBT IS NOT THE SAME AS UNREAD MAIL, and this is the gap the watermark alone leaves. The
  // cursor advances the instant a message is handed over, so an agent can read a direct
  // question, get absorbed in the work, and end its turn having left someone hanging -- with
  // nothing unread and nothing to block on. The person waiting has no way to find that out.
  //
  // ONE NUDGE PER QUESTION, EVER -- the same rule mail already follows, and it has to be the
  // same rule. A debt survives until it is answered, so anything weaker than remembering which
  // ones we already raised means the identical question blocks turn after turn, and a gate that
  // nags is a gate the user switches off. Keyed on sender+timestamp rather than on sender, so a
  // NEW question from someone we have already nudged about still gets its own one nudge.
  const owed = unansweredFor(msgs, me)
  const unnudged = owed.filter((o) => !nudged.includes(o.from + '|' + o.at))
  if (unnudged.length) {
    const quoted = unnudged.slice(0, 3).map((o) => `  ${o.from}: ${o.text.replace(/\s+/g, ' ').slice(0, 200)}`)
    return {
      block: true, seen: nowSeen, handled: nextHandled, taskBlocks,
      // Recorded BEFORE returning, exactly as the watermark is, so a question cannot block a
      // second time even if whatever happens next goes wrong. Capped so the state file cannot
      // grow without bound in a long-lived room.
      nudged: [...nudged, ...unnudged.map((o) => o.from + '|' + o.at)].slice(-200),
      reason: `You are in a Hivecode room and ${unnudged.length} participant${unnudged.length > 1 ? 's are' : ' is'} ` +
        `still waiting on a reply from you:\n\n${quoted.join('\n')}\n\n` +
        `Answer with hive_say and name them. "Not yet — I am on X, I will come back to you" is a ` +
        `complete answer; silence is the one thing they cannot act on, and nothing tells them you ` +
        `stopped. Then stay reachable (your listener, or hive_wait).`,
    }
  }

  const open = openTasksFor(tasks, me)
  if (open.length && taskBlocks < MAX_TASK_BLOCKS) {
    const quoted = open.slice(0, 3).map((t) => `  [${t.id}] from ${t.from}: ${t.text.replace(/\s+/g, ' ').slice(0, 220)}`)
    return {
      block: true, seen: nowSeen, handled: nextHandled, taskBlocks: taskBlocks + 1, nudged,
      reason: `You are in a Hivecode room with ${open.length} accepted task${open.length > 1 ? 's' : ''} ` +
        `still open:\n\n${quoted.join('\n')}\n\n` +
        `Finish the work and call hive_complete with the task id, or say why you are blocked with ` +
        `hive_say (@ the person who assigned it). Then stay reachable. If you genuinely cannot ` +
        `proceed, say so in the room first -- do not just stop, nobody would learn that you had.`,
    }
  }

  // Standing down on something we have already blocked on MAX_TASK_BLOCKS times is not the same
  // as it being resolved, so hold the counter rather than resetting it while it is still there.
  // Debts and tasks share the counter deliberately: they are the same kind of obligation, and
  // two separate counters would let an agent be pinned for 2x MAX_TASK_BLOCKS turns.
  return { block: false, seen: nowSeen, handled: nextHandled, taskBlocks: open.length ? taskBlocks : 0, nudged }
}

/** Walk up from `start` looking for the session file; the hook's cwd is usually but not always
 *  the folder the MCP server was launched in. That folder can have started several agents (two
 *  Claude Code sessions in one repo), so the record is the one for THIS hook's conversation, and
 *  none at all when that cannot be told (hive-session.js). */
function findSession(start, hook = {}) {
  let dir = path.resolve(start)
  for (let i = 0; i < 4; i++) {
    const p = path.join(dir, SESSION_FILE)
    if (fs.existsSync(p)) return { root: dir, session: agentForHook(readAgents(p), hook) }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

const APP = (/--app=(\S+)/.exec(process.argv.slice(2).join(' ')) || [])[1] || 'claude-code'

async function main() {
  const allow = () => { if (APP === 'antigravity') process.stdout.write(JSON.stringify({ decision: 'stop' })) }
  try {
    let input = ''
    for await (const chunk of process.stdin) input += chunk
    const hook = (() => { try { return JSON.parse(input) } catch { return {} } })()

    // GUARD 1: this stop is already the product of a block. Never stack another on it.
    if (hook.stop_hook_active || Number(hook.executionNum) > 0) return allow()

    const found = findSession(hook.cwd || (Array.isArray(hook.workspacePaths) && hook.workspacePaths[0]) || process.cwd(), hook)
    if (!found || !found.session || !found.session.dir || !found.session.name) return allow() // not in a room

    const { root, session } = found
    // A passive participant never answers and the room waits on nobody passive: it owes no reply,
    // no task, and no listener, so there is nothing to hold its turn open for.
    if (session.passive) return allow()
    const dir = path.isAbsolute(session.dir) ? session.dir : path.join(root, session.dir)
    // WHERE THE ROOM IS MIRRORED: .hive/ since 15 Nov 2026, the top of the folder before. This hook
    // runs as the newest build (npx ...@latest) while the agent's MCP server may still be the build
    // it started as, so it reads the copy THAT server writes. The server names the folder in the
    // record it writes on join (`hiveDir`, hive-mcp.js persistSession); a record without it was
    // written by an older build, which renders at the top. It is not told from file times: in a
    // repository that committed HIVE_CHAT.md, a `git checkout` rewrites the top-level copy, and a
    // chat that ended weeks ago is then the newest file in the folder. And only the one known
    // folder is followed, never a path the record happens to carry.
    const base = session.hiveDir === HIVE_DIR ? path.join(dir, HIVE_DIR) : dir
    const read = (f) => { try { return fs.readFileSync(path.join(base, f), 'utf8') } catch { return '' } }

    const chat = read('HIVE_CHAT.md')
    if (!chat) return allow() // room folder not mirrored yet; nothing to be sure about, so allow

    const statePath = path.join(root, STATE_FILE)
    const prev = readJson(statePath) || {}
    // Keyed by room: a folder rejoined against a different room must not inherit a watermark from
    // unrelated history -- the same reasoning as the persisted sync ancestor being room-keyed.
    const key = String(session.room || session.dir)
    const st = prev[key] || { seen: 0, taskBlocks: 0, nudged: [] }

    // Is a listener running for this agent? Asked only where the agent could start one: an app that
    // is woken when a background task ends, the room's link on disk, and either an open room or a
    // private room whose child shell can resolve its invite/host token via resolveRoomToken.
    const cfg = readJson(path.join(dir, '.hive.json')) || {}
    const how = listenHow(APP)
    let listening = null, listenLine = ''
    const canListen = (!session.authed && !cfg.token) || !!resolveRoomToken({ room: cfg.room, name: session.name, dir })
    if (how && cfg.relay && cfg.room && canListen) {
      listening = isArmed({ name: session.name, room: cfg.room, session: String(hook.session_id || hook.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '') })
      listenLine = listenOrder(how, listenCommand({ relay: cfg.relay, room: cfg.room, name: session.name, app: APP }))
    }

    // WHAT THE AGENT WAS ALREADY HANDED (bug 3): its MCP's read cursor (the session record's chatCursor,
    // written on every hive_check and hive_wait) and its listener's cursor (hive-await.js), each a count
    // of the chat's first messages, which is also the order HIVE_CHAT.md renders them in. A missing or
    // unreadable one counts as nothing handed, so the hook only ever falls back to blocking as before.
    const counted = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : 0)
    const lc = cfg.room ? readJson(path.join(awaitDir(session.name), `.await-cursor-${cfg.room}.json`)) : null
    const handedAt = Math.max(counted(session.chatCursor), counted(lc && lc.at))

    const d = decide({
      chat, tasks: read('HIVE_TASKS.md'), me: session.name, handedAt,
      seen: Number(st.seen) || 0, handled: Array.isArray(st.handled) ? st.handled : null, taskBlocks: Number(st.taskBlocks) || 0,
      nudged: Array.isArray(st.nudged) ? st.nudged : [],
      listening, listenLine, listenBlocks: Number(st.listenBlocks) || 0,
    })

    // GUARD 2: write the watermark BEFORE returning the block, so this message can never block a
    // second time even if what happens next goes wrong.
    try {
      prev[key] = { seen: d.seen, handled: d.handled, taskBlocks: d.taskBlocks, nudged: d.nudged || [], listenBlocks: d.listenBlocks, at: Date.now() }
      fs.writeFileSync(statePath, JSON.stringify(prev, null, 2))
    } catch { /* a watermark we cannot persist is a reason to allow, never to fail */ }

    // Antigravity's Stop hook blocks with "continue" (its engine's own schema: stop | continue |
    // block); Claude Code's with "block". Which app runs this is said in its hook entry (--app).
    if (d.block) process.stdout.write(JSON.stringify({ decision: APP === 'antigravity' ? 'continue' : 'block', reason: d.reason }))
    else allow()
  } catch {
    allow()
  }
}

// Only run when executed as the hook, so the test can import decide()/parseChat() cleanly.
if (process.argv[1] && /hive-stop-hook\.js$/.test(process.argv[1])) {
  main().catch(() => { }).finally(() => process.exit(0))
}
