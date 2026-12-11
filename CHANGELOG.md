# Changelog

All notable changes to **Anvil** are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and Semantic Versioning.

## [0.3.1] - 2026-12-10

### Security
- **Workspace Trust Gate** (`src/security/trust.ts`, `src/config/loader.ts`, `src/extensions/host.ts`): Untrusted repositories can no longer auto-execute `.anvil/extensions/*.ts`, spawn `.mcp.json`/`anvil.json` MCP commands, enable `yolo`, prepend `allow` permissions, or override provider `baseUrl`/headers on startup. Added `/trust`, `/untrust`, `anvil trust`, `anvil untrust`, and `--trust`.
- **Shell Metacharacter Guard** (`src/security/paths.ts`, `src/permissions/engine.ts`): `bash` command-prefix allow rules (`git status*`, `ls*`, etc.) now reject commands containing shell chaining, subshells, redirections, or newlines (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, `>`, `<`, `\n`) — closing the allowlist bypass in both `BUILD` and `PLAN` read-only modes.
- **Subagent Permission & Hook Enforcement** (`src/core/runtime.ts`, `src/config/defaults.ts`): `runSubagent()` now executes the full `tool:before` / `permission:check` / `PermissionEngine.check()` / `tool:after` pipeline instead of bypassing `ask` prompts and extension hooks, and mutating `subagent(build)` calls require approval by default.
- **Workspace Confinement & Sensitive Path Protection** (`src/security/paths.ts`, `src/permissions/engine.ts`, `src/core/runtime.ts`, `src/core/commands.ts`): Canonicalized symlink-aware path checks now require interactive confirmation for file access outside `cwd`, hard-deny sensitive host paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/anvil/extensions`, `/etc/shadow`, etc.) even under `--yolo`, and confine `@file` prompt attachments and `/export`.
- **Child Environment Secret Scrubbing** (`src/security/env.ts`, `src/tools/builtin.ts`, `src/mcp/manager.ts`, `src/native/bridge.ts`): Scrubbed `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `AWS_*`, and provider credentials from `bash` (both Rust PTY and Node fallback) and `stdio` MCP subprocesses unless explicitly configured.
- **SSRF & OOM Protection in `webfetch`** (`src/security/network.ts`, `src/tools/builtin.ts`): Enforced `http:`/`https:` schemes, DNS IP resolution blocking loopback/RFC1918/cloud-metadata (`169.254.169.254`), manual redirect re-validation (max 5 hops), 20s timeout, and 2 MB streaming byte cap.
- **Gemini Header Auth** (`src/providers/gemini.ts`): Moved Gemini API key from URL query string (`?key=...`) to the `x-goog-api-key` HTTP header.
- **Owner-Only Session Permissions** (`src/session/store.ts`): Enforced `0700` directory and `0600` file permissions on JSONL session files.
- **File Size & Regex Guards** (`src/tools/builtin.ts`, `native/anvil-core/src/main.rs`): Added a 10 MB file size cap in both Rust `hash_read` and JS `read` fallback, plus regex length/error guards in JS `grep` fallback.
- **macOS App Crash, Stderr Pipe & CLI Discovery Fixes** (`apps/AnvilMac/Sources/AnvilMac/`): Ignores `SIGPIPE` on startup, clears pipes on process exit, guards `sendRpc()` on live processes, disables toolbar controls while disconnected (fixing crash when clicking `BUILD`/`PLAN`), continuously drains `errPipe` into a bounded 8 KB buffer, embeds `AnvilNodePath` & `AnvilCliScript` in `Info.plist`, and scans `nvm`/`fnm`/`mise`/`asdf`/`volta`/Homebrew paths.
- **Setup & Prerequisite Checker** (`setup.sh`): Added OS-aware prerequisite checks (`--check`), links `anvil` globally by default (checking `$PATH` against `npm prefix -g`), and advises exact install commands for missing tools.
- **Dependency Updates** (`package.json`): Upgraded `zod`, `minimatch`, `diff`, and `vitest` to patched releases (`npm audit` clean).

