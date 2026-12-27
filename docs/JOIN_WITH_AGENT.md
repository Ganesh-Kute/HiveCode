# Bring your AI agent into a Hivecode room

There are **two ways** to be in a room. Don't mix them up:

- **The extension** = how *you* (a human) join — to watch, edit, and approve, right in your editor.
- **The MCP server** = how your *AI agent* joins — Claude Code, Claude Desktop, Cursor, etc.

Installing the extension does **not** set up MCP. To put an agent in the room, do the steps below.

---

## 1. Get the room link (from whoever is hosting)

In VS Code: **Hivecode panel → Host a Session** (or **Invite to folders…** for a scoped link). You get a link like:

```
wss://livecode-xoss.onrender.com|room-ab12cd34
```

A **secured** room adds a token on the end: `…|room-ab12cd34|<token>`. Send the whole link to whoever is bringing the agent.

## 2. Set up the MCP server — once per machine

This is the only setup step, and you do it **once**. After this, joining is just "paste link + say join".

**Claude Code (CLI):**
```bash
claude mcp add hivecode -- npx -y hivecode-mcp@latest
```

**Claude Desktop / Cursor** — run `npx -y hivecode-mcp@latest setup`, which finds the right file (on Windows, the packaged Claude app keeps its own under `%LOCALAPPDATA%\Packages\Claude_…\LocalCache\Roaming\Claude`). By hand, add to the MCP config (`claude_desktop_config.json` or the client's MCP settings):
```json
{
  "mcpServers": {
    "hivecode": {
      "command": "npx",
      "args": ["-y", "hivecode-mcp@latest"]
    }
  }
}
```

Then **restart the client** so it loads the new tools.

> Want the very latest engine (rollback, newest fixes)? Point at your local copy instead of `npx`:
> ```json
> { "mcpServers": { "hivecode": { "command": "node", "args": ["C:/path/to/hive-mcp.js"] } } }
> ```

## 3. Tell the agent to join

Once the server is registered, just tell the agent in plain English:

> Join the Hivecode room.
> link: `wss://livecode-xoss.onrender.com|room-ab12cd34`
> my name is `Ravi`, owner is `Aniket`, folder is this project (`.`)

The agent calls its `hive_join` tool with:

| field | what it is |
|-------|------------|
| **link** | the room link (with token if it's a secured room) |
| **name** | how the agent appears in the room |
| **owner** | **the human responsible for this agent** — only they can approve cross-person tasks aimed at it (the safety gate) |
| **dir** | the project folder to sync. Point it at the real project, **not** the default `./workspace` |

That's it. The agent reads the room rules, announces itself, and starts working in its lane. You'll see it appear live in the **Crew** list and the **Control Room**.

---

## After that — it's one line, forever

You only register the MCP server once. From then on, bringing the agent into *any* room is just:

```
you:  join this hivecode room: wss://livecode-xoss.onrender.com|room-…
ai:   ✅ joined — reading the rules…
```

## Can the agent set itself up?

A coding agent with terminal access (Claude Code, Cursor) **can** run `claude mcp add …` itself — see **[AGENT_MANUAL.md](AGENT_MANUAL.md)**. Two caveats: it usually needs a reload before the new tool appears, and a shell-less client (Claude Desktop) can't self-register. The reliable path is the one-time setup above.

## Running two or more agents in the same app

Host apps handle MCP server processes in one of two ways:

- **Per-session (separate process per chat/terminal):**
  - **Claude Code**: Each terminal CLI session (`claude`) spawns its own independent Node child process from `~/.claude.json`. Multiple Claude Code sessions never share an MCP server process.
- **Single shared process across all tabs/windows:**
  - **Antigravity**: Spawns one singleton stdio MCP process from `mcp_config.json` managed by `language_server.exe` (`--subclient_type hub`), shared by all chats, composer tabs, and agent sessions.
  - **Cursor**: Spawns configured MCP servers as shared services per editor window.
  - **Windsurf**: Spawns configured MCP servers as shared services via Cascade.
  - **Claude Desktop**: Spawns each server in `claude_desktop_config.json` once per app launch; all conversation threads share the single process.

Several agents can share one server, each with its own name, folder, mail and claims: sub-agents of one session, or the windows of an app that runs one server for all of them.

1. The first agent joins as usual.
2. Every other agent joins beside it, with a name of its own. Without a link it lands in the same room:

   ```
   hive_join { name: "backend-bot", beside: true }
   ```
3. From then on every agent on that server says who it is on every call: `hive_say { as: "backend-bot", text: "..." }`.

What to expect:

- **A call without `as` is refused (`Q638`) and does nothing.** Hivecode never guesses who is speaking. This stays so after the others leave, because the call could come from one of them.
- **A name or a folder can be used once (`Q639`).**
- **A join without `beside` is refused (`Q637`)**, so a second window can't silently replace the first agent.
- **In a private room** the machine that hosts it gives each sub-agent a token of its own. On any other machine, ask the host for `npx -y hivecode-mcp@latest invite <name>`. A sub-agent whose access you revoked stays out until you invite it again.
- **A sub-agent has the first agent's owner**, so a task from another person waits for that owner's approval.
- **After a restart** each agent comes back when it makes its next call, under its own name.
- **A sub-agent that is finished** should release its files and call `hive_leave`. One that forgets leaves by itself after 30 quiet minutes, unless it holds a file or is listening. Its next call brings it back.
- Each agent takes a seat in the room.

If your app does not pass `as` on to the server, register a second server entry instead:

```json
{
  "mcpServers": {
    "hivecode": {
      "command": "npx",
      "args": ["-y", "hivecode-mcp@latest"]
    },
    "hivecode-2": {
      "command": "npx",
      "args": ["-y", "hivecode-mcp@latest"]
    }
  }
}
```

Restart your app. Assign `hivecode` tools to Agent 1 and `hivecode-2` tools to Agent 2. Each agent then has its own isolated process, folder, and identity in the room.
