//! The web binding: one class, `AlloEngine`, whose `handle` is [`crate::api::Session::handle`].
//! The `.wasm` and its glue are made by `scripts/build-wasm.sh` (wasm-bindgen through the `xtask`
//! crate, so nothing is installed globally) and run in a dedicated Worker in the app (ADR 0003, 2.3).

use wasm_bindgen::prelude::*;

use crate::api::Session;

#[wasm_bindgen]
pub struct AlloEngine {
    session: Session,
}

#[wasm_bindgen]
impl AlloEngine {
    /// A new engine with no identity.
    #[wasm_bindgen(constructor)]
    pub fn new() -> AlloEngine {
        AlloEngine {
            session: Session::new(),
        }
    }

    /// An engine from a state in the clear (base64; only a test build exports one).
    #[wasm_bindgen(js_name = fromState)]
    pub fn from_state(state_base64: &str) -> Result<AlloEngine, JsError> {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(state_base64)
            .map_err(|_| JsError::new("the state is not base64"))?;
        let session = Session::from_state(&bytes).map_err(|e| JsError::new(&e.to_string()))?;
        Ok(AlloEngine { session })
    }

    /// One JSON request, one JSON reply (see `api.rs`).
    pub fn handle(&mut self, request: &str) -> String {
        self.session.handle(request)
    }
}

impl Default for AlloEngine {
    fn default() -> Self {
        Self::new()
    }
}