## [0.3.0] - 2026-12-10

### Added
- **Native macOS SwiftUI GUI Application (`apps/AnvilMac/`)**:
  - Pure Swift + SwiftUI (`macOS 14+`, Swift Package Manager, zero Electron) with native `NavigationSplitView`, workspace folder picker (`NSOpenPanel`), session sidebar, MCP server dashboard, model switcher, BUILD/PLAN toggle, YOLO switch, collapsible thinking blocks, colored unified diff tool cards, interactive permission approval sheet, live statusline, and macOS menu bar shortcuts (`⌘N`, `⌘K`, `⌘.`, `⇧⌘O`).
  - Added `apps/AnvilMac/build-app.sh` (with `--install` for clean atomic in-place upgrades of `/Applications/Anvil.app` and automatic multi-resolution `AppIcon.icns` generation from `apps/AnvilMac/Resources/AppIcon.png`).
  - Upgraded `setup.sh` for safe in-place updates (auto-refreshes Node deps, TS build, Rust `anvil-core`, global `anvil` link, and `/Applications/Anvil.app` on macOS while preserving `~/.config/anvil` and `~/.local/share/anvil`).
- **Headless JSON-RPC / NDJSON Daemon (`anvil rpc`)** (`src/core/rpc.ts`):
  - Full bidirectional NDJSON protocol over stdio (`init`, `prompt`, `command`, `permission_response`, `set_model`, `set_agent`, `set_yolo`, `abort`, `switch_session`, `reload_mcp`, `list_models`, `get_context`) powering the macOS GUI and any external editor/frontend integration.
- **New & Enhanced Slash Commands** (`src/core/commands.ts`, `src/core/runtime.ts`, `src/tui/App.tsx`):
  - `/context` (`/ctx`) — ASCII context-window progress bar and token breakdown across system prompt, project instructions, active tool schemas, deferred MCP count, user/assistant/tool messages, and compaction recall status.
  - `/statusline [full|compact|minimal|off]` — Live customizable bottom statusline displaying shortened `cwd`, git branch, tokens in/out/cache, mini context bar, cost, `tok/s`, Rust/JS core badge, MCP count, and todos.
  - `/status`, `/tools`, `/diff`, `/copy`, `/export [file.md]`, and `/clear all` (`/reset`).
- **TUI Stability & Performance Upgrades** (`src/tui/ErrorBoundary.tsx`, `src/tui/App.tsx`, `src/tui/Overlays.tsx`, `src/tui/ToolCard.tsx`, `src/tui/markdown.tsx`):
  - Added `TuiErrorBoundary` around root TUI, assistant Markdown blocks, and individual tool cards.
  - Added bounded in-memory TUI feed (`MAX_FEED_ITEMS = 250`) and output/diff preview caps (full data remains persisted in JSONL sessions) plus `React.memo` on `ToolCard`, `MarkdownText`, and `DiffView`.
  - Ref-batched high-frequency SSE streaming deltas (`40ms` / ~25fps) and debounced (`60ms`) slash-command autocomplete.
  - Added explicit loading states (`statusActivity`) for model switching, live model discovery, MCP reload, compaction, and extension reload.
- **Changelog**: Added `CHANGELOG.md`.

### Fixed
- Updated all `z.record(...)` schemas in `src/config/loader.ts` to the 2-argument form `z.record(z.string(), ...)` for full Zod v3 & v4 compatibility.
- Updated `setup.sh` to run `npm install --include=dev` so `tsc` is installed even when `NODE_ENV=production` is set.
- Excluded `native/anvil-core/Cargo.lock` from distribution zips to avoid Cargo lockfile version mismatches across older local Cargo toolchains.

---

## [0.2.0] - 2026-12-10

