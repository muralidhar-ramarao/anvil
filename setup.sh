#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

INSTALL_MAC_APP=false
LINK_GLOBAL=true
CHECK_ONLY=false

for arg in "$@"; do
  case "$arg" in
    --mac-app) INSTALL_MAC_APP=true ;;
    --link) LINK_GLOBAL=true ;;
    --no-link) LINK_GLOBAL=false ;;
    --check) CHECK_ONLY=true ;;
    --help|-h)
      echo "Usage: ./setup.sh [--check] [--no-link] [--mac-app]"
      echo "  --check     Run prerequisite checks only (no install/build changes)"
      echo "  --no-link   Skip global 'npm link' for the 'anvil' CLI command"
      echo "  --mac-app   Build and install/update /Applications/Anvil.app (macOS 14+ only)"
      echo ""
      echo "Safe for in-place updates: never modifies ~/.config/anvil or ~/.local/share/anvil."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)"
      exit 1
      ;;
  esac
done

# Terminal colors (disabled gracefully when not a TTY)
if [[ -t 1 ]]; then
  C_RESET="\033[0m"
  C_BOLD="\033[1m"
  C_DIM="\033[2m"
  C_GREEN="\033[32m"
  C_YELLOW="\033[33m"
  C_RED="\033[31m"
  C_CYAN="\033[36m"
else
  C_RESET="" C_BOLD="" C_DIM="" C_GREEN="" C_YELLOW="" C_RED="" C_CYAN=""
fi

ok()   { printf "  ${C_GREEN}✓${C_RESET} %s\n" "$1"; }
warn() { printf "  ${C_YELLOW}⚠${C_RESET} %s\n" "$1"; }
fail() { printf "  ${C_RED}✗${C_RESET} %s\n" "$1"; }
hint() { printf "    ${C_DIM}→ %s${C_RESET}\n" "$1"; }

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

# Detect OS package manager for tailored install advice
PKG_MGR="unknown"
if [[ "$OS_NAME" == "Darwin" ]]; then
  if command -v brew >/dev/null 2>&1; then PKG_MGR="brew"; else PKG_MGR="macos-nobrew"; fi
elif command -v apt-get >/dev/null 2>&1; then
  PKG_MGR="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG_MGR="dnf"
elif command -v pacman >/dev/null 2>&1; then
  PKG_MGR="pacman"
fi

pkg_hint() {
  local brew_pkg="$1" apt_pkg="$2" dnf_pkg="$3" arch_pkg="$4"
  case "$PKG_MGR" in
    brew)         echo "brew install $brew_pkg" ;;
    macos-nobrew) echo "Install Homebrew (https://brew.sh) then run: brew install $brew_pkg" ;;
    apt)          echo "sudo apt-get update && sudo apt-get install -y $apt_pkg" ;;
    dnf)          echo "sudo dnf install -y $dnf_pkg" ;;
    pacman)       echo "sudo pacman -S $arch_pkg" ;;
    *)            echo "Install '$brew_pkg' using your system package manager" ;;
  esac
}

echo -e "${C_BOLD}${C_CYAN}⚒ Anvil v0.3.1 — Prerequisite Check & Setup${C_RESET}"
echo -e "${C_DIM}  Platform: ${OS_NAME} (${ARCH_NAME}) • Directory: ${SCRIPT_DIR}${C_RESET}"
echo ""
echo -e "${C_BOLD}Checking prerequisites:${C_RESET}"

MISSING_REQUIRED=0
HAS_CARGO=false
HAS_SWIFT=false
MACOS_OK_FOR_APP=false

# 1. Required: Node.js >= 20
if command -v node >/dev/null 2>&1; then
  NODE_RAW="$(node -v 2>/dev/null || echo "v0.0.0")"
  NODE_MAJOR="$(echo "$NODE_RAW" | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && (( NODE_MAJOR >= 20 )); then
    ok "Node.js $NODE_RAW (required >= 20)"
  else
    fail "Node.js $NODE_RAW is too old (required >= 20.0.0)"
    hint "Upgrade Node.js: $(pkg_hint "node@22" "nodejs" "nodejs" "nodejs") — or use nvm: https://github.com/nvm-sh/nvm"
    MISSING_REQUIRED=1
  fi
else
  fail "Node.js not found (required >= 20.0.0)"
  hint "Install Node.js: $(pkg_hint "node" "nodejs npm" "nodejs npm" "nodejs npm") — or https://nodejs.org"
  MISSING_REQUIRED=1
fi

