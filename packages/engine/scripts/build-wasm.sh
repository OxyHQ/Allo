#!/usr/bin/env bash
# The engine for the web: the `.wasm` (release, size-optimised) and its wasm-bindgen glue in `pkg/`
# (not committed). Needs the `wasm32-unknown-unknown` target; wasm-bindgen runs as the `xtask`
# crate, pinned to the engine's version, so no tool is installed globally.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
target="${CARGO_TARGET_DIR:-$here/target}"
cd "$here"
cargo build --lib --release --target wasm32-unknown-unknown --features wasm
cargo run --quiet --release -p xtask -- bindgen "$target/wasm32-unknown-unknown/release/allo_engine.wasm" "$here/pkg"
raw=$(wc -c < "$here/pkg/allo_engine_bg.wasm" | tr -d ' ')
gz=$(gzip -9 -c "$here/pkg/allo_engine_bg.wasm" | wc -c | tr -d ' ')
echo "allo_engine_bg.wasm: $raw bytes, $gz gzip -9"