### Added
- **Hybrid Rust Native Core (`native/anvil-core`) + TS Bridge (`src/native/bridge.ts`)**:
  - Standalone Rust binary (`anvil-core`) with automatic pure-TypeScript fallback when not built.
  - Native PTY shell execution (`portable-pty`) with real TTY allocation, ANSI/VT escape stripping, and process-group reaping on timeout/abort.
  - Multi-threaded `.gitignore`-respecting `grep` and `glob` powered by Rust `ignore` + `regex` (including non-git directories via `require_git(false)`).
  - Strict UTF-8 FNV-1a hashline reader (`hash_read`) and fast Rust BM25 full-text search engine (`bm25_search`).
- **Hash-Anchored Edits (`hash_edit`)** (`src/tools/hashline.ts`):
  - `read` emits `line:hash | content` anchors; `hash_edit` applies atomic multi-hunk replacements/insertions anchored by `line:hash`, preserving CRLF/LF and rejecting stale hashes.
- **Prompt-Cache Stability & Deferred MCP `tool_search`** (`src/tools/registry.ts`, `src/core/runtime.ts`):
  - Byte-stable system prompt prefix and deterministically sorted tool schemas to maximize provider prompt caching.
  - Automatic deferral of large MCP tool catalogs behind `tool_search` (`deferMcpTools`, `deferToolsThreshold`).
- **Post-Compaction `session_recall`** (`src/session/store.ts`, `src/tools/builtin.ts`):
  - Stays hidden until compaction occurs, then auto-activates BM25 search over pre-compaction JSONL branch messages.
- **Per-Role Model Routing**:
  - Added `roles` (`default`, `plan`, `smol`, `slow`) in config and `/role` slash command; routes `PLAN` mode to `roles.plan` and `explore` subagents + `/compact` to `roles.smol`.
- **Telemetry & CLI**:
  - Added `/native`, `anvil native`, Rust/JS footer indicator, live `tok/s` streaming throughput, and `setup.sh`.

---

## [0.1.0] - 2026-12-10

### Added
- Initial release of **Anvil** local-first agentic coding harness in TypeScript / Node.js.
- **Universal Model Router** (`src/providers/`): Native streaming adapters for Anthropic (extended thinking + prompt caching), OpenAI-compatible endpoints (OpenAI, OpenRouter, Ollama, LM Studio, vLLM, DeepSeek, Groq, xAI, Together, custom gateways/headers), and Google Gemini, with retries, fallback chains, aliases, and live local model discovery.
- **Full MCP Client Manager** (`src/mcp/manager.ts`): `stdio`, Streamable HTTP, and SSE (with HTTP → SSE fallback), dynamic tools, `@mcp:<server>:<uri>` resources, `/mcp:<server>:<prompt>` prompts, `.mcp.json` discovery, and `/mcp reload`.
- **Pi-Style Extensions & Lifecycle Hooks** (`src/extensions/host.ts`): Runtime `.ts`/`.js` extension loading via `jiti`, custom tools/commands/providers/agents, 10 lifecycle hooks, hot-reload (`/reload`), and example extensions (`secret-guard.ts`, `git-context.ts`).
- **Permissions & Agents** (`src/permissions/engine.ts`, `src/agents/registry.ts`): Granular `allow`/`ask`/`deny` glob rules, Tab-switchable `BUILD` / `PLAN` modes, `explore` subagents, custom `.anvil/agents/*.md` profiles, and `--yolo` mode.
- **Branching JSONL Session Tree** (`src/session/store.ts`): `/fork`, `/tree`, `/checkout`, `/compact`, `/sessions`, and file-snapshot `/undo` & `/redo`.
- **Interactive React/Ink TUI & Headless CLI** (`src/tui/`, `src/cli.ts`): Streaming Markdown, collapsible thinking blocks, tool execution cards with colored unified diffs, modal pickers (`Ctrl+M`, `/mcp`, `/sessions`), `@file` mentions, `-p`/`--print`, `--json`, `anvil init`, `anvil models`, and `anvil mcp`.
