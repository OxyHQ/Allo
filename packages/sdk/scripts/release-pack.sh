#!/usr/bin/env bash
# Oxy's npm-release.yml calls release:pack only for a version being shipped.
# Keep Rust and the React build out of workspace installs and server-only builds.
set -euo pipefail
destination="${1:?Expected a tarball output directory}"
mkdir -p "$destination"
destination="$(cd "$destination" && pwd)"
cd "$(dirname "$0")/.."

bun run build:react
export RUSTUP_TOOLCHAIN=1.100.1
if ! rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown; then
  rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --target wasm32-unknown-unknown
fi
../engine/scripts/build-wasm.sh
bun ../frontend/scripts/build-worker.ts --sdk
bun pm pack --ignore-scripts --quiet --destination "$destination"

# The worker is an asset, deliberately absent from the JS export map.
# Oxy checks the entry points. Verify the packed asset and checksum as well.
for file in allo-engine.js allo-engine.js.sha256; do
  tar -xzOf "$destination"/*.tgz "package/dist/worker/$file" | cmp - "dist/worker/$file"
done
