# Anvil for macOS (Native SwiftUI App)

A lightweight, native **macOS 14+ SwiftUI** desktop GUI for Anvil — zero Electron, zero external Swift packages, powered directly by `anvil rpc` over NDJSON stdio.

## Features
- **3-Column Native Layout (`NavigationSplitView`)**:
  - **Left Column (Projects)**: Persistent list of your projects (`+ Add Project…` / `⇧⌘O`), git branch badges, and instant project switching
  - **Middle Column (Sessions)**: Per-project session history with `+ New` session creation (`⌘N`), search filter, message counts, relative timestamps, full transcript hydration on click, and right-click delete
  - **Right Column (Chat + Composer)**: Streaming Markdown responses, collapsible Reasoning blocks, **Tool Execution Cards** with colorized unified diffs, and compact toolbar popovers for **Context Window** & **MCP Servers**
- **Rich Prompt Composer Bar**: Bottom control bar directly under the text input with **Upload / Attach** (files, images, clipboard screenshots, drag-and-drop), **Mode Selector** (`BUILD`, `PLAN`, `EXPLORE`), **Agent Selector** (`DEFAULT` ReAct Loop Engineer + custom `.anvil/agents/*.md`, `Add New Agent…`, `Manage Agents…`), **Model Picker** (live Ollama/MLX + cloud models), **Effort Level** (`Off` / `Low` / `Medium` / `High`), **MCP Servers** (add JSON, test tools, enable/disable servers & individual tools), and **Send / Stop** (`⌘↩`)
- Toolbar **BUILD / PLAN** segmented toggle (synced with Mode), **YOLO** toggle, and Thinking visibility toggle
- Native macOS **Permission Approval Sheet** (`Allow Once`, `Always Tool`, `Always Pattern`, `Deny`)
- Live bottom **Statusline** (`cwd`, git branch, tokens in/out, context %, cost, `tok/s`, Rust/JS core badge)

## Build & Run on macOS

Prerequisites: macOS 14+, Xcode Command Line Tools (`xcode-select --install`), and Node.js `>= 20`.

```bash
# Option 1 (Recommended): Install self-contained runtime (~/.local/share/anvil/runtime) + /Applications/Anvil.app
./setup.sh --mac-app
open /Applications/Anvil.app

# Option 2: Rebuild & update /Applications/Anvil.app directly
cd apps/AnvilMac
./build-app.sh --install   # automatically targets ~/.local/share/anvil/runtime/dist/cli.js if installed

# Option 3: Run directly with Swift Package Manager
cd apps/AnvilMac
swift run

# Option 4: Open in Xcode
open apps/AnvilMac/Package.swift
```

`build-app.sh` automatically compiles `AppIcon.icns` and embeds the resolved `node` binary and installed Anvil CLI script (`~/.local/share/anvil/runtime/dist/cli.js`) into `Info.plist`, so launching `Anvil.app` from Finder or Spotlight works even after deleting the source download folder and even when Node is managed by `nvm`, `fnm`, `mise`, `asdf`, `volta`, or Homebrew.
