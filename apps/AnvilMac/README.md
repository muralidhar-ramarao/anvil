# Anvil for macOS (Native SwiftUI App — v0.5.0)

A lightweight, native **macOS 14+ SwiftUI** desktop GUI for Anvil — zero Electron, zero external Swift packages, powered directly by `anvil rpc` over NDJSON stdio (RPC Protocol v1).

## Features
- **3-Column Workspace + Collapsible Right Inspector (`NavigationSplitView`)**:
  - **Left Column (Projects)**: Persistent project list (`+ Add Project…` / `⇧⌘O`), git branch badges, and instant project switching
  - **Middle Column (Sessions)**: Per-project session history (`⌘N`), search filter, message counts, relative timestamps, sticky per-session model badges, right-click **"Resume with Different Model…"**, and session delete
  - **Center Column (Chat + Live Plan + Rich Composer)**:
    - Streaming Markdown responses isolated via `@Observable LiveStreamState` (no full-window redraw storms)
    - **Collapsible, Fixed-Height Thinking & Grouped Tool Cards**: Consecutive command/file executions fold into one compact summary bar and expand inside bounded internal `ScrollView` panes with colorized unified diffs and one-click Copy
    - **Live Task Plan Checklist**: Pinned collapsible checklist above the composer showing live step progress (`completed/total`), active step spinner, and dismiss button when finished
    - **Inline Permission Card**: `Allow Once`, `Allow for Session`, `Allow Always` (persisted to `settings.json`), `Deny`, and `Deny w/ Note` right in the chat stream
  - **Right Inspector (`⌥⌘I`)**: Collapsible native `.inspector` with **Files** (`⌥⌘1`, async off-main-thread directory & debounced search, preview, `@file` insert), **MCP** (`⌥⌘2`, server & per-tool toggles), and live **`WKWebView` Embedded Browser** (`⌥⌘3`, controlled by the agent with live manual takeover)
- **Rich Prompt Composer**:
  - **Enter** sends (or queues while busy), **`⌥↩`** inserts a newline, live **`/` slash-command autocomplete** (hides on whitespace; `↑↓`/`Tab`/`Enter`/`Esc`), and an editable **Follow-up Message Queue** (`Edit`, `Move Up`, `Send Now`, `Clear All`)
  - Bottom control bar with **Attach/Upload** (files, images, clipboard screenshots, drag-and-drop), **Mode** (`BUILD`, `PLAN`, `EXPLORE`), **Agent** (`DEFAULT` ReAct Loop Engineer + custom agents wizard), **Live Model Picker** (grouped by connected provider + model health dot & warm-up), **Effort** (`Off` / `Low` / `Medium` / `High`), and **MCP** quick menu
- **Native macOS Settings Window (`⌘,`)**:
  - Apple System Settings-style drill-down for **Providers** (Safari OAuth PKCE/Device sign-in + API keys backed by AES-256-GCM + macOS Keychain), **Models & Routing**, **MCP**, **Plugins**, and portable **`SKILL.md` Skills**
- **Live Statusline & Latency Telemetry**:
  - Shows `cwd`, git branch, tokens in/out, context %, cost, clickable color-coded **`ttft` + turn total latency** (runs `/latency`), `tok/s`, and `rust`/`js` core badge
  - Live `LiveStreamView` phase indicator (`Connecting to model API…` → `Waiting for first token…` → `Anvil is thinking…` → `Anvil is working…`) with live `HTTP`, `TTFT`, and elapsed counters
- **Seamless Updates**: Automatic bundle update detection with an in-app **Quit & Relaunch** banner (plus graceful prompt in `./setup.sh` / `build-app.sh`)

## Build, Test & Run on macOS

Prerequisites: macOS 14+, Xcode Command Line Tools (`xcode-select --install`), and Node.js `>= 20`.

```bash
# Option 1 (Recommended): Install self-contained runtime (~/.local/share/anvil/runtime) + /Applications/Anvil.app
./setup.sh --mac-app
open /Applications/Anvil.app

# Option 2: Rebuild & update /Applications/Anvil.app directly
cd apps/AnvilMac
./build-app.sh --install

# Option 3: Run Swift unit tests (WireDTOs, SlashCommandMatcher, TranscriptBlockBuilder)
swift test --package-path apps/AnvilMac

# Option 4: Open & run directly in Xcode (Debug builds automatically target this repo's local dist/cli.js)
open apps/AnvilMac/Package.swift
```

`build-app.sh` automatically compiles `AppIcon.icns` and embeds the resolved `node` binary and installed Anvil CLI script (`~/.local/share/anvil/runtime/dist/cli.js`) into `Info.plist`, so launching `Anvil.app` from Finder or Spotlight works even after deleting the source download folder and even when Node is managed by `nvm`, `fnm`, `mise`, `asdf`, `volta`, or Homebrew.
