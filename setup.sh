#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

MAC_APP_MODE="auto"   # auto | yes | no
INSTALL_MAC_APP=false
LINK_GLOBAL=true
SKIP_NATIVE=false
AUTO_YES=false
CHECK_ONLY=false
DEV_MODE=false
UNINSTALL_MODE=false
INSTALL_ROOT="${ANVIL_INSTALL_DIR:-$HOME/.local/share/anvil/runtime}"
LOCAL_BIN_DIR="$HOME/.local/bin"

for arg in "$@"; do
  case "$arg" in
    --mac-app) MAC_APP_MODE="yes" ;;
    --no-mac-app) MAC_APP_MODE="no" ;;
    --skip-native) SKIP_NATIVE=true ;;
    --yes|-y) AUTO_YES=true ;;
    --link) LINK_GLOBAL=true ;;
    --no-link) LINK_GLOBAL=false ;;
    --dev) DEV_MODE=true ;;
    --uninstall) UNINSTALL_MODE=true ;;
    --check) CHECK_ONLY=true ;;
    --help|-h)
      echo "Usage: ./setup.sh [--check] [--yes] [--mac-app|--no-mac-app] [--skip-native] [--no-link] [--dev] [--uninstall]"
      echo "  --check        Run prerequisite checks only (no install/build changes)"
      echo "  -y, --yes      Accept interactive defaults without prompting (installs Anvil.app on macOS 14+)"
      echo "  --mac-app      Build and install/update /Applications/Anvil.app (macOS 14+ only)"
      echo "  --no-mac-app   Skip building/updating /Applications/Anvil.app"
      echo "  --skip-native  Skip compiling the optional Rust native core (use JS fallbacks)"
      echo "  --no-link      Skip installing the 'anvil' CLI shim into PATH"
      echo "  --dev          Developer mode: link directly to this source checkout instead of copying to ~/.local/share/anvil/runtime"
      echo "  --uninstall    Remove installed runtime, CLI shim, and /Applications/Anvil.app (preserves configs & sessions)"
      echo ""
      echo "By default, ./setup.sh installs a self-contained utility into ~/.local/share/anvil/runtime"
      echo "and ~/.local/bin/anvil so you can safely delete the downloaded/cloned source folder afterwards."
      echo "Safe for in-place updates: never modifies ~/.config/anvil or ~/.local/share/anvil/sessions."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)"
      exit 1
      ;;
  esac
done

if [[ "$UNINSTALL_MODE" == "true" ]]; then
  echo "⚒ Uninstalling Anvil..."
  if [[ -d "$INSTALL_ROOT" ]]; then
    rm -rf "$INSTALL_ROOT"
    echo "  ✓ Removed runtime: $INSTALL_ROOT"
  fi
  if [[ -f "$LOCAL_BIN_DIR/anvil" || -L "$LOCAL_BIN_DIR/anvil" ]]; then
    rm -f "$LOCAL_BIN_DIR/anvil"
    echo "  ✓ Removed CLI shim: $LOCAL_BIN_DIR/anvil"
  fi
  if command -v npm >/dev/null 2>&1; then
    NPM_BIN="$(npm prefix -g 2>/dev/null)/bin/anvil"
    if [[ -L "$NPM_BIN" ]]; then
      TARGET="$(readlink "$NPM_BIN" || true)"
      if [[ "$TARGET" == *"/anvil"* ]]; then
        rm -f "$NPM_BIN" && echo "  ✓ Removed symlink: $NPM_BIN"
      fi
    fi
  fi
  if [[ "$(uname -s)" == "Darwin" && -d "/Applications/Anvil.app" ]]; then
    rm -rf "/Applications/Anvil.app"
    echo "  ✓ Removed /Applications/Anvil.app"
  fi
  echo ""
  echo "✅ Anvil uninstalled. Your configs (~/.config/anvil) and sessions (~/.local/share/anvil/sessions) were preserved."
  exit 0
fi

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

echo -e "${C_BOLD}${C_CYAN}⚒ Anvil v0.4.0 — Prerequisite Check & Setup${C_RESET}"
echo -e "${C_DIM}  Platform: ${OS_NAME} (${ARCH_NAME}) • Directory: ${SCRIPT_DIR}${C_RESET}"
echo ""
echo -e "${C_BOLD}Checking prerequisites:${C_RESET}"

