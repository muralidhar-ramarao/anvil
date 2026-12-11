# ⚒ Anvil v0.3.0 — Hybrid TypeScript + Rust Local Agentic Harness (+ Native macOS App)

Anvil is a local-first, extensible agentic coding harness combining **OpenCode's interactive workflow**, **Pi's zero-build TypeScript extensibility**, and a **thin Rust native core (`native/anvil-core`)** modeled after `omp` and `pi-prime`.

## Hybrid Architecture

- **Rust Native Core (`native/anvil-core`)** — Optional, zero-ABI standalone binary compiled via Cargo (with 100% transparent Node.js fallbacks if Rust isn't installed):
  - **Native PTY & Process-Group Supervision (`portable-pty`)**: Real pseudo-terminal execution, clean ANSI/VT stripping, and strict process-group tree reaping on timeout or `Esc` abort (eliminating orphan processes and hung pipes).
  - **In-Process Parallel Search (`ignore` + `regex`)**: `.gitignore`-respecting `grep` and `glob` with zero subprocess overhead.
  - **Strict UTF-8 FNV-1a Hashline Reader & BM25 Recall Engine**: Fast file hashing and sub-millisecond BM25 full-text ranking over compacted JSONL session trees.
- **TypeScript Orchestration Layer (`src/`)**:
  - **Hash-Anchored Edits (`hash_edit`)**: `read` emits `line:hash | code` (`42:a3f | ...`); `hash_edit` applies atomic multi-hunk replacements/insertions anchored by `line:hash`, preserving CRLF/LF and eliminating whitespace/`old_string not found` retry loops.
  - **Prompt-Cache Stability & Deferred MCP `tool_search`**: Byte-stable system prompt + deterministically sorted tool schemas keep provider prompt-cache hit rates high, while large MCP tool catalogs (>12 tools by default) lazy-load on demand via `tool_search`.
  - **Post-Compaction `session_recall`**: Stays hidden until `/compact` runs, then auto-activates BM25 search over pre-compaction JSONL nodes so the agent never loses exact errors or file paths.
  - **Per-Role Model Routing (`default` / `plan` / `smol` / `slow`)**: Route `explore` subagents & compaction to `roles.smol`, `PLAN` mode to `roles.plan`, and hard turns to `roles.slow` or `roles.default`.
  - **Universal Model Router**: Native streaming for **Anthropic** (extended thinking + prompt caching), **OpenAI-compatible** (OpenAI, OpenRouter, Ollama, LM Studio, vLLM, DeepSeek, Groq, xAI, Together, custom gateways/headers), and **Google Gemini** — plus automatic **fallback chains** and live local model discovery (`Ctrl+M`).
  - **Full MCP Client (`@modelcontextprotocol/sdk`)**: `stdio`, **Streamable HTTP**, and **SSE** (auto HTTP → SSE fallback), dynamic tools, `@mcp:<server>:<uri>` resources, `/mcp:<server>:<prompt>` prompts, `.mcp.json` compatibility, and live `/mcp reload`.
  - **Pi-Style Hot-Reloadable TypeScript Extensions**: Drop `.ts`/`.js` scripts in `.anvil/extensions/` or `~/.config/anvil/extensions/` (`jiti`, zero build step, `/reload`).

---

## Quick Start (After Unzipping)

```bash
unzip anvil-code-v0.2.0.zip
cd anvil

# 1. Install Node.js dependencies (Node >= 20 required)
npm install

# 2. Build TypeScript (and optionally compile the Rust native core for your OS)
npm run build
npm run build:native   # Optional (requires Rust/Cargo); works on Linux, macOS, Windows!

# 3. Verify Rust native core status
node dist/cli.js native

# 4. Link globally so `anvil` works in any repo
npm link

# 5. Initialize starter config + extension + custom agent & launch!
anvil init
anvil
```

> **Note:** If you don't have Rust/Cargo installed on your machine yet, Anvil still runs completely out of the box using automatic pure-TS fallbacks (`js` indicator in the footer), and switches automatically to `rust` as soon as you run `npm run build:native`.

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

# Local models (Ollama, LM Studio, vLLM) — no API key needed
anvil -m ollama/qwen2.5-coder:14b
anvil -m lmstudio/local-model
```

---

## Configuration (`anvil.json` / `anvil.jsonc`)

Layered merge order (lowest → highest):
1. Built-in defaults
2. `~/.config/anvil/anvil.json` (or `.jsonc`)
3. `./.anvil/config.json` & `./anvil.json` (or `.jsonc`)
4. `./.mcp.json` & `~/.config/anvil/mcp.json` (Claude/OpenCode compatible)
5. Environment variables (`ANVIL_MODEL`, `ANVIL_AGENT`, `ANVIL_YOLO`, `OLLAMA_HOST`, etc.)
6. CLI flags (`-m`, `-a`, `--yolo`, `--config`, `--mcp-config`)

Project instructions from `ANVIL.md`, `AGENTS.md`, `CLAUDE.md`, and `.anvil/rules/*.md` are loaded automatically. See [`examples/anvil.jsonc`](examples/anvil.jsonc).

---

## Interactive Keybindings & Slash Commands

| Keybinding | Action |
|---|---|
| `Tab` | Cycle agent mode (`BUILD` ↔ `PLAN` ↔ custom `.md` agents) |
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
- `/compact [focus]` — Compact context (auto-activates `session_recall` BM25 search)
- `/clear [all]` — Clear screen display (`/clear all` or `/reset` starts a fresh session)
- `/model [spec|alias|role]` / `/models` / `/role [default|plan|smol|slow] [model]`
- `/native` — Inspect Rust `anvil-core` status (PTY, search, BM25)
- `/agent [build|plan|explore|<custom>]` / `/tools` — Switch agents or inspect active/deferred tools
- `/mcp [status|reload|resources|prompts|connect <name>|disconnect <name>]` & `/mcp:<server>:<prompt> [k=v]`
- `/ext` / `/reload` — List or hot-reload config, extensions, hooks, and agents
- `/diff` / `/copy` / `/export [file.md]` — Inspect git diff, copy last reply, or export Markdown transcript
- `/fork [label]` / `/tree` / `/checkout <nodeId>` / `/undo` / `/redo` — Branch tree & file checkpoints
- `/sessions` / `/resume [id]` / `/new` / `/yolo [on|off]` / `/permissions` / `/todos` / `/cost` / `/help`

### Headless / Scriptable CLI & RPC Daemon

```bash
anvil -p "Explain the architecture of this repo"
anvil --json --yolo "Run the test suite and fix any failures"
anvil rpc --cwd .          # Headless NDJSON RPC daemon (powers macOS app & IDE frontends)
anvil models
anvil mcp
anvil native
```

---

## Native macOS GUI App (`apps/AnvilMac/`)

Anvil includes a native **macOS 14+ SwiftUI** desktop app (zero Electron) backed by `anvil rpc`:

```bash
cd apps/AnvilMac
./build-app.sh             # compiles SwiftUI release binary & bundles build/Anvil.app
open build/Anvil.app       # or drag to /Applications
```

See [`apps/AnvilMac/README.md`](apps/AnvilMac/README.md) and [`CHANGELOG.md`](CHANGELOG.md).
