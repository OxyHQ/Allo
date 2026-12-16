//! The C ABI, for iOS (Swift over a static library) and any C host. Strings are UTF-8 and
//! NUL-terminated; every string the engine returns is freed with `allo_engine_string_free`.
//! Header: `include/allo_engine.h`.

use std::ffi::{c_char, CStr, CString};

use crate::api::Session;

fn out(text: String) -> *mut c_char {
    CString::new(text)
        .map(CString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// A new engine with no identity. Free it with `allo_engine_free`.
#[no_mangle]
pub extern "C" fn allo_engine_new() -> *mut Session {
    Box::into_raw(Box::new(Session::new()))
}

/// An engine from a state in the clear (base64; only a test build exports one), or null when it does not decode.
///
/// # Safety
/// `state_base64` is a valid NUL-terminated string.
#[no_mangle]
pub unsafe extern "C" fn allo_engine_from_state(state_base64: *const c_char) -> *mut Session {
    use base64::Engine as _;
    if state_base64.is_null() {
        return std::ptr::null_mut();
    }
    let Ok(text) = CStr::from_ptr(state_base64).to_str() else {
        return std::ptr::null_mut();
    };
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(text) else {
        return std::ptr::null_mut();
    };
    match Session::from_state(&bytes) {
        Ok(session) => Box::into_raw(Box::new(session)),
        Err(_) => std::ptr::null_mut(),
    }
}

/// One JSON request, one JSON reply (see `api.rs`). Free the reply with `allo_engine_string_free`.
///
/// # Safety
/// `engine` came from `allo_engine_new`/`allo_engine_from_state` and is not freed; `request` is a
/// valid NUL-terminated string. One call at a time per engine.
#[no_mangle]
pub unsafe extern "C" fn allo_engine_handle(engine: *mut Session, request: *const c_char) -> *mut c_char {
    if engine.is_null() || request.is_null() {
        return std::ptr::null_mut();
    }
    let session = &mut *engine;
    let request = CStr::from_ptr(request).to_string_lossy();
    out(session.handle(&request))
}

/// Frees a string the engine returned.
///
/// # Safety
/// `text` came from `allo_engine_handle` and is freed once.
#[no_mangle]
pub unsafe extern "C" fn allo_engine_string_free(text: *mut c_char) {
    if !text.is_null() {
        drop(CString::from_raw(text));
    }
}

/// Frees an engine.
///
/// # Safety
/// `engine` came from `allo_engine_new`/`allo_engine_from_state` and is freed once.
#[no_mangle]
pub unsafe extern "C" fn allo_engine_free(engine: *mut Session) {
    if !engine.is_null() {
        drop(Box::from_raw(engine));
    }
}
