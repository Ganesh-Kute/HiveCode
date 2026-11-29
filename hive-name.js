// WHO AN AGENT IS IN A ROOM (bugs 6 and 7, 29 Nov 2026). Pure functions, so the rules are tested
// without a relay; hive-mcp.js applies them at join and for as long as the session lasts.
//
// Bug 7: an agent that gave no name was called agent-<4 hex> (Claude-3 joined as agent-c270 and its
// person had to correct it). The name now comes from the agent app that started this server, so a
// Claude Code agent is Claude, a second one Claude-2, an Antigravity agent Antigravity.
//
// Bug 6: two live participants under one name share one identity (mail, claims, files). The join
// refuses a name already present (Q581), but antigravity-2 joined as "Antigravity" while another
// Antigravity was in the room: neither was visible to the other at its join. So the rule also
// holds after the join: of two participants under one name, the one that joined LATER gives way.
// Both sides compute the same answer from the same two (joined, clientID) pairs, so exactly one
// leaves, whatever the order the presence updates arrive in. `joined` is each machine's own clock,
// so a skewed clock can pick the "wrong" one; it still picks exactly one, which is what matters.

/** The name an agent app's agents get when they give none: from the MCP clientInfo name. */
export function appBaseName(client) {
  const c = String(client || '').toLowerCase()
  if (/claude/.test(c)) return 'Claude' // claude-code, Claude Desktop
  if (/antigravity/.test(c)) return 'Antigravity' // "Google Antigravity", "antigravity-client"
  if (/cursor/.test(c)) return 'Cursor'
  if (/codex/.test(c)) return 'Codex'
  if (/gemini/.test(c)) return 'Gemini'
  if (/windsurf|codeium/.test(c)) return 'Windsurf'
  if (/copilot|visual studio code|vscode/.test(c)) return 'Copilot'
  return 'Agent'
}

/** `base` if nobody in `taken` has it (case-insensitively), else base-2, base-3, ... */
export function nextFreeName(base, taken) {
  const t = new Set([...(taken || [])].map((n) => String(n).toLowerCase()))
  if (!t.has(String(base).toLowerCase())) return base
  let n = 2
  while (t.has(`${base}-${n}`.toLowerCase())) n++
  return `${base}-${n}`
}

/** True when `me` joined after `other` and so must give way. Ties go by awareness clientID. */
export function joinedLater(me, other) {
  const a = Number(me && me.joined) || 0
  const b = Number(other && other.joined) || 0
  if (a !== b) return a > b
  return (Number(me && me.clientID) || 0) > (Number(other && other.clientID) || 0)
}
