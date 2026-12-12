<p align="center">
  <img src="docs/logo.png" alt="SessionMem" width="128" height="128">
</p>

<h1 align="center">Your past AI coding sessions, searchable from every agent.</h1>

<p align="center">
  SessionMem reads the transcripts that your local AI coding agents already write, then lets you search, resume and transfer them, from a localhost web UI or from the agents themselves over MCP.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@katzfiell/session-mem"><img alt="npm" src="https://img.shields.io/npm/v/@katzfiell/session-mem.svg"></a>
  <a href="https://github.com/xKatzfiell/session-mem/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/xKatzfiell/session-mem/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node 22.13 or newer" src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg">
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-blue.svg">
  <img alt="Platforms: macOS, Linux, Windows" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg">
</p>

<p align="center">
  <a href="#install">Install</a> •
  <a href="#usage">Usage</a> •
  <a href="#how-it-works">How it works</a> •
  <a href="#features">Features</a> •
  <a href="#mcp-tools">MCP tools</a> •
  <a href="#web-ui-tour">Web UI</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#privacy-and-security">Privacy</a> •
  <a href="#token-cost">Token cost</a> •
  <a href="#development">Development</a> •
  <a href="docs/comparison.md">Comparison</a>
</p>

<p align="center">
  <img src="docs/demo.gif" alt="SessionMem web UI demo: filter by agent, full-text search, open a chat, swipe a row for Pin, Hide and Trash, the Threads graph, and Usage" width="49%">
  <a href="https://www.star-history.com/?repos=xkatzfiell%2Fsession-mem&type=date&legend=top-left">
   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xkatzfiell/session-mem&type=date&theme=dark&legend=top-left" />
     <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xkatzfiell/session-mem&type=date&legend=top-left" />
     <img alt="Star History Chart" width="49%" src="https://api.star-history.com/chart?repos=xkatzfiell/session-mem&type=date&legend=top-left" />
   </picture>
  </a>
</p>

---

## Install

Requires **Node.js 22.13 or newer**. One command on macOS, Linux and Windows registers SessionMem with every supported agent it finds on this machine:

```sh
npx @katzfiell/session-mem install
```

Want the `sessionmem` command in your terminal too? Install it globally instead:

```sh
npm i -g @katzfiell/session-mem
sessionmem install
```

Undo with `npx @katzfiell/session-mem uninstall` (and `npm rm -g @katzfiell/session-mem` if you installed globally). Release tarballs with `SHA256SUMS.txt` are on the GitHub Releases page.

Open the web UI:

```sh
sessionmem serve            # or npx @katzfiell/session-mem serve; prints http://127.0.0.1:<port>/?token=...
```

The first visit needs the `?token=` link. The token is saved, so the bare URL works afterwards.

## Usage

### From your agent

After `install`, every agent has the `sessionmem` MCP tools. Just ask in plain words; the agent picks the tool:

- "What did we do in Codex yesterday?"
- "Find the chat where we decided how to store the token."
- "Read the last Claude session in this folder and continue where it stopped."

The agent lists or searches first and reads a whole session only when the previews are not enough, so a lookup usually costs one tool call.

### In the browser

Run `sessionmem serve` (or `npx @katzfiell/session-mem serve`) and open the printed link.

1. **Find a chat.** Pick an agent chip to filter, or type in the search box (Cmd/Ctrl+K). Search covers titles, folders and full transcripts. Chats updated since you last opened them have a blue dot.
2. **Read it.** Click a chat to open it. Cmd/Ctrl+F searches inside it; *Show N system* reveals the injected and system messages.
3. **Continue it.**
   - **Resume** reopens the chat in its own agent, in a terminal (the button names it, for example *Resume in Ghostty*).
   - **Transfer** hands it to another agent: SessionMem writes a handoff summary of the chat and either copies it to the clipboard or saves it as a handoff file, depending on the target. Paste it, or open the file, in the other agent.
   - **Copy MD** copies the whole chat as Markdown.
4. **Tidy up.** Swipe a row left (trackpad or touch), right-click it, or press Shift+F10 for Pin, Hide and Delete. Delete moves the files to the Trash after a confirmation; Hidden lists everything you hid and brings it back.
5. **Explore.**
   - **Threads** (rail icon) draws how chats connect: which ones were transferred to another agent and which ones read another chat over MCP. Click a node, then *Open chat*.
   - **Usage** (the quota rings at the bottom of the rail) shows tokens and cost per day and per agent.
   - **Settings** (gear icon) has sections for agents, privacy, MCP and hooks.

## Why SessionMem?

- **It reads what is already on disk.** Sessions are read from each agent's own transcripts and databases. Nothing has to be recorded or compressed in advance, so history from before the install is available.
- **No model calls.** SessionMem never sends transcripts to an LLM and has no observer agent running in the background.
- **Read-only.** External agent databases are opened read-only. Deleting a session moves that session's own files to the Trash after confirmation.
- **One index, many agents.** The same search covers all 12 supported agents, and sessions can be transferred to another agent.
- **Small and local.** Zero runtime npm dependencies, loopback-only web UI, and a small fixed token footprint in each agent.

