ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -x "$ROOT/.local/cargo/bin/cargo" ]]; then
  export CARGO_HOME="$ROOT/.local/cargo" RUSTUP_HOME="$ROOT/.local/rustup"
  export PATH="$CARGO_HOME/bin:$PATH"
fi
export PATH="$ROOT/node_modules/.bin:$PATH"