# 2. Required: npm
if command -v npm >/dev/null 2>&1; then
  NPM_VER="$(npm -v 2>/dev/null || echo "unknown")"
  ok "npm v$NPM_VER"
else
  fail "npm not found (required)"
  hint "Install npm alongside Node.js: $(pkg_hint "node" "npm" "npm" "npm")"
  MISSING_REQUIRED=1
fi

# 3. Optional (recommended): Rust & Cargo for native PTY / fast search / BM25
if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
  RUST_VER="$(rustc --version 2>/dev/null | awk '{print $2}')"
  CARGO_VER="$(cargo --version 2>/dev/null | awk '{print $2}')"
  ok "Rust $RUST_VER / Cargo $CARGO_VER (enables native PTY, parallel search & BM25)"
  HAS_CARGO=true
else
  warn "Rust / Cargo not found (optional — Anvil will use pure-JS fallback)"
  hint "For native PTY, faster search & BM25 recall: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
fi

# 4. Optional (recommended): git
if command -v git >/dev/null 2>&1; then
  GIT_VER="$(git --version 2>/dev/null | awk '{print $3}')"
  ok "git $GIT_VER"
else
  warn "git not found (optional — needed for branch status & /diff)"
  hint "Install git: $(pkg_hint "git" "git" "git" "git")"
fi

# 5. Optional: ripgrep (used if Rust native core isn't built)
if command -v rg >/dev/null 2>&1; then
  RG_VER="$(rg --version 2>/dev/null | head -n 1 | awk '{print $2}')"
  ok "ripgrep $RG_VER"
else
  if [[ "$HAS_CARGO" == "false" ]]; then
    warn "ripgrep (rg) not found (optional — speeds up grep in JS fallback mode)"
    hint "Install ripgrep: $(pkg_hint "ripgrep" "ripgrep" "ripgrep" "ripgrep")"
  fi
fi

# 6. Platform-specific checks
if [[ "$OS_NAME" == "Darwin" ]]; then
  MAC_VER="$(sw_vers -productVersion 2>/dev/null || echo "0.0")"
  MAC_MAJOR="$(echo "$MAC_VER" | cut -d. -f1)"
  if [[ "$MAC_MAJOR" =~ ^[0-9]+$ ]] && (( MAC_MAJOR >= 14 )); then
    ok "macOS $MAC_VER (supports native SwiftUI Anvil.app >= 14.0)"
    MACOS_OK_FOR_APP=true
  else
    warn "macOS $MAC_VER detected (native SwiftUI Anvil.app requires macOS 14.0+; CLI/TUI works fine)"
  fi

  if command -v swift >/dev/null 2>&1; then
    SWIFT_VER="$(swift --version 2>/dev/null | head -n 1 | sed -E 's/.*Swift version ([0-9.]+).*/\1/')"
    ok "Swift $SWIFT_VER (Xcode Command Line Tools ready)"
    HAS_SWIFT=true
  else
    warn "Swift / Xcode Command Line Tools not found (optional — needed only to build native Anvil.app)"
    hint "Install Xcode CLT: xcode-select --install"
  fi
else
  if command -v wl-copy >/dev/null 2>&1 || command -v xclip >/dev/null 2>&1 || command -v xsel >/dev/null 2>&1; then
    ok "Clipboard utility available (/copy ready)"
  else
    warn "No clipboard CLI found (optional — needed for /copy command)"
    hint "Install xclip or wl-clipboard: $(pkg_hint "xclip" "xclip" "xclip" "xclip")"
  fi
fi

# 7. Informative check: LLM provider availability (cloud env keys or local Ollama/LM Studio)
FOUND_PROVIDERS=()
[[ -n "${ANTHROPIC_API_KEY:-}" ]] && FOUND_PROVIDERS+=("Anthropic")
[[ -n "${OPENAI_API_KEY:-}" ]] && FOUND_PROVIDERS+=("OpenAI")
[[ -n "${GEMINI_API_KEY:-}" || -n "${GOOGLE_API_KEY:-}" ]] && FOUND_PROVIDERS+=("Gemini")
[[ -n "${OPENROUTER_API_KEY:-}" ]] && FOUND_PROVIDERS+=("OpenRouter")
[[ -n "${DEEPSEEK_API_KEY:-}" ]] && FOUND_PROVIDERS+=("DeepSeek")
[[ -n "${GROQ_API_KEY:-}" ]] && FOUND_PROVIDERS+=("Groq")
command -v ollama >/dev/null 2>&1 && FOUND_PROVIDERS+=("Ollama")