MISSING_REQUIRED=0
MISSING_MAC_RECOMMENDED=0
HAS_CARGO=false
HAS_XCODE_CLT=false
HAS_SWIFT=false
MACOS_OK_FOR_APP=false
QUICK_FIX_STEPS=()

# Helper: compare semantic version major.minor >= req_major.req_minor
ver_gte() {
  local maj="$1" min="$2" req_maj="$3" req_min="$4"
  [[ "$maj" =~ ^[0-9]+$ ]] && [[ "$min" =~ ^[0-9]+$ ]] || return 1
  (( maj > req_maj )) || (( maj == req_maj && min >= req_min ))
}

# 0. On macOS, detect Xcode Command Line Tools FIRST (using xcode-select -p so we never trigger GUI popups)
if [[ "$OS_NAME" == "Darwin" ]]; then
  if xcode-select -p >/dev/null 2>&1; then
    HAS_XCODE_CLT=true
  fi
fi

# 1. Required: Node.js >= 20
if command -v node >/dev/null 2>&1; then
  NODE_RAW="$(node -v 2>/dev/null || echo "v0.0.0")"
  NODE_MAJOR="$(echo "$NODE_RAW" | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && (( NODE_MAJOR >= 20 )); then
    ok "Node.js $NODE_RAW (required >= 20)"
  else
    fail "Node.js $NODE_RAW is outdated (required >= 20.0.0)"
    if [[ "$OS_NAME" == "Darwin" ]]; then
      if [[ -s "$HOME/.nvm/nvm.sh" ]] || [[ -d "$HOME/.nvm" ]]; then
        hint "Upgrade via nvm:  nvm install 22 && nvm use 22 && nvm alias default 22"
        QUICK_FIX_STEPS+=("Upgrade Node.js (>= 20): nvm install 22 && nvm use 22 && nvm alias default 22")
      elif [[ "$PKG_MGR" == "brew" ]]; then
        hint "Upgrade via Homebrew:  brew install node@22 && brew link --overwrite --force node@22"
        hint "Or via nvm:            https://github.com/nvm-sh/nvm"
        QUICK_FIX_STEPS+=("Upgrade Node.js (>= 20): brew install node@22 && brew link --overwrite --force node@22")
      else
        hint "Option 1 (Official macOS installer): Download Node 22 LTS from https://nodejs.org"
        hint "Option 2 (Homebrew): /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\" && brew install node"
        QUICK_FIX_STEPS+=("Upgrade Node.js (>= 20): Download Node 22 LTS at https://nodejs.org (or install Homebrew + 'brew install node')")
      fi
    else
      hint "Upgrade Node.js: $(pkg_hint "node@22" "nodejs" "nodejs" "nodejs") — or use nvm: https://github.com/nvm-sh/nvm"
      QUICK_FIX_STEPS+=("Upgrade Node.js (>= 20): $(pkg_hint "node@22" "nodejs" "nodejs" "nodejs")")
    fi
    MISSING_REQUIRED=1
  fi
else
  fail "Node.js not found (required >= 20.0.0)"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    if [[ "$PKG_MGR" == "brew" ]]; then
      hint "Install via Homebrew:  brew install node"
      hint "Or download macOS pkg: https://nodejs.org"
      QUICK_FIX_STEPS+=("Install Node.js (>= 20): brew install node")
    else
      hint "Option 1 (Official macOS installer): Download Node 22 LTS from https://nodejs.org"
      hint "Option 2 (Homebrew): /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\" && brew install node"
      QUICK_FIX_STEPS+=("Install Node.js (>= 20): Download Node 22 LTS at https://nodejs.org (or 'brew install node')")
    fi
  else
    hint "Install Node.js: $(pkg_hint "node" "nodejs npm" "nodejs npm" "nodejs npm") — or https://nodejs.org"
    QUICK_FIX_STEPS+=("Install Node.js (>= 20): $(pkg_hint "node" "nodejs npm" "nodejs npm" "nodejs npm")")
  fi
  MISSING_REQUIRED=1
fi

# 2. Required: npm
if command -v npm >/dev/null 2>&1; then
  NPM_VER="$(npm -v 2>/dev/null || echo "unknown")"
  ok "npm v$NPM_VER"
