#!/usr/bin/env bash
set -euo pipefail

# Build, ad-hoc codesign, verify, and upload the BOBuddy Beta macOS Apple Silicon DMG.
# Run on Mac173Index (macOS arm64) from the t3code-upstream checkout on branch `bobuddy`.

REPO_DIR="${1:-$HOME/t3code-upstream}"
OUT_DIR="${OUT_DIR:-$HOME/t3code-mac-dist}"
DMG_NAME="${DMG_NAME:-BOBuddy-Beta-macOS-arm64.dmg}"
ECS_HOST="${ECS_HOST:-ecs}"
ECS_DOWNLOADS_DIR="/clouddream/containerized/t3-companion/data/downloads"

cd "$REPO_DIR"
git fetch --all --prune || true
git checkout bobuddy

export VITE_HOSTED_APP_URL="https://bobuddy.t3.bobmcmxciv.xin"
export VITE_COMPANION_ORIGIN="https://bobuddy.t3.bobmcmxciv.xin"
export T3CODE_WEB_SOURCEMAP="0"
export CSC_IDENTITY_AUTO_DISCOVERY="false"

pnpm install --frozen-lockfile
pnpm --filter @t3tools/web run build
pnpm --filter @t3tools/desktop exec electron-builder --mac dmg --arm64

BUILT_DMG="$(find apps/desktop/release apps/desktop/dist -maxdepth 3 -name '*.dmg' -print0 2>/dev/null | xargs -0 ls -t | head -n 1)"
if [[ -z "$BUILT_DMG" || ! -f "$BUILT_DMG" ]]; then
  echo "ERROR: No built .dmg found under apps/desktop/release or apps/desktop/dist" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
cp -f "$BUILT_DMG" "$OUT_DIR/$DMG_NAME"

# Mount and verify codesign integrity inside the DMG
MOUNT_DIR="$(mktemp -d /tmp/bobuddy-dmg-verify.XXXXXX)"
trap 'hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || true; rm -rf "$MOUNT_DIR"' EXIT
hdiutil attach "$OUT_DIR/$DMG_NAME" -mountpoint "$MOUNT_DIR" -nobrowse -readonly -quiet
APP_BUNDLE="$(find "$MOUNT_DIR" -maxdepth 1 -name '*.app' | head -n 1)"
if [[ -n "$APP_BUNDLE" ]]; then
  codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"
fi
hdiutil detach "$MOUNT_DIR" -quiet

SHA256="$(shasum -a 256 "$OUT_DIR/$DMG_NAME" | awk '{print $1}')"
echo "DMG_READY=$OUT_DIR/$DMG_NAME"
echo "DMG_SHA256=$SHA256"

if [[ "${SKIP_UPLOAD:-0}" != "1" ]]; then
  scp "$OUT_DIR/$DMG_NAME" "${ECS_HOST}:${ECS_DOWNLOADS_DIR}/${DMG_NAME}.tmp"
  ssh "$ECS_HOST" "mv -f '${ECS_DOWNLOADS_DIR}/${DMG_NAME}.tmp' '${ECS_DOWNLOADS_DIR}/${DMG_NAME}' && chmod 640 '${ECS_DOWNLOADS_DIR}/${DMG_NAME}' && ls -lh '${ECS_DOWNLOADS_DIR}/${DMG_NAME}'"
  echo "DMG_PUBLISHED=https://t3.bobmcmxciv.xin/_portal/downloads/${DMG_NAME}"
fi
