#!/usr/bin/env bash
# Builds the Allo web app (packages/frontend, pure Bloom) into packages/frontend/.bloom/dist/web and checks the result:
#
#   deploy/web/build.sh
#
# BLOOM_CMD is the compiler: `bloom` by default. `--release` builds the production page, which reads https://api.allo.you.
# The engine's wasm must be built first (packages/engine/scripts/build-wasm.sh): the build bundles it as a chunk of its own that
# loads only when the chats open, never with the first page.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[ -s "$root/packages/engine/bloom/bindings/AlloEngineWeb/web/allo_engine_wasm.js" ] || {
  echo "build.sh: the engine's wasm is not built (packages/engine/scripts/build-wasm.sh)" >&2
  exit 1
}
cd "$root/packages/frontend"
# shellcheck disable=SC2086 # BLOOM_CMD is a command line, split on purpose.
${BLOOM_CMD:-bloom} build web --renderer dom --release

dist="$root/packages/frontend/.bloom/dist/web"
for file in index.html entry.js bloom.css .well-known/assetlinks.json; do
  [ -f "$dist/$file" ] || { echo "build.sh: $dist/$file was not written" >&2; exit 1; }
done
worker="$root/packages/frontend/.bloom/dist/web-worker/index.js"
[ -f "$worker" ] || { echo "build.sh: $worker was not written" >&2; exit 1; }
grep -a -q 'https://api.allo.you' "$dist"/*.js || { echo "build.sh: the page does not read https://api.allo.you" >&2; exit 1; }
# The Worker asks Allo's API for each page (bloom.json's `web.documents`: the channels' pages, the home, robots.txt, the sitemap).
grep -q 'https://api.allo.you' "$worker" || { echo "build.sh: the Worker does not ask https://api.allo.you for the pages" >&2; exit 1; }
[ ! -f "$dist/robots.txt" ] || { echo "build.sh: a robots.txt in the build would hide the API's" >&2; exit 1; }
# The engine runs in a worker of its own (`@worker extern module`): its script holds it, and no script of the page does (AlloSDK's
# README, rule 5).
grep -l -a -F '__wbg_alloengine_free' "$dist"/worker-*.js >/dev/null || { echo "build.sh: no worker script holds the engine" >&2; exit 1; }
if grep -l -a -F '__wbg_alloengine_free' "$dist"/entry.js "$dist"/chunk-*.js >/dev/null 2>&1; then
  echo "build.sh: the engine is in a script of the page, not only in its worker" >&2
  exit 1
fi
if grep -a -q -E 'react-dom|react-native|react/jsx|jsx-runtime|__REACT_' "$dist"/*.js; then
  echo "build.sh: the bundle names React" >&2
  exit 1
fi
echo "build.sh: $(find "$dist" -type f | wc -l | tr -d ' ') files, $(du -sh "$dist" | cut -f1), in $dist"
