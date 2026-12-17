# ⚒ Anvil v0.5.0 — Hybrid TypeScript + Rust Local Agentic Harness (+ Native macOS App)

Anvil is a local-first, extensible agentic coding harness **inspired by OpenCode and Pi** and **generated using Antigravity**. It combines a structured Plan-Then-Execute ReAct loop, Pi's zero-build TypeScript extensibility, a thin Rust native core (`native/anvil-core`) modeled after `omp` and `pi-prime`, and a native **macOS 14+ SwiftUI** desktop app (`Anvil.app`) with zero Electron.

## What's Inside (`v0.5.0`)

- **Core Plan-Then-Execute ReAct Harness**:
  - Simple questions and 1–2 step lookups are answered directly without ceremony.
  - Multi-step tasks (3+ steps) automatically plan first into an ordered 3–8 step checklist (`todo_write`), work through steps sequentially while updating progress live, and verify builds/tests before completing — rendered in a live **Task Plan** widget in both `Anvil.app` and the Ink TUI.
- **Rust Native Core (`native/anvil-core`)** — Optional, zero-ABI standalone binary compiled via Cargo (with 100% transparent Node.js fallbacks if Rust isn't installed):
  - **Native PTY & Process-Group Supervision (`portable-pty`)**: Real pseudo-terminal execution, clean ANSI/VT stripping, and strict process-group tree reaping on timeout or `Esc` abort.
  - **In-Process Parallel Search (`ignore` + `regex`)**: `.gitignore`-respecting `grep` and `glob` with zero subprocess overhead.
  - **Strict UTF-8 FNV-1a Hashline Reader & BM25 Recall Engine**: Fast file hashing and sub-millisecond BM25 full-text ranking over compacted JSONL session trees.
- **Universal Live Model Router & Latency Telemetry (`src/providers/`, `src/core/latency.ts`)**:
  - Native streaming for **Anthropic** (extended thinking + prompt caching), **Google Gemini** (Gemini 3/3.5/3.8/4 `thinkingLevel` & `thoughtSignature` round-tripping), and **OpenAI-compatible** providers (OpenAI, OpenRouter, xAI/Grok, GitHub Models, DeepSeek, Groq, Together, Ollama/MLX, LM Studio, vLLM, `mlx_lm.server`, custom endpoints).
  - **Live-Only Model Catalog & Zero-Token Health Checks**: Polls connected cloud providers and reachable local servers on demand (no stale static models), with zero-token readiness checks and Ollama weight warm-up.
  - **Per-Role Routing & Effort Levels**: Route `default` / `plan` / `smol` / `slow`, fallback chains, sticky per-session models (with optional cross-model resume), and `off` / `low` / `medium` / `high` reasoning effort.
  - **End-to-End API Latency Evaluation (`/latency`)**: Tracks Preflight, HTTP/TLS Headers, TTFT, First Visible Text (thinking wait), Stream Duration, Tool Time, Total Wall-Clock, and rolling `p50`/`p95` metrics with automatic bottleneck diagnostics, IPv4-first DNS, and mtime-cached auth & session indexes.
- **Tools, Web Search, Embedded Browser & Portable Skills (`src/tools/`, `src/skills/`)**:
  - Hash-anchored `hash_edit` (`line:hash | code`), `read`, `edit`, `write`, `bash`, `glob`, `grep`, `ls`, `subagent`, `todo_read`/`todo_write`, post-compaction BM25 `session_recall`, and deferred MCP `tool_search`.
  - **Built-in `web_search` & HTML→Markdown `webfetch`**: Zero-key DuckDuckGo default (plus optional Brave, Tavily, Exa, or SearXNG) and SSRF-hardened readable Markdown extraction.
  - **Live Embedded Browser (`browser` tool)**: Controls the native `WKWebView` drawer inside `Anvil.app` (open URLs including `localhost`, interactive DOM snapshots with element refs `e1..eN`, click, type, scroll, screenshot, and live manual login takeover).
  - **Portable Cross-Model Skills (`SKILL.md`)**: Author, import/export, and toggle reusable Markdown skills in `~/.config/anvil/skills/` or `.anvil/skills/` — invoke across any model via `@skill:<slug>` or `load_skill`.
- **Full MCP Client & Shared Settings (`src/mcp/`, `src/config/settings-store.ts`)**:
  - `stdio`, **Streamable HTTP**, and **SSE** (with automatic HTTP → SSE fallback), pasted Claude/Cursor JSON import, dry-run connection & tool testing, per-tool `disabledTools`, `@mcp:<server>:<uri>` resources, `/mcp:<server>:<prompt>` prompts, and live `/mcp reload`.
  - Shared `~/.config/anvil/settings.json` (global) and `.anvil/settings.json` (project, Workspace-Trust gated) sync MCP toggles, agent toggles, skills, plugins, and permanent permissions across CLI and `Anvil.app`.
- **Pi-Style Hot-Reloadable Plugins/Extensions (`src/extensions/`)**: Drop `.ts`/`.js` plugins in `~/.config/anvil/extensions/` or `.anvil/extensions/` (`jiti`, zero build step, `/reload`).

---

## Installation

### Prerequisites
- **Required**: [Node.js](https://nodejs.org/) `>= 20` and `npm`
- **Optional (Recommended)**: [Rust & Cargo](https://rustup.rs/) for the native PTY/search/BM25 core (without Rust, Anvil automatically runs with pure-TS fallbacks)
- **Optional (macOS GUI)**: macOS 14+ with Xcode Command Line Tools (`xcode-select --install`)

### 1. Install from Git (Recommended)

```bash
git clone https://github.com/muralidhar-ramarao/anvil.git
cd anvil

# Inspect prerequisites first (optional dry-run)
./setup.sh --check

# Build & install self-contained runtime (~/.local/share/anvil/runtime + ~/.local/bin/anvil)
# On macOS 14+, also prompts [Y/n] to install /Applications/Anvil.app (with Quit & Relaunch if running)
./setup.sh

# Non-interactive install (auto-accepts defaults, including Anvil.app on macOS 14+):
./setup.sh --yes
```

Because `./setup.sh` installs a self-contained runtime into `~/.local/share/anvil/runtime` (including the compiled `bin/anvil-core` binary) and creates `~/.local/bin/anvil`, **you can safely delete the cloned or unzipped source folder afterwards** — `anvil`, `anvil-core`, and `/Applications/Anvil.app` will continue working independently.

Then initialize a starter config in any project and launch Anvil:

```bash
anvil init
anvil
```

### 2. Updating In Place & Uninstalling

Pull the latest changes and re-run `./setup.sh` — the runtime and `/Applications/Anvil.app` update atomically (prompting to quit & relaunch if `Anvil.app` is open, plus showing an in-app relaunch banner) while preserving `~/.config/anvil/` and `~/.local/share/anvil/sessions/`:

```bash
cd anvil
git pull
./setup.sh
```

To uninstall Anvil cleanly (while keeping your configs, encrypted credentials, and session history):

```bash
./setup.sh --uninstall
```

### Useful `./setup.sh` Flags

| Flag | Effect |
|---|---|
| `./setup.sh --check` | Check prerequisites only (no install or build) and print OS-specific install commands for anything missing |
| `./setup.sh -y` / `--yes` | Non-interactive mode — accept defaults without prompting (installs `Anvil.app` on macOS 14+ if Swift is available) |
| `./setup.sh --mac-app` | Always build and install/update `/Applications/Anvil.app` on macOS without prompting |
| `./setup.sh --no-mac-app` | Skip building/updating `/Applications/Anvil.app` |
| `./setup.sh --skip-native` | Skip compiling the Rust native core (use pure-TS fallbacks) |
| `./setup.sh --no-link` | Skip installing `~/.local/bin/anvil` shim |
| `./setup.sh --dev` | Developer mode: `npm link` directly to this working checkout instead of copying to `~/.local/share/anvil/runtime` |
| `./setup.sh --uninstall` | Remove installed runtime, CLI shim, and `/Applications/Anvil.app` (preserves configs & sessions) |

> **Note:** If Rust/Cargo isn't installed, Anvil runs out of the box using automatic pure-TS fallbacks (`js` indicator in the statusline), and switches automatically to `rust` as soon as you install Rust and re-run `./setup.sh`.

---

## Provider Authentication & Encrypted Keychain Vault

All built-in providers appear out of the box (logged out by default):

- **Recommended (macOS App)**: Open **Settings (`⌘,`) → Providers**, select a provider (Google Gemini, OpenRouter, GitHub Models, Anthropic, OpenAI, xAI/Grok, DeepSeek, Groq, Together, Ollama/LM Studio/vLLM), and sign in via Safari OAuth or paste an API key.
  - Credentials are encrypted with **AES-256-GCM** in `~/.config/anvil/auth.enc.json`, unlocked by a single 256-bit master key stored in **macOS Keychain** (`dev.anvil.auth.master-key`).
- **Environment Variables (CLI / CI / Headless)**:

```bash
# Cloud providers (set whichever you use)
export ANTHROPIC_API_KEY="your-anthropic-key"
export OPENAI_API_KEY="your-openai-key"
export GEMINI_API_KEY="your-gemini-key"
export OPENROUTER_API_KEY="your-openrouter-key"
export XAI_API_KEY="your-xai-key"
export DEEPSEEK_API_KEY="your-deepseek-key"
export GROQ_API_KEY="your-groq-key"

# Local models (Ollama — including Apple Silicon MLX models, LM Studio, vLLM)
anvil -m ollama/qwen3-coder:latest
anvil -m lmstudio/local-model
```

> **Apple Silicon / MLX:** Any MLX-quantized model running in Ollama works directly via `ollama/<model>`. You can also point a custom OpenAI-compatible provider in Settings or `~/.config/anvil/anvil.jsonc` at `mlx_lm.server` (`http://127.0.0.1:8080/v1`) or LM Studio's MLX backend.

---

## Security & Workspace Trust

Anvil enforces defense-in-depth protections by default:

- **Encrypted Credential Vault**: Provider OAuth tokens and API keys are encrypted at rest with AES-256-GCM + macOS Keychain master key (`0600` perms, automatic migration from legacy plaintext files).
- **Workspace Trust**: Repo-local `.anvil/extensions/`, project `.mcp.json` / MCP `stdio` commands, `.anvil/settings.json` overrides, `yolo`, and custom provider `baseUrl` overrides from untrusted repos are **blocked** until you explicitly trust the directory via `/trust`, `anvil trust`, or `--trust`.
- **Granular Approval Scopes**: Interactive prompts offer **Allow Once**, **Allow for Session**, **Allow Always** (persisted to `~/.config/anvil/settings.json`), and **Deny / Deny with Note** — while hard security denies and `PLAN`/`EXPLORE` read-only guards always take precedence.
- **Shell Metacharacter Guard**: Allowlisted `bash` prefix rules (e.g. `git status*`) automatically fall back to interactive approval if a command contains shell chaining or redirection operators (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, `>`, `<`, newlines).
- **Workspace Path Confinement & Sensitive Path Protection**: File operations outside the workspace require approval; sensitive host paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/anvil/extensions`, `/etc/shadow`, etc.) are denied even under `--yolo`.
- **SSRF-Hardened `webfetch` & Secret Scrubbing**: `webfetch` blocks private/loopback/link-local/metadata IP ranges (including DNS rebinding and redirects) with a 2 MB response cap; child shells and `stdio` MCP servers automatically strip provider API keys from their environment.

---

## Configuration (`anvil.json` / `anvil.jsonc`)

Layered merge order (lowest → highest):
1. Built-in defaults
2. `~/.config/anvil/anvil.json` (or `.jsonc`)
3. `./.anvil/config.json` & `./anvil.json` (or `.jsonc`)
4. `./.mcp.json` & `~/.config/anvil/mcp.json` (Claude/OpenCode compatible)
5. `~/.config/anvil/settings.json` & `./.anvil/settings.json` (shared CLI + macOS GUI settings)
6. Environment variables (`ANVIL_MODEL`, `ANVIL_AGENT`, `ANVIL_YOLO`, `OLLAMA_HOST`, etc.)
7. CLI flags (`-m`, `-a`, `--yolo`, `--trust`, `--config`, `--mcp-config`)

Project instructions from `ANVIL.md`, `AGENTS.md`, `CLAUDE.md`, and `.anvil/rules/*.md` are loaded automatically. See [`examples/anvil.jsonc`](examples/anvil.jsonc).

---

## Interactive Keybindings & Slash Commands

| Keybinding (CLI TUI) | Action |
|---|---|
| `Tab` | Toggle execution mode (`BUILD` ↔ `PLAN`) |
| `Ctrl+M` | Open searchable Model Picker (live cloud + local discovery) |
| `Ctrl+T` | Toggle Thinking / Reasoning block visibility |
| `Ctrl+O` | Toggle compact vs. expanded Tool outputs & diffs |
| `Ctrl+L` | Clear screen display |
| `Esc` | Abort active model stream or terminate running PTY process group |
| `Up` / `Down` | Navigate prompt history |
| `Ctrl+C` | Abort running turn, or double-press to exit |

### Key Slash Commands
- `/latency` — Evaluate API latency breakdown (Preflight, HTTP/TLS, TTFT, Thinking wait, Stream, Tool time, Total + `p50`/`p95` + automatic bottleneck diagnosis)
- `/context` — Visual context-window breakdown (system prompt, tool schemas, messages, headroom)
- `/statusline [full|compact|minimal|off]` — Customize bottom statusline
- `/status` — Full session, model, effort, latency, native core, MCP, extension, and token summary
- `/trust` / `/untrust` — Manage Workspace Trust for project extensions, MCP servers, and config overrides
- `/compact [focus]` — Compact conversation context (auto-activates `session_recall` BM25 search)
- `/clear [screen]` — Clear current session messages & context in place (`/clear screen` clears display only)
- `/model [spec|alias|role]` / `/models` / `/role [default|plan|smol|slow] [model]`
- `/mode [build|plan|explore]` / `/agent [default|<custom>]` / `/skills` / `/tools` / `/native`
- `/mcp [status|reload|resources|prompts|connect <name>|disconnect <name>]` & `/mcp:<server>:<prompt> [k=v]`
- `/ext` / `/reload` — List or hot-reload config, extensions, hooks, skills, and agents
- `/diff` / `/copy` / `/export [file.md]` — Inspect git diff, copy last reply, or export Markdown transcript
- `/fork [label]` / `/tree` / `/checkout <nodeId>` / `/undo` / `/redo` — Branch tree & file checkpoints
- `/sessions` / `/resume [id]` / `/new` / `/yolo [on|off]` / `/permissions` / `/todos` / `/cost` / `/help`

### Headless / Scriptable CLI & RPC Daemon

```bash
anvil -p "Explain the architecture of this repo"
anvil --json --yolo "Run the test suite and fix any failures"
anvil rpc --cwd .          # Headless NDJSON RPC Protocol v1 daemon (Zod-validated, powers Anvil.app)
anvil trust                # Trust current workspace (or `anvil untrust`)
anvil models
anvil mcp
anvil native
```

---

## Native macOS GUI App (`apps/AnvilMac/`)

Anvil includes a native **macOS 14+ SwiftUI** desktop app (zero Electron, custom app icon) backed by `anvil rpc`:

```bash
# Recommended from repo root (builds CLI + Rust core + installs /Applications/Anvil.app):
./setup.sh --mac-app
open /Applications/Anvil.app

# Or test directly in Xcode without installing:
open apps/AnvilMac/Package.swift
```

See [`apps/AnvilMac/README.md`](apps/AnvilMac/README.md) for full macOS app features, shortcuts, and testing instructions.

---

## Development & Testing

```bash
npm run build                          # Strict TypeScript build (noUnusedLocals + noUnusedParameters)
npm test                               # Vitest test suite (security, RPC v1, latency, task plan, skills, MCP, browser)
swift test --package-path apps/AnvilMac  # Swift XCTest suite (WireDTOs, SlashCommandMatcher, transcript folding)
```

---

## Acknowledgements

- **Inspired by** [OpenCode](https://github.com/anomalyco/opencode) and [Pi](https://github.com/badlogic/pi-mono) (along with hybrid native-core ideas from `omp` and `pi-prime`).
- **Generated using** [Antigravity](https://antigravity.google).
