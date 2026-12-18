#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
export BOOKMARK_TEST_PORT="${BOOKMARK_TEST_PORT:-17439}"
if [[ "${1:-}" == --release ]]; then
  cargo build --locked --release -p hub --features test-host --bin test-host
else
  cargo build --locked -p hub --features test-host --bin test-host
  node scripts/browser-icons.mjs
  vite build apps/desktop --mode test --outDir dist-test
fi
wxt build apps/extension -b chrome
