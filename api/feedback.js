// POST /api/feedback
//
// The feedback form on the home page (#feedback) posts here. This forwards it to a private
// Discord channel through a webhook, so the founder sees each message the moment it lands.
//
//   POST { "message": "...", "contact": "optional", "hc_trap": "", "page": "/" }
//   200      { ok: true }                 only after Discord confirmed it stored the message
//   4xx/5xx  { ok: false, error: "..." }  anything else; the page keeps the visitor's text
//
// "Sent" must mean sent. A missing webhook, a Discord outage, a timeout, a rate limit and a
// deleted webhook all come back ok:false, so a visitor never reads "thanks" for feedback that
// went nowhere. tests/feedback-test.mjs holds each of those cases.
//
// Env (Vercel -> Project -> Settings -> Environment Variables):
//   FEEDBACK_WEBHOOK_URL   https://discord.com/api/webhooks/<id>/<token>
//                          A secret: anyone who has it can post into the channel, so it is
//                          never committed. Anything that is not a Discord webhook URL is
//                          refused, so a typo cannot send feedback somewhere else.

export const MAX_MESSAGE = 1500
export const MAX_CONTACT = 200
const MAX_PAGE = 200
const WINDOW_MS = 10 * 60 * 1000
const PER_WINDOW = 5
const TIMEOUT_MS = 8000

const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/

// Per warm instance only: a speed bump for one visitor flooding the channel, not a wall.
// The address lives in this Map for the window and is never stored or sent anywhere.
const recent = new Map()

function webhookUrl() {
  const url = String(process.env.FEEDBACK_WEBHOOK_URL || '').trim()
  return DISCORD_WEBHOOK.test(url) ? url.replace(/\/$/, '') : null
}

function visitorOf(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '')
  return forwarded.split(',')[0].trim() || 'unknown'
}

function overLimit(visitor, now = Date.now()) {
  for (const [key, times] of recent) {
    if (now - times[times.length - 1] >= WINDOW_MS) recent.delete(key)
  }
  const times = (recent.get(visitor) || []).filter((t) => now - t < WINDOW_MS)
  if (times.length >= PER_WINDOW) return true
  times.push(now)
  recent.set(visitor, times)
  return false
}

function readBody(req) {
  let body
  try {
    body = req.body // Vercel parses JSON here, and throws on malformed JSON
  } catch {
    return null
  }
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null
}

const refuse = (res, status, error) => res.status(status).json({ ok: false, error })

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') return refuse(res, 405, 'Use POST.')

  const body = readBody(req)
  if (!body) return refuse(res, 400, 'The form could not be read. Please try again.')

  // A field people never see. Browsers do not autofill an unknown name; form bots fill all.
  if (body.hc_trap !== undefined && body.hc_trap !== '') return refuse(res, 400, 'Not sent.')

  if (typeof body.message !== 'string' || !body.message.trim()) {
    return refuse(res, 400, 'Write something first.')
  }
  const message = body.message.trim()
  const contact = typeof body.contact === 'string' ? body.contact.trim() : ''
  if (message.length > MAX_MESSAGE) return refuse(res, 413, `Please keep it under ${MAX_MESSAGE} characters.`)
  if (contact.length > MAX_CONTACT) return refuse(res, 413, `The contact field takes up to ${MAX_CONTACT} characters.`)
  const page = typeof body.page === 'string' ? body.page.slice(0, MAX_PAGE) : ''

  const url = webhookUrl()
  if (!url) {
    console.error('feedback refused: FEEDBACK_WEBHOOK_URL is not set to a Discord webhook URL')
    return refuse(res, 503, 'Feedback is not switched on yet.')
  }
  if (overLimit(visitorOf(req))) {
    return refuse(res, 429, 'Too many messages from here. Please try again in a few minutes.')
  }

  const content = [
    '**New feedback**',
    message,
    '',
    `contact: ${contact || '(none given)'}`,
    page ? `page: ${page}` : '',
  ].join('\n').trim()

  let answer
  try {
    answer = await fetch(`${url}?wait=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // parse: [] -- "@everyone" typed into the form arrives as text and pings nobody.
      body: JSON.stringify({ content, username: 'Hivecode feedback', allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    console.error('feedback: Discord unreachable:', (err && err.name) || err)
    return refuse(res, 502, 'Could not reach the inbox. Please try again.')
  }
  if (answer.status === 429) return refuse(res, 429, 'The inbox is busy. Please try again in a minute.')
  if (!answer.ok) {
    console.error('feedback: Discord answered', answer.status)
    return refuse(res, 502, 'The inbox did not accept it. Please try again.')
  }
  return res.status(200).json({ ok: true })
}