Detailed, sourced comparison with claude-mem, including when claude-mem is the better choice: [docs/comparison.md](docs/comparison.md).

## How it works

```
 Claude Code  Codex  Copilot  Cursor  ...      (agents write their own transcripts)
      |        |       |        |
      v        v       v        v
 +--------------------------------------------------+
 | Readers: one per agent (src/readers/*.ts)        |
 | external stores opened read-only                 |
 +--------------------------------------------------+
      |                              |
      v                              v
 MCP stdio server                 Local web worker
 `sessionmem mcp`                 `sessionmem serve`
 sessions_list / search / read    127.0.0.1 only, Bearer token,
 read-only, redacted output       Host/Origin checks, CSP
      |                              |
      v                              v
 Your agent asks for context      You browse, search, resume,
 when it needs it                 transfer, link and hide sessions
```

1. **Agents keep writing their transcripts**, as they do today.
2. **SessionMem indexes them** in its own SQLite FTS5 index, with a separate cache of token and cost numbers. It never writes to the agents' data.
3. **Two front ends read the same index**: the MCP server, which agents call on demand, and the web UI, which you use directly. `sessionmem mcp` also starts the local worker in the background if none is running, unless `SESSIONMEM_NO_AUTO_SERVE=1` is set.

## Features

- **12 agents**: Claude Code, Codex, Antigravity/Gemini, OpenBot, OpenCode, Qwen, Cursor, Copilot, Ollama, Pi, Hermes and Goose.
- **Search** over titles, paths and transcripts, with an FTS5 index. Turkish and English text are both handled: queries fold case and dotted or dotless `i`, and common Turkish and English suffixes are matched by stem. Three or more terms rank by BM25.
- **Resume** a session in its own agent, using the command that agent supports (for example `claude --resume`).
- **Transfer** a session to another agent. SessionMem builds a handoff Markdown from the source transcript and either copies it to the clipboard or writes it to a handoff file, depending on the target.
- **Threads**: a graph of transfers and of MCP reads (Claude Code and Codex), so you can see how chats connect across agents. Drag nodes, zoom, and open any chat from its details panel.
- **Usage and quota**: per-session token, cost and duration figures, and quota rings for Claude Code's 5-hour and 7-day windows. Quota data comes from Claude Code's status line JSON, cached locally.
- **Pin, hide and delete** sessions: swipe a row left (touch or trackpad), right-click it, or press Shift+F10. Delete moves files to the Trash after a confirmation; sessions that share a database can only be hidden.
- **Updated chats** get a blue dot until you open them again.
- **Notes**: save decisions agents should remember ("use pnpm in this repo") from the Notes view or through the `notes` MCP tool. Notes for the current folder lead the opt-in SessionStart context. Secrets are redacted before a note is stored; notes can expire.
- **MCP token savings** in Usage: what agents received from SessionMem compared with the full transcripts those answers covered (estimated as characters ÷ 4).
- **One-click updates**: when a newer version is on npm, a notice and an Update button (also in Settings → About) install it after checking the registry's SHA-512 checksum, then the UI reloads on the new version.
- **Secret redaction** on every output boundary (MCP results, worker JSON and handoff files). `<private>...</private>` blocks, PEM private keys, common token shapes and `key=value` pairs with secret-like names are masked.
- **Opt-in SessionStart hook** for Claude Code (`sessionmem install --context-hook`) that adds recent sessions from the current folder, capped at 8 sessions and 1,500 characters.

## MCP tools

`sessionmem mcp` runs an MCP stdio server with four tools. The three `sessions_*` tools are read-only; `notes` writes only SessionMem's own `notes.json`. The server sends short usage instructions (about 550 characters) to the agent on connect.

| Tool | What it does | Main parameters |
|------|--------------|-----------------|
| `sessions_list` | Recent sessions, newest first | `tool`, `project`, `since`, `until`, `pinned_only`, `limit` (max 50), `preview_messages` (max 6), `preview_max_chars` |
| `sessions_search` | Full-text search over titles, paths and transcripts | `query` (required), `tool`, `project`, `since`, `until`, `limit` (max 25), `context_messages` (max 2), `context_max_chars` |
| `sessions_read` | Reads one session when previews are not enough | `session_id` (required; composite id, raw id or 6+ character prefix), `mode` (`outline`), `around_message`, `offset`, `limit`, `max_chars` (max 48,000), `per_message_max_chars`, `include_injected`, `include_tools` (`errors` or `summary`) |
| `notes` | Saved notes and decisions: list (default), add, edit, delete | `action`, `text`, `id`, `project` (folder path or name), `query`, `expires_days` |

`since` and `until` take ISO dates in local time and filter on the session's modified time. The intended flow is: list or search, then read only what is needed.

## Web UI tour

