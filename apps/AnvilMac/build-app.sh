#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: build-app.sh must be run on macOS (detected $(uname -s))."
  exit 1
fi

INSTALL_TO_APPS=false
CUSTOM_CLI_SCRIPT=""
AUTO_YES=false
NO_RELAUNCH=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --install) INSTALL_TO_APPS=true; shift ;;
    --cli-script) CUSTOM_CLI_SCRIPT="${2:-}"; shift 2 ;;
    --yes|-y) AUTO_YES=true; shift ;;
    --no-relaunch) NO_RELAUNCH=true; shift ;;
    *) shift ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "⚒ Building AnvilMac (SwiftUI release binary)..."
swift build -c release

APP_DIR="$SCRIPT_DIR/build/Anvil.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cp "$SCRIPT_DIR/.build/release/AnvilMac" "$APP_DIR/Contents/MacOS/AnvilMac"
chmod +x "$APP_DIR/Contents/MacOS/AnvilMac"

# Build native multi-resolution macOS AppIcon.icns from Resources/AppIcon.png
ICON_SRC="$SCRIPT_DIR/Resources/AppIcon.png"
if [[ -f "$ICON_SRC" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  echo "Generating multi-resolution AppIcon.icns..."
  ICONSET_DIR="$SCRIPT_DIR/build/AppIcon.iconset"
  rm -rf "$ICONSET_DIR"
  mkdir -p "$ICONSET_DIR"
  sips -z 16 16     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16.png"      >/dev/null
  sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16@2x.png"   >/dev/null
  sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32.png"      >/dev/null
  sips -z 64 64     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32@2x.png"   >/dev/null
  sips -z 128 128   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128.png"    >/dev/null
  sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
  sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256.png"    >/dev/null
  sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
  sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512.png"    >/dev/null
  cp "$ICON_SRC"                      "$ICONSET_DIR/icon_512x512@2x.png"
  iconutil -c icns "$ICONSET_DIR" -o "$APP_DIR/Contents/Resources/AppIcon.icns"
  rm -rf "$ICONSET_DIR"
fi

ANVIL_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$(command -v node || true)"
INSTALLED_CLI="${ANVIL_INSTALL_DIR:-$HOME/.local/share/anvil/runtime}/dist/cli.js"
if [[ -n "$CUSTOM_CLI_SCRIPT" ]]; then
  CLI_SCRIPT="$CUSTOM_CLI_SCRIPT"
elif [[ -f "$INSTALLED_CLI" ]]; then
  CLI_SCRIPT="$INSTALLED_CLI"
else
  CLI_SCRIPT="$ANVIL_ROOT/dist/cli.js"
fi

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Anvil</string>
  <key>CFBundleDisplayName</key>
  <string>Anvil</string>
  <key>CFBundleIdentifier</key>
  <string>dev.anvil.mac</string>
  <key>CFBundleVersion</key>
  <string>0.4.0</string>
  <key>CFBundleShortVersionString</key>
  <string>0.4.0</string>
  <key>CFBundleExecutable</key>
  <string>AnvilMac</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>AnvilNodePath</key>
  <string>${NODE_BIN}</string>
  <key>AnvilCliScript</key>
  <string>${CLI_SCRIPT}</string>
</dict>
</plist>
EOF

echo "✅ Built native macOS bundle: $APP_DIR"

if [[ "$INSTALL_TO_APPS" == "true" ]]; then
  WAS_RUNNING=false
  SHOULD_RELAUNCH=false

  quit_running_anvil() {
    echo "Closing running Anvil.app gracefully..."
    osascript -e 'tell application "Anvil" to quit' >/dev/null 2>&1 || true
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
      if ! pgrep -x "AnvilMac" >/dev/null 2>&1; then
        return 0
      fi
      sleep 0.5
    done
    if pgrep -x "AnvilMac" >/dev/null 2>&1; then
      echo "Anvil.app did not exit in time; forcing quit..."
      pkill -x "AnvilMac" || true
      sleep 1
    fi
  }

  if pgrep -x "AnvilMac" >/dev/null 2>&1; then
    WAS_RUNNING=true
    if [[ "$AUTO_YES" == "true" || ! -t 0 ]]; then
      quit_running_anvil
      if [[ "$NO_RELAUNCH" != "true" ]]; then
        SHOULD_RELAUNCH=true
      fi
    else
      echo ""
      echo "⚠️  Anvil.app is currently running. To apply the update cleanly:"
      echo "  [1] Quit Anvil, install update, and relaunch automatically (recommended)"
      echo "  [2] Quit Anvil and install update (do not relaunch)"
      echo "  [3] Wait — I will close Anvil manually first"
      echo "  [4] Cancel macOS app update"
      read -r -p "Choose [1-4] (default: 1): " choice
      case "${choice:-1}" in
        1)
          quit_running_anvil
          SHOULD_RELAUNCH=true
          ;;
        2)
          quit_running_anvil
          SHOULD_RELAUNCH=false
          ;;
        3)
          echo "Waiting for Anvil.app to close… (press Ctrl+C to cancel)"
          while pgrep -x "AnvilMac" >/dev/null 2>&1; do
            sleep 0.5
          done
          echo "Anvil.app closed — continuing update..."
          read -r -p "Launch updated Anvil.app automatically after install? [Y/n] " relaunch_ans
          if [[ ! "${relaunch_ans:-y}" =~ ^[Nn]$ ]]; then
            SHOULD_RELAUNCH=true
          fi
          ;;
        4)
          echo "Skipped replacing /Applications/Anvil.app."
          echo "Built bundle is still available at: $APP_DIR"
          exit 0
          ;;
        *)
          quit_running_anvil
          SHOULD_RELAUNCH=true
          ;;
      esac
    fi
  fi

  TARGET_APP="/Applications/Anvil.app"
  STAGING_APP="/Applications/.Anvil.app.new"
  rm -rf "$STAGING_APP"
  cp -R "$APP_DIR" "$STAGING_APP"
  rm -rf "$TARGET_APP"
  mv "$STAGING_APP" "$TARGET_APP"
  # Touch bundle so macOS Finder/Dock refreshes the icon cache immediately
  touch "$TARGET_APP"
  echo "✅ Updated $TARGET_APP in place!"

  if [[ "$SHOULD_RELAUNCH" == "true" && "$NO_RELAUNCH" != "true" ]]; then
    echo "🚀 Launching updated Anvil.app..."
    open "$TARGET_APP"
  elif [[ "$WAS_RUNNING" == "false" && "$AUTO_YES" == "false" && "$NO_RELAUNCH" != "true" && -t 0 ]]; then
    read -r -p "Launch updated Anvil.app now? [Y/n] " launch_ans
    if [[ ! "${launch_ans:-y}" =~ ^[Nn]$ ]]; then
      open "$TARGET_APP"
    else
      echo "Launch anytime with: open $TARGET_APP"
    fi
  else
    echo "Launch with: open $TARGET_APP"
  fi
else
  echo "Launch with: open \"$APP_DIR\""
  echo "Or install/update /Applications in place: ./build-app.sh --install"
fi
