# SessionMem vs claude-mem

This page compares SessionMem with [claude-mem](https://github.com/thedotmack/claude-mem) (Apache-2.0). Both tools help an AI coding agent use its past sessions, but they work in different ways. Claims about claude-mem come from its public files on the `main` branch, fetched for this comparison. Each one names the file it comes from. Where those files say nothing, the table says so.

Claim sources, using short names:

- **README** = `README.md`
- **overview** = `docs/public/architecture/overview.mdx`
- **config** = `docs/public/configuration.mdx`
- **telemetry** = `docs/public/telemetry.mdx`
- **troubleshooting** = `docs/public/troubleshooting.mdx`
- **harness docs** = `docs/native-harness-integrations.md`
- **package** = `package.json` (version 17.3.5)
- **ci** = `.github/workflows/ci.yml`
- **LICENSE** = `LICENSE`

Claims about SessionMem come from this repository. The code file is named in each row.

## In short

- SessionMem **reads** the transcripts agents already write. claude-mem **records** tool activity through hooks and has a second model compress it into observations.
- SessionMem makes **no model calls** and has no background agent. claude-mem sends tool activity to an observer model (Claude, Gemini, OpenRouter, Codex or an OpenAI-compatible endpoint).
- SessionMem is **read-only** over agent data, has **zero runtime npm dependencies**, and runs its web UI on loopback only. claude-mem installs Bun and uv, runs a worker, and has an optional cloud account.
- claude-mem is the stronger choice when you want **automatic memory that is injected into new sessions**, **semantic search**, or **team and cloud features**. SessionMem is the stronger choice when you want **a read-only, local, dependency-free index over many agents**, plus **resume and transfer** between them.

## At a glance

| Topic | SessionMem | claude-mem | Source |
|-------|-----------|------------|--------|
| Core idea | Reads, searches, resumes and transfers existing sessions | Remembers: captures activity, compresses it into observations, injects an index into new sessions | SessionMem: `README.md`. claude-mem: README "How It Works" |
| Agents | 12 readers: Claude Code, Codex, Antigravity/Gemini, OpenBot, OpenCode, Qwen, Cursor, Copilot, Ollama, Pi, Hermes, Goose (`src/readers/*.ts`) | "Works with Claude Code, Codex, Cursor, OpenCode and 11 more agents"; some agents get search only, with no capture | README, hero paragraph and "Other agents" |
| Data source | Agent transcripts and databases, read from disk | Lifecycle hooks in the agent (`hook claude-code <event>`), stored by a worker | overview, "Plugin Hooks" and "Memory Pipeline" |
| Model calls | None | Observer model compresses each tool event; the default provider is Claude (`haiku`) | config, `CLAUDE_MEM_PROVIDER` and `CLAUDE_MEM_MODEL` rows |
| Background process | Local web worker: started by `serve`, or auto-started by `sessionmem mcp` unless `SESSIONMEM_NO_AUTO_SERVE=1`. It makes no model calls | Bun worker service, started by hooks | SessionMem: `src/cli.ts`, `src/bootstrap.ts`. claude-mem: overview, "Worker Service" |
| Runtime | Node.js 22.13+ | Node 20.19+ or 22.12+, plus Bun (auto-installed) and uv (auto-installed) | package `engines`; README "System Requirements" |
| npm runtime dependencies | 0 (`package.json` has no `dependencies`) | 3 in `package.json` (`@better-auth/api-key`, `better-auth`, `sharp`); README says most others are bundled at build time | package `dependencies` and `//dependencies-note` |
| Storage | SessionMem's own SQLite FTS5 index and small caches in its support folder. Agent data is never written | SQLite at `~/.claude-mem/claude-mem.db`, optional Chroma vector index | README "How it fits together"; overview "Database" |
| Search | FTS5 keyword search, Turkish and English stemming, BM25 ranking for 3+ terms. No vectors | FTS5, plus optional Chroma semantic search, and a three-step search flow | SessionMem: `src/search-index.ts`. claude-mem: overview "Database" and "Search Architecture"; README "MCP Search Tools" |
| MCP tools | `sessions_list`, `sessions_search`, `sessions_read` (read-only) | `search`, `timeline`, `get_observations`, plus `smart_search`, `smart_outline`, `smart_unfold`, `save_memory` and others | SessionMem: `src/mcp.ts`. claude-mem: README "MCP Search Tools" |
| Injects context at session start | Opt-in only, Claude Code only, up to 8 sessions and 1,500 characters | Yes, by default on the second session in a project | SessionMem: `src/context.ts`. claude-mem: README "How It Works" |
| Web UI | React UI at `/app`, legacy page at `/`, loopback only, Bearer token | React viewer and "My Work" page served by the worker, on a per-user port | SessionMem: `src/worker.ts`. claude-mem: README "What You Get"; troubleshooting, port rule |
| Resume and transfer between agents | Yes (`src/actions.ts`, `src/links.ts`) | Not described in the fetched files | SessionMem: code. claude-mem: none found |
| Secret handling | Masks `<private>` blocks and secret-like tokens in every output (MCP, worker JSON, handoffs) | Removes `<private>` blocks before storage, search and Cloud Sync | SessionMem: `src/redact.ts`. claude-mem: README "What You Get" |
| Telemetry | None. No outbound requests in the source (`src/`) | On by default, PostHog, opt-out with `npx claude-mem telemetry disable` or `DO_NOT_TRACK` | claude-mem: telemetry, intro and "What is collected" |
| Cloud | None | Optional Cloud Sync, optional sign-in, optional paid observer | claude-mem: README "Quick Start" and "Cloud Sync" link |
| License | Not yet specified in this repository (no `LICENSE` file) | Apache-2.0 | claude-mem: `LICENSE`, `package` `license` |
| Maturity | `2.0.0-alpha.0`, not on npm, private repository | `17.3.5`, published to npm, documentation site | package and README |

## Scope: which agents

claude-mem's README says it works with Claude Code, Codex, Cursor, OpenCode and 11 more agents. Its "Other agents" section lists installers for OpenCode, T3 Code, Antigravity CLI, OMP, Pi, DeepSeek Harness, Grok Bot and OpenClaw. It also says Copilot CLI, Goose, Roo Code, Warp, Zed and Amp "can search your memory, but their sessions aren't recorded".

SessionMem reads 12 agents from their own files. Where claude-mem records from hooks, SessionMem reads what the agent has already saved. This is the main difference in coverage. SessionMem covers agents whose sessions are already on disk, including ones claude-mem can only search. claude-mem covers agents that offer hooks or a capture path, which SessionMem does not use.

## Data source and how memory is made

**claude-mem** (overview, "Memory Pipeline" and "Session Lifecycle"; README "How It Works"):

1. Hooks run on each agent event (SessionStart, UserPromptSubmit, PostToolUse and others) and send tool activity to a local worker.
2. The worker sends that activity to an observer model, which writes short observations and, at the end of a session, a summary.
3. The next session's context hook injects a compact index of observations for the project.

**SessionMem** (`src/readers/*.ts`, `src/sessions.ts`):

1. Each reader parses one agent's transcript or database into a common session model.
2. Sessions are indexed for search and listed, read, resumed and transferred on request.
3. Nothing is injected into a prompt unless the user adds the opt-in Claude Code SessionStart hook.

Practical consequence: claude-mem learns from what happens after it is installed, through its hooks. SessionMem sees the history the agents already wrote, including sessions from before it was installed. The docs for claude-mem describe capture from install onward; I found no statement that it imports older transcripts.

## LLM usage and cost

**claude-mem.** Each captured event is a request to the observer provider unless it is filtered out. Its configuration reference says that "every tool call they make is one more request to your observer provider" (config, `CLAUDE_MEM_CODEX_SUBAGENT_INGESTION`). It also warns that a single run can produce "hundreds-to-thousands" of low-signal observations that can exhaust a free-tier quota (config, "Subagent & Dynamic Workflow filtering"). Providers are `claude`, `codex`, `gemini`, `openrouter` and `openai-compatible` (config, `CLAUDE_MEM_PROVIDER`). The default model is `haiku` (config, `CLAUDE_MEM_MODEL`). The README's installer also offers a paid observer with a 30-day trial. Cost therefore depends on how many events you generate and which provider you use.

**SessionMem.** The source makes no calls to any model API (no Anthropic, OpenAI or other client code in `src/`). Its cost is the agent's own tokens for the MCP calls it makes, which are bounded by the per-call budgets described below.

## Privacy: what leaves the machine

**claude-mem** (README, telemetry, overview):

- **Telemetry is on by default.** It sends anonymous usage events to PostHog. You can turn it off with `npx claude-mem telemetry disable`, and `DO_NOT_TRACK` is honored (telemetry, intro).
- **Observer provider.** Tool activity is sent to the observer provider you choose: the Claude Agent SDK, Gemini, OpenRouter, Codex or an OpenAI-compatible endpoint (overview, "Worker Service"; config, provider settings).
- **Cloud Sync is opt-in.** Memory lives in `~/.claude-mem` unless you turn on sync (README, Quick Start).
- **Screenshots.** Tool screenshots are kept by default under `~/.claude-mem/media-v1/`. They are uploaded to cmem.ai only when Cloud Sync is on, and sent to the observer only when image inference is enabled (README, "What You Get").
- **`<private>` blocks** are removed before storage, search and Cloud Sync. The README notes that explicit saves on the local worker keep the text as sent.

**SessionMem** (`src/redact.ts`, `README.md`):

- The source makes no outbound network requests. The web UI binds to `127.0.0.1` and needs a per-install Bearer token.
- Output is masked: `<private>` blocks, PEM private keys, common token shapes and secret-like `key=value` pairs are replaced before results reach an agent or the browser. This is applied to output, not to the agents' own transcripts, which SessionMem does not rewrite.

The privacy models differ in where data goes. claude-mem can send tool activity to a model provider, and it has telemetry and an optional cloud. SessionMem keeps everything on the machine and sends nothing.

## Token overhead per call

**claude-mem.** The README gives an estimate: an index row costs about 50 to 100 tokens, and a full observation about 500 to 1,000 tokens. It adds that the saving depends on how many records are fetched, and that the ratio "is not a measured recall or end-to-end saving" (README, "MCP Search Tools", citing issue #4138).

**SessionMem.** Measured from this build with `sessionmem mcp`:

- Server instructions: 423 characters.
- Three tool schemas: 2,120 characters in total (`sessions_list` 608, `sessions_search` 586, `sessions_read` 922).
- Per-call budgets: `sessions_list` previews at most 6 messages, `sessions_search` returns at most 25 hits with a per-hit budget of 10,000 characters, and `sessions_read` is hard-capped at 48,000 characters (`src/mcp.ts`).
- No rule block is written into `CLAUDE.md`, `AGENTS.md` or the other agent instruction files.

These numbers are character counts, not token counts, and they measure different things. The claude-mem figures are its own estimates. I did not run either tool on the same workload, so no like-for-like result is claimed here.

## Search

**claude-mem.** A three-step flow: `search` returns a compact index with IDs, `timeline` gives context around a result, and `get_observations` fetches full records. Keyword search uses FTS5, and Chroma adds semantic search when it is enabled (README, "MCP Search Tools"; overview, "Search Pipeline" and "Database"). Its configuration has settings for a recency window and a maximum vector distance (config, `CLAUDE_MEM_SEARCH_RECENCY_DAYS`, `CLAUDE_MEM_SEARCH_MAX_DISTANCE`).

**SessionMem.** Full-text search over titles, paths and transcripts, using an SQLite FTS5 index (`src/search-index.ts`). Queries are folded for case and for Turkish `i` forms, and common Turkish and English suffixes are matched by stem. Three or more terms are ranked with BM25. There is no vector or semantic search in the source (no embedding or vector code in `src/` or `ui/src`). If you need meaning-based recall across paraphrases, claude-mem has that and SessionMem does not.

## Web UI

**claude-mem.** The worker serves a React viewer and a "My Work" page on `http://localhost:<port>/`. Its default port is `37700 + (uid % 100)` (troubleshooting). Its UI covers requests, focus areas, review cards and rules (README, "What You Get").

**SessionMem.** A React UI at `/app` with session list, search, session detail, Links, Usage (per-session tokens and cost), quota rings and Settings. The legacy page at `/` remains. The default port is 38701 on macOS and Linux for uid 501 (`src/platform.ts`).

The claude-mem UI is organized around memory and rules. The SessionMem UI is organized around sessions.

## Install footprint and steps

**claude-mem.** `npx claude-mem install` finds the agents on the machine, installs hooks and a launcher, prepares Bun and uv, starts a worker and asks for a provider and optional sign-in (README, Quick Start and "System Requirements"). The installer also asks about telemetry. Installing the npm package with `npm install -g` gives only the SDK and does not register the hooks (README note).

**SessionMem.** `npm i -g ./sessionmem-<version>.tgz`, then `sessionmem install`. That adds one MCP entry per agent and, only if you ask, a SessionStart hook (`src/install.ts`, `src/cli.ts`). `sessionmem uninstall` removes those entries.

## Platforms and CI

**claude-mem.** The README has a Windows setup section, and the hooks run a `claude-mem` launcher (README, "Windows Setup Notes"). The fetched `ci.yml` has two jobs, both on `ubuntu-latest`, with Node 20 and Bun 1.4.4. I did not find a macOS or Windows CI job in the fetched files, so I cannot confirm its cross-platform test coverage.

**SessionMem.** CI runs typecheck, tests, build and a CLI smoke test on macOS 15, Ubuntu 24.04 and Windows, with Node 22 and 24 (`.github/workflows/ci.yml`). The package is not on npm, and it is in alpha.

## Maturity and project

- **claude-mem** is at version 17.3.5 (package), is Apache-2.0 (LICENSE), has a documentation site, Discord and a published npm package. The README also shows star-history images, but the fetched files contain no star count, so no number is given here.
- **SessionMem** is `2.0.0-alpha.0`, in a private repository, with no license file yet.

## When claude-mem is the better choice

- You want **automatic memory**: each new session starts with an index of what matters for the project, with no action from you (README, "How It Works").
- You want **semantic search** that finds by meaning, through Chroma (overview, "Search Architecture").
- You want **summaries and learned rules** produced from your work, and a viewer for them (README, "What You Get").
- You want **team sharing or cloud backup** (README, TeamBrain and Cloud Sync).
- You use an agent that claude-mem records through hooks, and you want that capture to happen without you exporting or indexing anything.
- You are willing to run a worker, install Bun and uv, and accept a model provider cost for each captured event.
- You want an Apache-2.0 project with a documentation site and an npm package.

## When SessionMem is the better choice

- You want **no model calls** and no background process that sends your activity to a provider.
- You want **everything local**, with no telemetry and no cloud.
- You want the **history that already exists** on disk, including sessions from before you installed anything.
- You want **read-only access** to agent data, with external databases opened read-only and deletes that only go to the Trash.
- You want **resume and transfer** across agents, and a Links view of how chats connect.
- You want **zero runtime npm dependencies**, and you prefer to install with `npm` and keep the footprint small.
- You want **predictable per-call token costs** for each MCP tool, with the limits documented in the source.
- You need **CI-tested support** on macOS, Linux and Windows with Node 22 and 24.

## Limits of SessionMem to know about

- No semantic search and no summaries. Search is keyword and stem based.
- No automatic injection into new sessions, except the opt-in Claude Code SessionStart hook.
- The MCP server is read-only. Agents cannot save notes through it.
- Alpha release, not on npm, private repository, no license file yet.
- The legacy `/` page allows inline scripts in its CSP; `/app` does not.

## Not verified

- claude-mem's star count, user count and release frequency. The fetched files contain no such numbers.
- claude-mem's behavior on Windows and macOS in CI. Only the `ubuntu-latest` jobs in the fetched `ci.yml` were inspected.
- claude-mem's search quality and token savings in practice. Its own README says the ratio is not measured.
- The docs site (`docs.claude-mem.ai`) was not fetched. Only the raw files on GitHub were used. Where the README points to the docs site, the claim is limited to the README text.
- claude-mem's observer behavior with each provider. Only the configuration and overview pages were checked.
- Whether claude-mem's installer behaves as its README describes on a given machine. This was not run.
