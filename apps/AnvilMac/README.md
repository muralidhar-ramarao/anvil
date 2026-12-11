# Anvil for macOS (Native SwiftUI App)

A lightweight, native **macOS 14+ SwiftUI** desktop GUI for Anvil — zero Electron, zero external Swift packages, powered directly by `anvil rpc` over NDJSON stdio.

## Features
- Native `NavigationSplitView` with Workspace Picker (`⇧⌘O`), Session Browser, Context Window Gauge, and live MCP Server Dashboard
- Toolbar **BUILD / PLAN** segmented toggle, live Model Picker (`Ollama` + cloud models), **YOLO** toggle, and Thinking toggle
- Streaming Markdown responses, collapsible Reasoning blocks, and **Tool Execution Cards** with colorized unified diffs
- Native macOS **Permission Approval Sheet** (`Allow Once`, `Always Tool`, `Always Pattern`, `Deny`)
- Live bottom **Statusline** (`cwd`, git branch, tokens in/out, context %, cost, `tok/s`, Rust/JS core badge)

## Build & Run on macOS

Prerequisites: macOS 14+, Xcode Command Line Tools (`xcode-select --install`), and Anvil built (`./setup.sh` + `npm link` in the repo root).

```bash
# Option 1: Build and bundle double-clickable Anvil.app
cd apps/AnvilMac
./build-app.sh
open build/Anvil.app

# Option 2: Run directly with Swift Package Manager
cd apps/AnvilMac
swift run

# Option 3: Open in Xcode
open apps/AnvilMac/Package.swift
```
