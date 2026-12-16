#!/usr/bin/env bash
# The engine for iOS: the static library for devices (aarch64-apple-ios) and the simulator
# (aarch64-apple-ios-sim), with the C header, as `ios-libs/AlloEngine.xcframework`, copied into the Bloom
# native module (bloom/modules/AlloEngine/ios/, which `bloom build ios` links). Neither is committed.
# Runs on macOS with Xcode (CI's macos runner); never on the owner's Mac.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
target="${CARGO_TARGET_DIR:-$here/target}"
cd "$here"
for triple in aarch64-apple-ios aarch64-apple-ios-sim; do
  cargo rustc --lib --release --target "$triple" --features capi --crate-type staticlib
  # An app's engine trusts only Allo's Key Transparency log: a build that can take another (`test-log`) never ships.
  if grep -qE 'ktUseLog|exportState' "$target/$triple/release/liballo_engine.a"; then
    echo "liballo_engine.a ($triple) is a test build (another Key Transparency log, or its state in the clear): refusing it" >&2
    exit 1
  fi
done
rm -rf ios-libs && mkdir -p ios-libs
xcodebuild -create-xcframework \
  -library "$target/aarch64-apple-ios/release/liballo_engine.a" -headers include \
  -library "$target/aarch64-apple-ios-sim/release/liballo_engine.a" -headers include \
  -output ios-libs/AlloEngine.xcframework
rm -rf bloom/modules/AlloEngine/ios/AlloEngine.xcframework
cp -R ios-libs/AlloEngine.xcframework bloom/modules/AlloEngine/ios/
for triple in aarch64-apple-ios aarch64-apple-ios-sim; do
  echo "$triple liballo_engine.a: $(wc -c < "$target/$triple/release/liballo_engine.a" | tr -d ' ') bytes (static, before the app's link strips it)"
done
