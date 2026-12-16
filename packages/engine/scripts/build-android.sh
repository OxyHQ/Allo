#!/usr/bin/env bash
# The engine for Android: `liballo_engine.so` per ABI (arm64-v8a, armeabi-v7a, x86_64) into
# `android-libs/<abi>/` and into the Bloom native module's `jniLibs` (bloom/modules/AlloEngine/android/
# jniLibs/<abi>/, which `bloom build android` packs into the app), with the NDK's clang as linker, its symbol table kept.
# Neither is committed. `--bench` also builds the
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
# 16 KB pages (Android 15+ devices, required by Google Play): every LOAD segment aligned to 16 KB, or
# the system shows "Android App Compatibility" over the app.
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C link-arg=-Wl,-z,max-page-size=16384"
# The library keeps its symbol table (the release profile strips it, for the wasm): the app's Android build strips what the APK
# carries and puts the symbols in the app bundle, where Play reads them to symbolicate a native crash (Bloom's
# `debugSymbolLevel = "SYMBOL_TABLE"`). No debug info: the symbol table is what Play needs.
export CARGO_PROFILE_RELEASE_STRIP=false
cd "$here"
for pair in aarch64-linux-android:arm64-v8a armv7-linux-androideabi:armeabi-v7a x86_64-linux-android:x86_64; do
  triple="${pair%%:*}"; abi="${pair##*:}"
  cargo rustc --lib --release --target "$triple" --crate-type cdylib
  # An app's engine trusts only Allo's Key Transparency log: a build that can take another (`test-log`) never ships.
  if grep -qE 'ktUseLog|exportState' "$target/$triple/release/liballo_engine.so"; then
    echo "liballo_engine.so ($abi) is a test build (another Key Transparency log, or its state in the clear): refusing it" >&2
    exit 1
  fi
  mkdir -p "android-libs/$abi" "bloom/modules/AlloEngine/android/jniLibs/$abi"
  cp "$target/$triple/release/liballo_engine.so" "android-libs/$abi/"
  cp "$target/$triple/release/liballo_engine.so" "bloom/modules/AlloEngine/android/jniLibs/$abi/"
  # What the APK carries: the library stripped as the app's Android build strips it (AGP's `llvm-strip --strip-unneeded`), its
  # symbol table in the bundle instead. ADR 0003's budget (3 MB per ABI) is that size; the kept symbol table is not shipped.
  "$bin/llvm-strip" --strip-unneeded -o "android-libs/$abi/liballo_engine.shipped.so" "android-libs/$abi/liballo_engine.so"
  raw=$(wc -c < "android-libs/$abi/liballo_engine.so" | tr -d ' ')
  shipped=$(wc -c < "android-libs/$abi/liballo_engine.shipped.so" | tr -d ' ')
  gz=$(gzip -9 -c "android-libs/$abi/liballo_engine.shipped.so" | wc -c | tr -d ' ')
  echo "$abi liballo_engine.so: $shipped bytes in the APK ($raw with its symbol table; $gz gzip -9, about what the APK's deflate stores)"
done
if [[ "${1:-}" == "--bench" ]]; then
  cargo build --release --target aarch64-linux-android --features capi --bin allo-engine-bench
  cp "$target/aarch64-linux-android/release/allo-engine-bench" android-libs/
  echo "bench: android-libs/allo-engine-bench"
fi