if (( ${#FOUND_PROVIDERS[@]} > 0 )); then
  ok "Detected model provider(s): ${FOUND_PROVIDERS[*]}"
else
  warn "No cloud API keys or local Ollama detected in PATH yet"
  hint "Set an API key (e.g. export ANTHROPIC_API_KEY=...) or install Ollama: https://ollama.com"
fi

echo ""

if (( MISSING_REQUIRED > 0 )); then
  echo -e "${C_RED}${C_BOLD}Missing required prerequisite(s).${C_RESET} Install the item(s) marked with ✗ above and re-run ./setup.sh."
  exit 1
fi

if [[ "$CHECK_ONLY" == "true" ]]; then
  echo -e "${C_GREEN}✅ All required prerequisites satisfied!${C_RESET} Run ./setup.sh to install/update Anvil."
  exit 0
fi

# --- Installation / In-Place Update Steps ---

echo -e "${C_BOLD}1/4 Installing/updating Node.js dependencies (including devDependencies)...${C_RESET}"
npm install --include=dev

echo ""
echo -e "${C_BOLD}2/4 Building TypeScript...${C_RESET}"
npm run build

echo ""
if [[ "$HAS_CARGO" == "true" ]]; then
  echo -e "${C_BOLD}3/4 Building/updating Rust native core (anvil-core)...${C_RESET}"
  if ! npm run build:native; then
    warn "Initial Cargo build failed — refreshing Cargo.lock for your local Cargo version and retrying..."
    rm -f native/anvil-core/Cargo.lock
    if ! npm run build:native; then
      warn "Rust native build failed (your Rust toolchain may be older than required by a crate)."
      hint "Try running 'rustup update' and then 'npm run build:native'."
      hint "Continuing in pure-JS fallback mode — Anvil CLI/TUI will still work!"
    fi
  fi
else
  echo -e "${C_BOLD}3/4 Skipping Rust native build (Cargo not installed — using JS fallback).${C_RESET}"
fi

# Link global `anvil` CLI by default (unless --no-link)
if [[ "$LINK_GLOBAL" == "true" ]]; then
  echo ""
  echo -e "${C_BOLD}Linking global 'anvil' CLI command...${C_RESET}"
  if npm link; then
    NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin"
    if command -v anvil >/dev/null 2>&1; then
      ok "'anvil' CLI linked at $(command -v anvil)"
    else
      warn "'anvil' was linked into $NPM_GLOBAL_BIN, which is not currently in your PATH."
      hint "Add this line to ~/.zshrc (or ~/.bashrc), then restart your terminal:"
      hint "export PATH=\"$NPM_GLOBAL_BIN:\$PATH\""
    fi
  else
    warn "Could not link 'anvil' globally (permissions?)."
    hint "Run 'sudo npm link' or invoke directly via: node $SCRIPT_DIR/dist/cli.js"
  fi
fi

echo ""
if [[ "$OS_NAME" == "Darwin" ]] && [[ -x "$SCRIPT_DIR/apps/AnvilMac/build-app.sh" ]]; then
  if [[ "$INSTALL_MAC_APP" == "true" ]] || [[ -d "/Applications/Anvil.app" ]]; then
    if [[ "$MACOS_OK_FOR_APP" == "true" ]] && [[ "$HAS_SWIFT" == "true" ]]; then
      echo -e "${C_BOLD}4/4 Building & updating native macOS app (/Applications/Anvil.app) in place...${C_RESET}"
      "$SCRIPT_DIR/apps/AnvilMac/build-app.sh" --install
    else
      warn "4/4 Cannot build native Anvil.app (requires macOS 14+ and Xcode Command Line Tools)."
      hint "Install Xcode CLT with: xcode-select --install — then re-run ./setup.sh --mac-app"
    fi
  else
    echo -e "${C_BOLD}4/4 Native macOS app available!${C_RESET} Run './setup.sh --mac-app' anytime to build & install /Applications/Anvil.app."
  fi
else
  echo -e "${C_BOLD}4/4 Skipping macOS app step (macOS only).${C_RESET}"
fi

echo ""
echo -e "${C_BOLD}Verification:${C_RESET}"
node dist/cli.js --version
node dist/cli.js native
echo ""
echo -e "${C_GREEN}${C_BOLD}✅ Anvil v0.3.1 is ready!${C_RESET}"
echo -e "${C_DIM}   Configs (~/.config/anvil) and sessions (~/.local/share/anvil) were preserved.${C_RESET}"
