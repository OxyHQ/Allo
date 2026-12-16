//! `allo-engine`: Allo's end-to-end encryption engine in Rust, on OpenMLS (ADR 0003).
//!
//! [`engine::Engine`] is the MLS engine of one instance; [`api::Session`] puts it behind one JSON
//! request/reply function, which each platform reaches through its own thin binding:
//! - the web: `wasm` (wasm-bindgen, `AlloEngine.handle`), built by `packages/engine/scripts/build-wasm.sh`;
//! - Android: `android` (JNI, `so.oxy.allo.engine.AlloEngineNative`), a `.so` per ABI;
//! - iOS and any C host: `capi` (`allo_engine_*`, header `include/allo_engine.h`), a static library.

pub mod api;
pub mod directory;
pub mod engine;
pub mod file;
pub mod handles;
pub mod kt;
pub mod kt_log;
pub mod messaging;

#[cfg(any(feature = "capi", target_os = "ios"))]
pub mod capi;

#[cfg(all(target_arch = "wasm32", feature = "wasm"))]
pub mod wasm;

#[cfg(target_os = "android")]
pub mod android;
