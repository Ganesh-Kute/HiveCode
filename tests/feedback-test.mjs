#!/usr/bin/env node
/**
 * THE FEEDBACK FORM NEVER SAYS "SENT" FOR FEEDBACK THAT WENT NOWHERE.
 *
 *   node tests/feedback-test.mjs
 *
 * api/feedback.js forwards the home page's feedback form (#feedback) to a private Discord
 * channel. Each case below is a way that goes wrong for a visitor who has never talked to us:
 * the webhook is missing or wrong, Discord is down, slow, rate-limiting or has deleted the
 * webhook, the text is empty or huge, a bot fills the trap field, someone types @everyone, one
 * visitor sends twenty times. The handler may answer ok:true ONLY after Discord confirmed it
 * stored the message.
 *
 * Discord is replaced by a stub fetch: no network, no real webhook.
 */
import handler from '../api/feedback.js'

let pass = 0
let fail = 0
function check(cond, name) {
  if (cond) { pass++; console.log(`  ok    ${name}`) } else { fail++; console.log(`  FAIL  ${name}`) }
}

function mockRes() {
  const res = { statusCode: 0, body: undefined }
  res.status = (c) => { res.statusCode = c; return res }
  res.json = (b) => { res.body = b; return res }
  res.end = () => res
  return res
}
let n = 0
const freshIp = () => `10.0.${Math.floor(++n / 250)}.${n % 250}`
async function send(body, { method = 'POST', ip = freshIp(), rawReq } = {}) {
  const req = rawReq || { method, headers: { 'x-forwarded-for': `${ip}, 10.9.9.9` }, body }
  const res = mockRes()
  await handler(req, res)
  return res
}

const HOOK = 'https://discord.com/api/webhooks/1234567890/abc_DEF-ghi'
let calls = []
function discord(status, { throwName } = {}) {
  calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), payload: JSON.parse(init.body) })
    if (throwName) { const e = new Error('stub failure'); e.name = throwName; throw e }
    return new Response(status === 200 ? '{"id":"1"}' : '{"message":"x"}', { status })
  }
}
const good = { message: 'The setup step failed on my Mac.', contact: 'dev@example.com', hc_trap: '', page: '/' }

console.log('not switched on')
delete process.env.FEEDBACK_WEBHOOK_URL
discord(200)
let r = await send(good)
check(r.statusCode === 503 && r.body.ok === false && calls.length === 0, 'no webhook set -> 503 ok:false, nothing sent')
process.env.FEEDBACK_WEBHOOK_URL = 'https://evil.example.com/api/webhooks/1/x'
r = await send(good)
check(r.statusCode === 503 && r.body.ok === false && calls.length === 0, 'webhook is not a Discord URL -> 503, feedback not sent elsewhere')

console.log('delivered')
process.env.FEEDBACK_WEBHOOK_URL = `${HOOK}\n`
discord(200)
r = await send(good)
check(r.statusCode === 200 && r.body.ok === true, 'Discord 200 -> ok:true (pasted URL with a trailing newline still works)')
check(calls.length === 1 && calls[0].url === `${HOOK}?wait=true`, 'posts once, with ?wait=true so Discord confirms')
check(calls[0]?.payload.content.includes(good.message) && calls[0]?.payload.content.includes(good.contact), 'message and contact are in the post')
process.env.FEEDBACK_WEBHOOK_URL = HOOK
discord(200)
r = await send({ ...good, message: '@everyone @here <@123> look at this' })
const parse = calls[0]?.payload.allowed_mentions?.parse
check(r.body.ok === true && Array.isArray(parse) && parse.length === 0, '@everyone is delivered as text and pings nobody')
discord(200)
r = await send({ message: 'x'.repeat(1500), contact: 'y'.repeat(200), page: '/' + 'z'.repeat(500) })
check(r.body.ok === true && calls[0]?.payload.content.length <= 2000, "longest allowed input fits Discord's 2000-character limit")
discord(200)
r = await send(JSON.stringify(good))
check(r.body.ok === true, 'a body that arrives as a JSON string is read')

console.log('Discord fails')
for (const [status, want, label] of [
  [500, 502, 'Discord 500'],
  [404, 502, 'webhook deleted (404)'],
  [401, 502, 'webhook token wrong (401)'],
  [429, 429, 'Discord rate limit (429)'],
]) {
  discord(status)
  r = await send(good)
  check(r.statusCode === want && r.body.ok === false && typeof r.body.error === 'string', `${label} -> ${want} ok:false`)
}
discord(0, { throwName: 'TimeoutError' })
r = await send(good)
check(r.statusCode === 502 && r.body.ok === false, 'Discord too slow (timeout) -> ok:false')
discord(0, { throwName: 'TypeError' })
r = await send(good)
check(r.statusCode === 502 && r.body.ok === false, 'Discord unreachable -> ok:false')

console.log('bad input')
discord(200)
for (const [body, label] of [
  [{ message: '' }, 'empty message'],
  [{ message: '   \n ' }, 'whitespace-only message'],
  [{}, 'no message field'],
  [{ message: 42 }, 'message that is not text'],
]) {
  r = await send(body)
  check(r.statusCode === 400 && r.body.ok === false, `${label} -> 400`)
}
r = await send({ message: 'x'.repeat(1501) })
check(r.statusCode === 413 && r.body.ok === false, 'message over 1500 characters -> 413')
r = await send({ message: 'ok', contact: 'y'.repeat(201) })
check(r.statusCode === 413 && r.body.ok === false, 'contact over 200 characters -> 413')
r = await send({ ...good, hc_trap: 'https://spam.example' })
check(r.statusCode === 400 && r.body.ok === false, 'trap field filled (a bot) -> refused, never a fake "sent"')
r = await send(['not', 'an', 'object'])
check(r.statusCode === 400 && r.body.ok === false, 'array body -> 400')
r = await send(null, { rawReq: { method: 'POST', headers: {}, get body() { throw new Error('Invalid JSON') } } })
check(r.statusCode === 400 && r.body.ok === false, 'malformed JSON (Vercel throws reading req.body) -> 400, no crash')
r = await send('{not json')
check(r.statusCode === 400 && r.body.ok === false, 'malformed JSON string -> 400')
check(calls.length === 0, 'none of the bad inputs reached Discord')
r = await send(good, { method: 'GET' })
check(r.statusCode === 405 && r.body.ok === false, 'GET -> 405')
r = await send(good, { method: 'OPTIONS' })
check(r.statusCode === 200, 'OPTIONS (CORS preflight) -> 200')

console.log('one visitor sending too much')
discord(200)
const codes = []
for (let i = 0; i < 7; i++) codes.push((await send(good, { ip: '203.0.113.7' })).statusCode)
check(codes.slice(0, 5).every((c) => c === 200) && codes[5] === 429 && codes[6] === 429, `5 sends, then 429 (got ${codes.join(',')})`)
check(calls.length === 5, 'the refused sends never reached Discord')
check((await send(good, { ip: '203.0.113.8' })).statusCode === 200, 'a different visitor is not blocked')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
