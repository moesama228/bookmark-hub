#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
unset BOOKMARK_TEST_PORT
npm run build
cd apps/desktop
tauri build --bundles app --ci -- --locked
cd "$ROOT"
version=$(node -p 'require("./package.json").version')
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
release="release/$version"
mkdir -p "$release" .local
app="$release/Bookmark Hub.app"
if [[ -d "$app" ]]; then
  previous="$(mktemp -d "$ROOT/.local/previous.XXXXXXXX")"
  mv "$app" "$previous/"
fi
ditto "target/release/bundle/macos/Bookmark Hub.app" "$app"
test -f "$app/Contents/Resources/connector/manifest.json"
diff -qr apps/extension/.output-v4/chrome-mv3 "$app/Contents/Resources/connector"
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --sequesterRsrc --keepParent "$app" "$release/Bookmark Hub.zip"

(cd "$release" && shasum -a 256 "Bookmark Hub.zip" > "Bookmark Hub.zip.sha256")
