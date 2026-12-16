//! Engines behind numeric handles, for a binding that hands its host a number (Android's JNI, `android.rs`). The host
//! never holds a pointer: a handle that was freed, freed twice or never made answers "no engine" instead of touching
//! freed memory, and a call in flight keeps its engine alive until it returns even if the host frees the handle
//! meanwhile. Calls to one engine run one at a time.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use crate::api::Session;

/// The reply to a call on a handle that names no engine.
pub const NO_ENGINE: &str = r#"{"error":{"code":"invalid_state","message":"no engine"}}"#;

type Engines = HashMap<u64, Arc<Mutex<Session>>>;

static ENGINES: OnceLock<Mutex<Engines>> = OnceLock::new();
/// Handles are never reused, so a stale one cannot reach a newer engine.
static NEXT: AtomicU64 = AtomicU64::new(1);

fn locked<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn engines() -> MutexGuard<'static, Engines> {
    locked(ENGINES.get_or_init(Default::default))
}

/// Keeps `session` and answers its handle (never 0).
pub fn keep(session: Session) -> u64 {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    engines().insert(id, Arc::new(Mutex::new(session)));
    id
}

/// One JSON request to the engine behind `id`, or [`NO_ENGINE`].
pub fn handle(id: u64, request: &str) -> String {
    let Some(engine) = engines().get(&id).cloned() else {
        return NO_ENGINE.to_string();
    };
    let mut session = locked(&engine);
    session.handle(request)
}

/// Lets go of the engine behind `id`: false when there was none. A call already running finishes on it first.
pub fn free(id: u64) -> bool {
    engines().remove(&id).is_some()
}
