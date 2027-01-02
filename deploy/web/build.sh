#!/usr/bin/env bash
# Run packages/engine/scripts/build-wasm.sh first, without any test flags.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root/packages/frontend"
export CI=1 EXPO_NO_TELEMETRY=1
bun run worker
# Keep these optimizations scoped to the web bundle. The app manifest marks
# startup side effects so Metro preserves the static schema configuration.
EXPO_UNSTABLE_METRO_OPTIMIZE_GRAPH=1 EXPO_UNSTABLE_TREE_SHAKING=1 \
  bunx expo export --platform web --max-workers "${EXPO_WORKERS:-2}" --output-dir dist
bun scripts/prepare-web.ts
for file in index.html trusted.js allo-engine.js call-encryption.worker.js .well-known/assetlinks.json manifest.json; do
  test -s "dist/$file" || { echo "Missing web output: $file" >&2; exit 1; }
done
test ! -f dist/robots.txt && test ! -f dist/sitemap.xml
grep -qF 'you.allo.app' dist/.well-known/assetlinks.json
grep -qF 'https://api.allo.you' dist/_expo/static/js/web/*.js
grep -qF '__wbg_alloengine_free' dist/allo-engine.js
if grep -qF '__wbg_alloengine_free' dist/_expo/static/js/web/*.js; then
  echo "Engine present in a page script" >&2
  exit 1
fi
if grep -qE 'ktUseLog|exportState' dist/allo-engine.js; then
  echo "Refusing to release a test engine" >&2
  exit 1
fi
echo "Allo Web $(du -sh dist | cut -f1)"
