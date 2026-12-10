#!/usr/bin/env bash
# The engine for Android: `liballo_engine.so` per ABI (arm64-v8a, armeabi-v7a, x86_64) into
# `android-libs/<abi>/` (not committed), with the NDK's clang as linker. `--bench` also builds the
# device bench (`allo-engine-bench`) for arm64-v8a. Needs ANDROID_NDK_HOME (or the SDK's ndk/<ver>)
# and the three Rust targets.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
target="${CARGO_TARGET_DIR:-$here/target}"
ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
[[ -n "$ndk" && -d "$ndk" ]] || { echo "set ANDROID_NDK_HOME to an NDK (r26 or later)"; exit 1; }
host="$(ls "$ndk/toolchains/llvm/prebuilt" | head -n1)"
bin="$ndk/toolchains/llvm/prebuilt/$host/bin"
api=26
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$bin/aarch64-linux-android$api-clang"
export CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_LINKER="$bin/armv7a-linux-androideabi$api-clang"
export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$bin/x86_64-linux-android$api-clang"
export CC_aarch64_linux_android="$bin/aarch64-linux-android$api-clang"
export CC_armv7_linux_androideabi="$bin/armv7a-linux-androideabi$api-clang"
export CC_x86_64_linux_android="$bin/x86_64-linux-android$api-clang"
export AR="$bin/llvm-ar"
cd "$here"
for pair in aarch64-linux-android:arm64-v8a armv7-linux-androideabi:armeabi-v7a x86_64-linux-android:x86_64; do
  triple="${pair%%:*}"; abi="${pair##*:}"
  cargo rustc --lib --release --target "$triple" --crate-type cdylib
  mkdir -p "android-libs/$abi"
  cp "$target/$triple/release/liballo_engine.so" "android-libs/$abi/"
  raw=$(wc -c < "android-libs/$abi/liballo_engine.so" | tr -d ' ')
  gz=$(gzip -9 -c "android-libs/$abi/liballo_engine.so" | wc -c | tr -d ' ')
  echo "$abi liballo_engine.so: $raw bytes ($gz gzip -9, about what the APK's deflate stores)"
done
if [[ "${1:-}" == "--bench" ]]; then
  cargo build --release --target aarch64-linux-android --features capi --bin allo-engine-bench
  cp "$target/aarch64-linux-android/release/allo-engine-bench" android-libs/
  echo "bench: android-libs/allo-engine-bench"
fi
