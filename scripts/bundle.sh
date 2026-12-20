#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$ROOT"
umask 077
if [[ -L .local || -L .local/build.lock ]]; then
  echo '缓存路径包含符号链接，已停止。' >&2
  exit 1
fi
mkdir -p .local
exec /usr/bin/lockf -kt 0 .local/build.lock node scripts/bundle.mjs "$@"