else
  fail "npm not found (required)"
  hint "npm ships with Node.js — install/reinstall Node.js 22 LTS: $(pkg_hint "node" "nodejs npm" "nodejs npm" "nodejs npm")"
  QUICK_FIX_STEPS+=("Install npm with Node.js: $(pkg_hint "node" "nodejs npm" "nodejs npm" "nodejs npm")")
  MISSING_REQUIRED=1
fi

# 3. Recommended: Rust & Cargo (for native PTY, parallel search & BM25)
if ! command -v cargo >/dev/null 2>&1 && [[ -x "$HOME/.cargo/bin/cargo" ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
  warn "Found Rust/Cargo in ~/.cargo/bin (not yet in your shell PATH)"
  hint "Add to ~/.zshrc (or ~/.bashrc):  source \"\$HOME/.cargo/env\""
fi

if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
  RUST_VER="$(rustc --version 2>/dev/null | awk '{print $2}')"
  CARGO_VER="$(cargo --version 2>/dev/null | awk '{print $2}')"
  RUST_MAJ="$(echo "$RUST_VER" | cut -d. -f1)"
  RUST_MIN="$(echo "$RUST_VER" | cut -d. -f2)"
  if ver_gte "$RUST_MAJ" "$RUST_MIN" 1 75; then
    ok "Rust $RUST_VER / Cargo $CARGO_VER (enables native PTY, parallel search & BM25)"
    HAS_CARGO=true
  else
    warn "Rust $RUST_VER / Cargo $CARGO_VER is outdated (recommended >= 1.75 for native core)"
    hint "Update Rust toolchain:  rustup update"
    QUICK_FIX_STEPS+=("Update Rust/Cargo: rustup update")
    HAS_CARGO=true
  fi
else
  warn "Rust / Cargo not found (recommended for native PTY, fast search & BM25 — otherwise uses JS fallback)"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    hint "Install via rustup (recommended):  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
    hint "Then load into current shell:      source \"\$HOME/.cargo/env\""
    if [[ "$PKG_MGR" == "brew" ]]; then
      hint "Or via Homebrew:                   brew install rust"
    fi
    QUICK_FIX_STEPS+=("Install Rust & Cargo: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \"\$HOME/.cargo/env\"")
    MISSING_MAC_RECOMMENDED=1
  else
    hint "Install via rustup:  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \"\$HOME/.cargo/env\""
    QUICK_FIX_STEPS+=("Install Rust & Cargo: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \"\$HOME/.cargo/env\"")
  fi
fi

# 4. Platform-specific checks (macOS Xcode CLT & Swift >= 5.9 vs Linux clipboard)
if [[ "$OS_NAME" == "Darwin" ]]; then
  MAC_VER="$(sw_vers -productVersion 2>/dev/null || echo "0.0")"
  MAC_MAJOR="$(echo "$MAC_VER" | cut -d. -f1)"
  if [[ "$MAC_MAJOR" =~ ^[0-9]+$ ]] && (( MAC_MAJOR >= 14 )); then
    ok "macOS $MAC_VER (supports native SwiftUI Anvil.app >= 14.0)"
    MACOS_OK_FOR_APP=true
  else
    warn "macOS $MAC_VER detected (native SwiftUI Anvil.app requires macOS 14.0+; CLI/TUI works fine)"
  fi

  if [[ "$HAS_XCODE_CLT" == "true" ]]; then
    # Verify swift actually executes (and isn't blocked by an unaccepted Xcode license)
    SWIFT_OUT="$(xcrun swift --version 2>&1 || true)"
    if echo "$SWIFT_OUT" | grep -qi "license"; then
      if [[ "$MAC_APP_MODE" == "yes" ]]; then
        fail "Xcode license has not been accepted yet (blocks Swift & C compiler)"
        MISSING_REQUIRED=1
      else
        warn "Xcode license has not been accepted yet (blocks building Anvil.app & Rust native core)"
        MISSING_MAC_RECOMMENDED=1
      fi
      hint "Accept the Xcode license:  sudo xcodebuild -license accept"
      QUICK_FIX_STEPS+=("Accept Xcode license: sudo xcodebuild -license accept")
    else
      SWIFT_VER="$(echo "$SWIFT_OUT" | head -n 1 | sed -E 's/.*Swift version ([0-9]+\.[0-9]+(\.[0-9]+)?).*/\1/')"
      SWIFT_MAJ="$(echo "$SWIFT_VER" | cut -d. -f1)"
      SWIFT_MIN="$(echo "$SWIFT_VER" | cut -d. -f2)"
      if [[ -n "$SWIFT_VER" ]] && ver_gte "$SWIFT_MAJ" "$SWIFT_MIN" 5 9; then
        ok "Swift $SWIFT_VER (Xcode Command Line Tools at $(xcode-select -p))"
        HAS_SWIFT=true
      else
        if [[ "$MAC_APP_MODE" == "yes" ]]; then
          fail "Swift ${SWIFT_VER:-unknown} found, but Anvil.app requires Swift >= 5.9"
          MISSING_REQUIRED=1
        else
          warn "Swift ${SWIFT_VER:-unknown} found, but Anvil.app requires Swift >= 5.9"
          MISSING_MAC_RECOMMENDED=1
        fi
        hint "Update Xcode Command Line Tools:  softwareupdate --install -a"
        hint "Or reinstall CLT:                 sudo rm -rf /Library/Developer/CommandLineTools && xcode-select --install"
        QUICK_FIX_STEPS+=("Update Xcode CLT (Swift >= 5.9): softwareupdate --install -a")
      fi
    fi
  else
    if [[ "$MAC_APP_MODE" == "yes" ]]; then
      fail "Xcode Command Line Tools not installed (required for --mac-app, Swift 5.9+, git, and Rust linker)"
      MISSING_REQUIRED=1
    else
      warn "Xcode Command Line Tools not installed (needed to build native macOS Anvil.app & Rust native core)"
      MISSING_MAC_RECOMMENDED=1
    fi
    hint "Install Xcode CLT (lightweight, ~700 MB — full Xcode not required):  xcode-select --install"
    hint "Wait for the macOS installer window to finish, then re-run:          ./setup.sh"
    hint "(Or install full Xcode from the App Store, then run: sudo xcodebuild -license accept)"
    QUICK_FIX_STEPS+=("Install Xcode Command Line Tools: xcode-select --install")
  fi

  # git check (avoid calling Apple's /usr/bin/git shim when CLT isn't installed)
  GIT_BIN="$(command -v git 2>/dev/null || true)"
  if [[ -n "$GIT_BIN" ]] && { [[ "$HAS_XCODE_CLT" == "true" ]] || [[ "$GIT_BIN" != "/usr/bin/git" ]]; }; then
    GIT_VER="$(git --version 2>/dev/null | awk '{print $3}')"
    ok "git $GIT_VER"
  else
    warn "git not installed yet (included automatically with 'xcode-select --install')"
    if [[ "$PKG_MGR" == "brew" ]]; then
      hint "Or install via Homebrew:  brew install git"
    fi
  fi
else
  # Linux git & clipboard checks
  if command -v git >/dev/null 2>&1; then
    GIT_VER="$(git --version 2>/dev/null | awk '{print $3}')"
    ok "git $GIT_VER"
  else
    warn "git not found (optional — needed for branch status & /diff)"
    hint "Install git: $(pkg_hint "git" "git" "git" "git")"
  fi

  if command -v wl-copy >/dev/null 2>&1 || command -v xclip >/dev/null 2>&1 || command -v xsel >/dev/null 2>&1; then
    ok "Clipboard utility available (/copy ready)"
  else
    warn "No clipboard CLI found (optional — needed for /copy command)"
    hint "Install xclip or wl-clipboard: $(pkg_hint "xclip" "xclip" "xclip" "xclip")"
  fi
fi

# 5. Optional: ripgrep (helpful if Rust native core isn't built)
if command -v rg >/dev/null 2>&1; then
  RG_VER="$(rg --version 2>/dev/null | head -n 1 | awk '{print $2}')"
  ok "ripgrep $RG_VER"
else
  if [[ "$HAS_CARGO" == "false" ]]; then
    warn "ripgrep (rg) not found (optional — speeds up grep in JS fallback mode)"
    hint "Install ripgrep: $(pkg_hint "ripgrep" "ripgrep" "ripgrep" "ripgrep")"
  fi
fi

# 6. Informative check: LLM provider availability (cloud env keys or local Ollama/LM Studio)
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
  echo -e "${C_RED}${C_BOLD}Missing or outdated required prerequisite(s).${C_RESET}"
  if (( ${#QUICK_FIX_STEPS[@]} > 0 )); then
    echo ""
    echo -e "${C_BOLD}Quick-fix steps for your machine:${C_RESET}"
    i=1
    for step in "${QUICK_FIX_STEPS[@]}"; do
      printf "  ${C_CYAN}%d.${C_RESET} %s\n" "$i" "$step"
      ((i++))
    done
  fi
  echo ""
  echo -e "After installing/upgrading, open a new terminal (or reload your shell) and re-run ${C_BOLD}./setup.sh${C_RESET}."
  exit 1
fi

if [[ "$CHECK_ONLY" == "true" ]]; then
  echo -e "${C_GREEN}✅ All required prerequisites satisfied!${C_RESET}"
  if (( ${#QUICK_FIX_STEPS[@]} > 0 )); then
    echo ""
    echo -e "${C_YELLOW}${C_BOLD}Optional recommended installs (for Rust native core & macOS Anvil.app):${C_RESET}"
    i=1
    for step in "${QUICK_FIX_STEPS[@]}"; do
      printf "  ${C_CYAN}%d.${C_RESET} %s\n" "$i" "$step"
      ((i++))
    done
  fi
  echo ""
  echo -e "Run ${C_BOLD}./setup.sh${C_RESET} to install or update Anvil."
  exit 0
fi

# --- Decide macOS App Installation Upfront (so builds can run unattended) ---
if [[ "$OS_NAME" == "Darwin" ]] && [[ -x "$SCRIPT_DIR/apps/AnvilMac/build-app.sh" ]]; then
  if [[ "$MAC_APP_MODE" == "yes" ]]; then
    INSTALL_MAC_APP=true
  elif [[ "$MAC_APP_MODE" == "no" ]]; then
    INSTALL_MAC_APP=false
  else
    # auto mode: update seamlessly if already installed; otherwise prompt [Y/n] when interactive
    if [[ -d "/Applications/Anvil.app" ]]; then
      INSTALL_MAC_APP=true
      echo -e "${C_DIM}Existing /Applications/Anvil.app detected — will update in place (use --no-mac-app to skip).${C_RESET}"
      echo ""
    elif [[ "$MACOS_OK_FOR_APP" == "true" ]] && [[ "$HAS_SWIFT" == "true" ]]; then
      if [[ "$AUTO_YES" == "true" ]]; then
        INSTALL_MAC_APP=true
      elif [[ -t 0 && -t 1 ]]; then
        printf "${C_BOLD}Install native macOS desktop app (/Applications/Anvil.app)?${C_RESET} [Y/n] "
        read -r REPLY || REPLY=""
        case "$REPLY" in
          ""|[Yy]|[Yy][Ee][Ss]) INSTALL_MAC_APP=true ;;
          *) INSTALL_MAC_APP=false ;;
        esac
        echo ""
      fi
    elif [[ "$MACOS_OK_FOR_APP" == "true" ]] && [[ "$HAS_XCODE_CLT" == "false" ]]; then
      echo -e "${C_YELLOW}Note:${C_RESET} Skipping native macOS Anvil.app for now because Xcode Command Line Tools are not installed."
      hint "Run 'xcode-select --install', wait for it to finish, then re-run './setup.sh' to install /Applications/Anvil.app."
      echo ""
    fi
  fi
fi

# --- Installation / In-Place Update Steps ---

TOTAL_STEPS=5
echo -e "${C_BOLD}1/${TOTAL_STEPS} Installing/updating Node.js dependencies (including devDependencies)...${C_RESET}"
npm install --include=dev

echo ""
echo -e "${C_BOLD}2/${TOTAL_STEPS} Building TypeScript...${C_RESET}"
npm run build

echo ""
if [[ "$SKIP_NATIVE" == "true" ]]; then
  echo -e "${C_BOLD}3/${TOTAL_STEPS} Skipping Rust native build (--skip-native — using JS fallback).${C_RESET}"
elif [[ "$HAS_CARGO" == "true" ]]; then
  if [[ "$OS_NAME" == "Darwin" ]] && [[ "$HAS_XCODE_CLT" == "false" ]]; then
    warn "3/${TOTAL_STEPS} Skipping Rust native build: macOS requires Xcode Command Line Tools ('cc' linker)."
    hint "Install with 'xcode-select --install' and re-run './setup.sh' to enable the Rust native core."
  else
    echo -e "${C_BOLD}3/${TOTAL_STEPS} Building/updating Rust native core (anvil-core)...${C_RESET}"
    if ! npm run build:native; then
      warn "Initial Cargo build failed — refreshing Cargo.lock for your local Cargo version and retrying..."
      rm -f native/anvil-core/Cargo.lock
      if ! npm run build:native; then
        warn "Rust native build failed (your Rust toolchain may be older than required by a crate)."
        hint "Try running 'rustup update' and then 'npm run build:native'."
        hint "Continuing in pure-JS fallback mode — Anvil CLI/TUI will still work!"
      fi
    fi
  fi
else
  echo -e "${C_BOLD}3/${TOTAL_STEPS} Skipping Rust native build (Cargo not installed — using JS fallback).${C_RESET}"
  hint "Install Rust anytime: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \"\$HOME/.cargo/env\""
fi

echo ""
CLI_TARGET="$SCRIPT_DIR/dist/cli.js"
DETECTED_NODE_BIN="$(command -v node)"

if [[ "$DEV_MODE" == "true" ]]; then
  echo -e "${C_BOLD}4/${TOTAL_STEPS} Developer mode (--dev): linking directly to checkout ($SCRIPT_DIR)...${C_RESET}"
  if [[ "$LINK_GLOBAL" == "true" ]]; then
    if npm link; then
      NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin"
      if command -v anvil >/dev/null 2>&1; then
        ok "'anvil' CLI linked at $(command -v anvil)"
      else
        warn "'anvil' was linked into $NPM_GLOBAL_BIN, which is not currently in your PATH."
        hint "Add to ~/.zshrc (or ~/.bashrc): export PATH=\"$NPM_GLOBAL_BIN:\$PATH\""
      fi
    else
      warn "Could not link 'anvil' globally (permissions?)."
      hint "Run 'sudo npm link' or invoke directly via: node $SCRIPT_DIR/dist/cli.js"
    fi
  else
    echo -e "  ${C_DIM}Skipping global link (--no-link).${C_RESET}"
  fi
else
  echo -e "${C_BOLD}4/${TOTAL_STEPS} Installing self-contained Anvil runtime into $INSTALL_ROOT...${C_RESET}"
  mkdir -p "$(dirname "$INSTALL_ROOT")"
  STAGE_DIR="${INSTALL_ROOT}.new.$$"
  rm -rf "$STAGE_DIR"
  mkdir -p "$STAGE_DIR"

  cp -RP "$SCRIPT_DIR/dist" "$STAGE_DIR/dist"
  cp "$SCRIPT_DIR/package.json" "$STAGE_DIR/package.json"
  if [[ -f "$SCRIPT_DIR/package-lock.json" ]]; then
    cp "$SCRIPT_DIR/package-lock.json" "$STAGE_DIR/package-lock.json"
  fi
  cp -RP "$SCRIPT_DIR/node_modules" "$STAGE_DIR/node_modules"

  NATIVE_BIN="$SCRIPT_DIR/native/anvil-core/target/release/anvil-core"
  if [[ -x "$NATIVE_BIN" ]]; then
    mkdir -p "$STAGE_DIR/bin"
    cp "$NATIVE_BIN" "$STAGE_DIR/bin/anvil-core"
    chmod +x "$STAGE_DIR/bin/anvil-core"
    ok "Bundled Rust native core -> $INSTALL_ROOT/bin/anvil-core"
  fi

  rm -rf "$INSTALL_ROOT"
  mv "$STAGE_DIR" "$INSTALL_ROOT"
  CLI_TARGET="$INSTALL_ROOT/dist/cli.js"
  ok "Installed standalone runtime -> $INSTALL_ROOT"

  if [[ "$LINK_GLOBAL" == "true" ]]; then
    mkdir -p "$LOCAL_BIN_DIR"
    SHIM_PATH="$LOCAL_BIN_DIR/anvil"
    cat > "$SHIM_PATH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN="\$(command -v node || true)"
if [[ -z "\$NODE_BIN" ]]; then
  for candidate in "$DETECTED_NODE_BIN" /opt/homebrew/bin/node /usr/local/bin/node "\$HOME/.nvm/current/bin/node"; do
    if [[ -x "\$candidate" ]]; then
      NODE_BIN="\$candidate"
      break
    fi
  done
fi
if [[ -z "\$NODE_BIN" ]]; then
  echo "anvil: node (>= 20) not found on PATH" >&2
  exit 127
fi
exec "\$NODE_BIN" "$INSTALL_ROOT/dist/cli.js" "\$@"
EOF
    chmod +x "$SHIM_PATH"
    ok "Installed CLI command -> $SHIM_PATH"

    # Also symlink into npm's global bin directory if it is user-writable (e.g. /opt/homebrew/bin)
    # so 'anvil' is immediately on PATH on macOS/Linux without needing to edit ~/.zshrc.
    NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin"
    if [[ -n "$NPM_GLOBAL_BIN" && "$NPM_GLOBAL_BIN" != "$LOCAL_BIN_DIR" && -d "$NPM_GLOBAL_BIN" && -w "$NPM_GLOBAL_BIN" ]]; then
      ln -sf "$SHIM_PATH" "$NPM_GLOBAL_BIN/anvil"
      ok "Linked on PATH -> $NPM_GLOBAL_BIN/anvil"
    fi

    if command -v anvil >/dev/null 2>&1; then
      ok "'anvil' is available on PATH ($(command -v anvil))"
    else
      warn "'$LOCAL_BIN_DIR' is not yet in your PATH."
      hint "Add this line to ~/.zshrc (or ~/.bashrc), then restart your terminal:"
      hint "export PATH=\"\$HOME/.local/bin:\$PATH\""
    fi
  else
    echo -e "  ${C_DIM}Skipping CLI shim (--no-link). Invoke via: node $CLI_TARGET${C_RESET}"
  fi
fi

echo ""
if [[ "$OS_NAME" == "Darwin" ]] && [[ -x "$SCRIPT_DIR/apps/AnvilMac/build-app.sh" ]]; then
  if [[ "$INSTALL_MAC_APP" == "true" ]]; then
    if [[ "$MACOS_OK_FOR_APP" == "true" ]] && [[ "$HAS_SWIFT" == "true" ]]; then
      if [[ -d "/Applications/Anvil.app" ]]; then
        echo -e "${C_BOLD}5/${TOTAL_STEPS} Building & updating native macOS app (/Applications/Anvil.app) in place...${C_RESET}"
      else
        echo -e "${C_BOLD}5/${TOTAL_STEPS} Building & installing native macOS app (/Applications/Anvil.app)...${C_RESET}"
      fi
      BUILD_APP_ARGS=(--install --cli-script "$CLI_TARGET")
      if [[ "$AUTO_YES" == "true" ]]; then
        BUILD_APP_ARGS+=(--yes)
      fi
      "$SCRIPT_DIR/apps/AnvilMac/build-app.sh" "${BUILD_APP_ARGS[@]}"
    else
      warn "5/${TOTAL_STEPS} Cannot build native Anvil.app (requires macOS 14+ and Xcode Command Line Tools)."
      hint "Install Xcode CLT with: xcode-select --install — then re-run ./setup.sh --mac-app"
    fi
  elif [[ "$MAC_APP_MODE" == "no" ]]; then
    echo -e "${C_BOLD}5/${TOTAL_STEPS} Skipping macOS app step (--no-mac-app).${C_RESET}"
  else
    echo -e "${C_BOLD}5/${TOTAL_STEPS} Skipping macOS app.${C_RESET} Run './setup.sh --mac-app' anytime to build & install /Applications/Anvil.app."
  fi
else
  echo -e "${C_BOLD}5/${TOTAL_STEPS} Skipping macOS app step (macOS only).${C_RESET}"
fi

echo ""
echo -e "${C_BOLD}Verification:${C_RESET}"
node "$CLI_TARGET" --version
node "$CLI_TARGET" native
echo ""
echo -e "${C_GREEN}${C_BOLD}✅ Anvil v0.4.0 is ready!${C_RESET}"
if [[ "$DEV_MODE" == "true" ]]; then
  echo -e "${C_DIM}   Installed in developer mode linked to: $SCRIPT_DIR${C_RESET}"
else
  echo -e "${C_DIM}   Installed runtime: $INSTALL_ROOT${C_RESET}"
  echo -e "${C_DIM}   You can safely delete this source folder ($SCRIPT_DIR) now — Anvil runs independently.${C_RESET}"
  echo -e "${C_DIM}   To uninstall later, run: ./setup.sh --uninstall (or rm -rf \"$INSTALL_ROOT\" \"$LOCAL_BIN_DIR/anvil\" /Applications/Anvil.app)${C_RESET}"
fi
echo -e "${C_DIM}   Configs (~/.config/anvil) and sessions (~/.local/share/anvil/sessions) were preserved.${C_RESET}"
