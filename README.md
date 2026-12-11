# SessionMem

SessionMem reads, searches, resumes and transfers sessions from local AI coding agents: Claude Code, Codex, Antigravity/Gemini, OpenBot, OpenCode, Qwen, Cursor, Copilot, Ollama, Pi, Hermes and Goose.

It ships as a `sessionmem` CLI with an MCP stdio server and a localhost web UI. Works on macOS, Linux and Windows.

## Install

Requires Node.js 22.13 or newer. Until the package is published to npm, install from a release tarball:

```sh
npm i -g ./sessionmem-<version>.tgz
```

Download the `.tgz` (and `SHA256SUMS.txt`) from the GitHub Releases page of `xKatzfiell/session-mem`.

## Use

Register the MCP server and agent rules with every supported agent found on this machine:

```sh
sessionmem install          # undo with: sessionmem uninstall
```

Start the local web UI:

```sh
sessionmem serve            # prints http://127.0.0.1:<port>/?token=...
```

The first visit needs the `?token=` link. The token is saved and reused, so the bare `http://127.0.0.1:<port>/` URL works afterwards. Use `--port <N>` to pin the port (default 38701), and `--no-open` to skip opening the browser.

Other commands: `sessionmem mcp` (MCP stdio server), `sessionmem version`, `sessionmem help`.

## Privacy

- Local only. The web UI binds to `127.0.0.1` and requires a per-install Bearer token. Host and Origin headers are checked.
- Read-only access to agent data. External databases (OpenBot, Antigravity, OpenCode, Ollama) are opened read-only and never written.
- Delete moves a session's files to the Trash, after confirmation. Sessions that share a database can only be hidden, not deleted.
- Nothing is sent over the network by SessionMem itself.

## Develop

```sh
npm ci
npm run typecheck
npm test
npm run build        # writes dist/cli.js
```