The worker serves the web UI at `/` (React, Tailwind v4, Vite). It has a left rail with the quota rings (in each agent's colour, neon red when under 15% is left) and view switches, a sidebar with agent chips, search and the session list, and a main area for the session detail, the Threads graph, Usage and Settings. `/app` redirects to `/`.

- Cmd/Ctrl+B toggles the sidebar; drag its right edge to resize it (double-click resets).
- Cmd/Ctrl+F inside an open chat searches only that chat.
- Usage shows daily cost per agent; hover a day for its breakdown.
- Settings has sections (General, Agents, Privacy, MCP & hooks, About) and its own search.

Both are bound to `127.0.0.1` and need the per-install token.

## Configuration

SessionMem keeps its own state in a support folder. On macOS that is `~/Library/Application Support/SessionMem/`; on Linux it is under `$XDG_CONFIG_HOME/sessionmem` (or `~/.config/sessionmem`); on Windows it is under `%APPDATA%`.

`settings.json` in that folder holds three keys. Unknown keys are rejected by the settings API, and invalid values fall back to the defaults.

| Key | Default | Meaning |
|-----|---------|---------|
| `disabledTools` | `[]` | Agent ids to hide everywhere (list of agent ids) |
| `hideOpenBotDuplicates` | `true` | Hide OpenBot sessions that OpenBot manages itself, so they are not listed twice |
| `theme` | `"system"` | `"system"`, `"light"` or `"dark"` |

Commands:

| Command | Effect |
|---------|--------|
| `sessionmem install` | Adds the `sessionmem` MCP entry to each agent found on this machine. Only that entry is written; other keys and servers are kept |
| `sessionmem install --context-hook` | Opt-in: adds the Claude Code SessionStart hook that runs `sessionmem context` |
| `sessionmem install-quota-hook` | Wires Claude Code's status line to feed the quota rings |
| `sessionmem uninstall` | Removes the MCP entries, any old agent rule blocks and the context hook |
| `sessionmem uninstall --context-hook` | Removes only the context hook |
| `sessionmem serve --port <N> --no-open` | Pins the port (default is a per-user port in 38700-38799; 38701 for uid 501 on macOS and Linux) and skips opening the browser |
| `sessionmem mcp` | Runs the MCP stdio server; agents launch this |

`install` writes the absolute `node` executable and CLI script paths into agent configs, so GUI-launched agents without `node` on PATH can still start the server. After a Node upgrade that moves the executable (for example with nvm), run `sessionmem install` again.

## Privacy and security

- **Local only.** The only outbound request is the update check: at most once a day, while the web UI is open, the worker asks `registry.npmjs.org` for the latest SessionMem version (turn it off in Settings → About). Nothing about your sessions is sent. The worker binds to `127.0.0.1`, its own health check talks to that loopback address only, and the quota and usage readers work from local files.
- **Token and host checks.** Every `/api/*` route needs a per-install Bearer token (stored with mode `0600`). The worker checks `Host` and `Origin`, and API calls take a session id, never a path or command from the client.
- **Strict CSP.** Scripts and styles are same-origin only, with no inline code anywhere.
- **Read-only sources.** External databases (OpenBot, Antigravity, OpenCode, Ollama) are opened read-only. When no `-wal`, `-shm` or `-journal` sidecar exists they are opened immutable, so SessionMem does not create sidecar files next to them.
- **Own data only.** SessionMem's own files (`search-v3.sqlite`, the telemetry index, `titles.json`, `settings.json`, `worker.json`, handoffs) live in its support folder.
- **Output redaction.** Secrets are masked before they reach an agent or the browser. This applies to output, not to the agents' own transcripts, which SessionMem does not rewrite.

## Token cost

Numbers below are measured from this build with `sessionmem mcp` (`tools/list` and `initialize` responses):

| Item | Size |
|------|------|
| Server instructions sent on connect | 545 characters |
| Tool schemas (4 tools, JSON) | 2,485 characters |
| `sessions_list` / `sessions_search` / `sessions_read` / `notes` schema | 608 / 586 / 922 / 364 characters |
| Opt-in SessionStart context block | capped at 1,500 characters |
| Largest single read | 48,000 characters (hard cap, `sessions_read max_chars`) |

SessionMem does not add a rule block to any agent instruction file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `QWEN.md`). It only strips a rule block that an older version left behind. Tool results are budgeted per call, so the cost of a search is set by the `limit` and budget parameters the agent chooses.

## Development

```sh
npm ci                 # install dev dependencies
npm run typecheck      # tsc for src/ and tsc for ui/
npm test               # node:test over test/**/*.test.ts
npm run build          # tsc -> dist/, then the Vite build of the UI into web/app/
npm run ui:dev         # Vite dev server for the UI (npm run ui:build builds it alone)
node dist/cli.js version
```

- Runtime code is erasable TypeScript only (no `enum`, `namespace` or parameter properties). Tests run `.ts` files directly, and imports use `.ts` extensions.
- Tests use temporary fixtures through injectable paths. They never read the live `~/.claude` or similar folders.
- CI (`.github/workflows/ci.yml`) runs typecheck, tests, build and a CLI smoke test on macOS 15, Ubuntu 24.04 and Windows, with Node 22 and 24.
- Releases: pushing a `v*` tag runs `.github/workflows/release.yml`, which attaches the `npm pack` tarball to a GitHub Release.

## License

MIT, see [LICENSE](LICENSE).
