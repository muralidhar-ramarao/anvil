# ⚒ Anvil v0.4.0 — Hybrid TypeScript + Rust Local Agentic Harness (+ Native macOS App)

Anvil is a local-first, extensible agentic coding harness **inspired by OpenCode and Pi** and **generated using Antigravity**. It combines OpenCode's interactive workflow, Pi's zero-build TypeScript extensibility, a thin Rust native core (`native/anvil-core`) modeled after `omp` and `pi-prime`, and a 3-column native macOS SwiftUI desktop app with built-in Agents & MCP managers.

## Hybrid Architecture

- **Rust Native Core (`native/anvil-core`)** — Optional, zero-ABI standalone binary compiled via Cargo (with 100% transparent Node.js fallbacks if Rust isn't installed):
  - **Native PTY & Process-Group Supervision (`portable-pty`)**: Real pseudo-terminal execution, clean ANSI/VT stripping, and strict process-group tree reaping on timeout or `Esc` abort (eliminating orphan processes and hung pipes).
  - **In-Process Parallel Search (`ignore` + `regex`)**: `.gitignore`-respecting `grep` and `glob` with zero subprocess overhead.
  - **Strict UTF-8 FNV-1a Hashline Reader & BM25 Recall Engine**: Fast file hashing and sub-millisecond BM25 full-text ranking over compacted JSONL session trees.
- **TypeScript Orchestration Layer (`src/`)**:
  - **Hash-Anchored Edits (`hash_edit`)**: `read` emits `line:hash | code` (`42:a3f | ...`); `hash_edit` applies atomic multi-hunk replacements/insertions anchored by `line:hash`, preserving CRLF/LF and eliminating whitespace/`old_string not found` retry loops.
  - **Prompt-Cache Stability & Deferred MCP `tool_search`**: Byte-stable system prompt + deterministically sorted tool schemas keep provider prompt-cache hit rates high, while large MCP tool catalogs (>12 tools by default) lazy-load on demand via `tool_search`.
  - **Post-Compaction `session_recall`**: Stays hidden until `/compact` runs, then auto-activates BM25 search over pre-compaction JSONL nodes so the agent never loses exact errors or file paths.
  - **Per-Role Model Routing (`default` / `plan` / `smol` / `slow`) & Effort Levels (`off` / `low` / `medium` / `high`)**: Route `explore` subagents & compaction to `roles.smol`, `PLAN` mode to `roles.plan`, and tune reasoning budgets across Anthropic, Gemini, and OpenAI-compatible reasoning models.
  - **Universal Model Router**: Native streaming for **Anthropic** (extended thinking + prompt caching), **OpenAI-compatible** (OpenAI, OpenRouter, Ollama/MLX, LM Studio, vLLM, `mlx_lm.server`, DeepSeek, Groq, xAI, Together, custom gateways/headers), and **Google Gemini** — plus automatic **fallback chains** and live local model discovery (`Ctrl+M`).
  - **Full MCP Client (`@modelcontextprotocol/sdk`)**: `stdio`, **Streamable HTTP**, and **SSE** (auto HTTP → SSE fallback), dynamic tools, per-tool enable/disable (`disabledTools`), `@mcp:<server>:<uri>` resources, `/mcp:<server>:<prompt>` prompts, `.mcp.json` compatibility, dry-run connection testing, and live `/mcp reload`.
  - **Shared `settings.json` (CLI + macOS GUI)**: `~/.config/anvil/settings.json` (global) and `.anvil/settings.json` (per-project) keep MCP server/tool toggles, agent toggles, and project permissions in sync between the CLI and `Anvil.app`.
  - **Pi-Style Hot-Reloadable TypeScript Extensions**: Drop `.ts`/`.js` scripts in `.anvil/extensions/` or `~/.config/anvil/extensions/` (`jiti`, zero build step, `/reload`).

---

## Installation

### Prerequisites
- **Required**: [Node.js](https://nodejs.org/) `>= 20` and `npm`
- **Optional (Recommended)**: [Rust & Cargo](https://rustup.rs/) for the native PTY/search/BM25 core (without Rust, Anvil automatically runs with pure-TS fallbacks)
- **Optional (macOS GUI)**: macOS 14+ with Xcode Command Line Tools (`xcode-select --install`)

### 1. Install from Git (Recommended)

```bash
git clone https://github.com/<your-username>/anvil.git
cd anvil

# Inspect prerequisites first (optional dry-run)
./setup.sh --check

# Build & install self-contained runtime (~/.local/share/anvil/runtime + ~/.local/bin/anvil)
# (On macOS 14+, also prompts [Y/n] to install /Applications/Anvil.app and auto-updates it on future runs)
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

Download a new zip or pull the latest changes and re-run `./setup.sh` — the runtime (`~/.local/share/anvil/runtime`) and `/Applications/Anvil.app` are updated atomically while your config (`~/.config/anvil/`), trusted workspaces, and sessions (`~/.local/share/anvil/sessions/`) are preserved:

```bash
cd anvil
git pull
./setup.sh
```

To uninstall Anvil cleanly (while keeping your configs and session history):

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

<details>
<summary>Alternative: Install from a Release Zip Archive</summary>

```bash
unzip -o anvil-code-v0.4.0.zip
cd anvil
./setup.sh
# Optional: safe to remove the extracted folder once setup finishes
```

</details>

> **Note:** If Rust/Cargo isn't installed, Anvil runs out of the box using automatic pure-TS fallbacks (`js` indicator in the statusline), and switches automatically to `rust` as soon as you install Rust and re-run `./setup.sh`.

---

## Set Your Provider Credentials

```bash
# Cloud providers (set whichever you use)
export ANTHROPIC_API_KEY="sk-ant-..."
export OPENAI_API_KEY="sk-..."
export GEMINI_API_KEY="AIza..."
export OPENROUTER_API_KEY="sk-or-..."
export DEEPSEEK_API_KEY="sk-..."
export GROQ_API_KEY="gsk_..."

# Local models (Ollama — including Apple Silicon MLX models, LM Studio, vLLM)
anvil -m ollama/qwen2.5-coder:14b
anvil -m lmstudio/local-model
```

> **Apple Silicon / MLX:** Any MLX-quantized model running in Ollama works directly via `ollama/<model>`. You can also point a custom OpenAI-compatible provider in `~/.config/anvil/anvil.jsonc` at `mlx_lm.server` (`http://127.0.0.1:8080/v1`) or LM Studio's MLX backend.

---

## Security & Workspace Trust

Anvil enforces defense-in-depth protections by default when opening untrusted repositories:

- **Workspace Trust**: Repo-local `.anvil/extensions/`, project `.mcp.json` / MCP `stdio` commands, and custom provider `baseUrl` overrides from project configs are **blocked** until you explicitly trust the directory via `/trust`, `anvil trust`, or `--trust` (stored in `~/.config/anvil/trusted-workspaces.json` with `0600` permissions).
- **Shell Metacharacter Guard**: Allowlisted `bash` rules (e.g. `git status*`) automatically fall back to interactive approval if a command contains shell chaining or redirection operators (`;`, `&&`, `||`, `|`, `` ` ``, `$(`, `>`, `<`, newlines).
- **Workspace Path Confinement & Sensitive Path Protection**: File operations outside the workspace require approval; high-risk host paths (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/anvil/extensions`, `/etc/shadow`, etc.) are denied even under `--yolo`.
- **SSRF-Hardened `webfetch` & Secret Scrubbing**: `webfetch` blocks private/loopback/link-local/metadata IP ranges (including DNS rebinding and redirects) with a 2 MB response cap; child shells and `stdio` MCP servers automatically strip provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) from their environment.

---

## Configuration (`anvil.json` / `anvil.jsonc`)

Layered merge order (lowest → highest):
1. Built-in defaults
2. `~/.config/anvil/anvil.json` (or `.jsonc`)
3. `./.anvil/config.json` & `./anvil.json` (or `.jsonc`)
4. `./.mcp.json` & `~/.config/anvil/mcp.json` (Claude/OpenCode compatible)
5. Environment variables (`ANVIL_MODEL`, `ANVIL_AGENT`, `ANVIL_YOLO`, `OLLAMA_HOST`, etc.)
6. CLI flags (`-m`, `-a`, `--yolo`, `--trust`, `--config`, `--mcp-config`)

Project instructions from `ANVIL.md`, `AGENTS.md`, `CLAUDE.md`, and `.anvil/rules/*.md` are loaded automatically. See [`examples/anvil.jsonc`](examples/anvil.jsonc).

---

## Interactive Keybindings & Slash Commands

| Keybinding | Action |
|---|---|
| `Tab` | Toggle execution mode (`BUILD` ↔ `PLAN`) |
| `Ctrl+M` | Open searchable Model Picker (catalog + live Ollama/OpenAI discovery) |
| `Ctrl+T` | Toggle Thinking / Reasoning block visibility |
| `Ctrl+O` | Toggle compact vs. expanded Tool outputs & diffs |
| `Ctrl+L` | Clear screen display |
| `Esc` | Abort active model stream or terminate running PTY process group |
| `Up` / `Down` | Navigate prompt history |
| `Ctrl+C` | Abort running turn, or double-press to exit |

### Key Slash Commands
- `/context` — Visual context-window breakdown (system prompt, tool schemas, messages, headroom)
- `/statusline [full|compact|minimal|off]` — Inspect or customize bottom statusline (`cwd`, git branch, tokens, context bar, cost, `tok/s`, MCP, Rust/JS)
- `/status` — Full session, model, native core, MCP, extension, and token summary
- `/trust` / `/untrust` — Manage Workspace Trust for project extensions, MCP servers, and config overrides
- `/compact [focus]` — Compact context (auto-activates `session_recall` BM25 search)
- `/clear [all]` — Clear screen display (`/clear all` or `/reset` starts a fresh session)
- `/model [spec|alias|role]` / `/models` / `/role [default|plan|smol|slow] [model]`
- `/native` — Inspect Rust `anvil-core` status (PTY, search, BM25)
- `/mode [build|plan|explore]` — Switch execution mode (controls read-write vs. read-only safety guards)
- `/agent [default|<custom>]` / `/tools` — Switch active agent (`default` ReAct Loop Engineer or custom `.md` agents) or inspect active/deferred tools
- `/mcp [status|reload|resources|prompts|connect <name>|disconnect <name>]` & `/mcp:<server>:<prompt> [k=v]`
- `/ext` / `/reload` — List or hot-reload config, extensions, hooks, and agents
- `/diff` / `/copy` / `/export [file.md]` — Inspect git diff, copy last reply, or export Markdown transcript
- `/fork [label]` / `/tree` / `/checkout <nodeId>` / `/undo` / `/redo` — Branch tree & file checkpoints
- `/sessions` / `/resume [id]` / `/new` / `/yolo [on|off]` / `/permissions` / `/todos` / `/cost` / `/help`

### Headless / Scriptable CLI & RPC Daemon

```bash
anvil -p "Explain the architecture of this repo"
anvil --json --yolo "Run the test suite and fix any failures"
anvil rpc --cwd .          # Headless NDJSON RPC Protocol v1 daemon (Zod-validated, powers macOS app & IDE frontends)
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
```

`build-app.sh` automatically embeds the resolved Node.js and Anvil CLI paths into `Anvil.app`'s `Info.plist`, so launching from Finder or Spotlight works even when Node is managed by `nvm`, `fnm`, `mise`, `asdf`, `volta`, or Homebrew.

See [`apps/AnvilMac/README.md`](apps/AnvilMac/README.md) and [`CHANGELOG.md`](CHANGELOG.md).

---

## Acknowledgements

- **Inspired by** [OpenCode](https://github.com/anomalyco/opencode) and [Pi](https://github.com/badlogic/pi-mono) (along with hybrid native-core ideas from `omp` and `pi-prime`).
- **Generated using** [Antigravity](https://antigravity.google).
