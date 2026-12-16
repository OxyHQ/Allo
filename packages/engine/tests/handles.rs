//! Engines behind handles (Android's binding): a freed, doubly freed or unknown handle answers "no engine", never freed
//! memory, and freeing a handle while a call runs on it lets that call finish.
use std::sync::{Arc, Barrier};
use std::thread;

use allo_engine::api::Session;
use allo_engine::handles;
use serde_json::Value;

fn code(reply: &str) -> String {
    let v: Value = serde_json::from_str(reply).unwrap();
    v["error"]["code"].as_str().unwrap_or("ok").to_string()
}

#[test]
fn a_freed_or_unknown_handle_is_no_engine() {
    let id = handles::keep(Session::new());
    assert_ne!(id, 0);
    assert_eq!(code(&handles::handle(id, r#"{"op":"identity"}"#)), "ok");
    assert!(handles::free(id));
    assert_eq!(handles::handle(id, r#"{"op":"identity"}"#), handles::NO_ENGINE);
    assert!(!handles::free(id), "a second free finds nothing");
    assert_eq!(handles::handle(0, r#"{"op":"identity"}"#), handles::NO_ENGINE);
    assert_eq!(handles::handle(u64::MAX, r#"{"op":"identity"}"#), handles::NO_ENGINE);
    // Handles are never reused: a new engine never answers to an old handle.
    let next = handles::keep(Session::new());
    assert_ne!(next, id);
    handles::free(next);
}

#[test]
fn freeing_while_calls_run_finishes_them_and_then_answers_no_engine() {
    for _ in 0..20 {
        let id = handles::keep(Session::new());
        let start = Arc::new(Barrier::new(5));
        let callers: Vec<_> = (0..4)
            .map(|_| {
                let start = start.clone();
                thread::spawn(move || {
                    start.wait();
                    let mut outcomes = vec![];
                    for _ in 0..200 {
                        let reply = handles::handle(id, r#"{"op":"keyPackages","count":1}"#);
                        outcomes.push(reply == handles::NO_ENGINE);
                    }
                    outcomes
                })
            })
            .collect();
        start.wait();
        handles::free(id);
        for caller in callers {
            let outcomes = caller.join().expect("a call on a freed handle never crashes");
            // Once a call saw the engine gone, every later one does too.
            if let Some(first) = outcomes.iter().position(|gone| *gone) {
                assert!(outcomes[first..].iter().all(|gone| *gone));
            }
        }
        assert_eq!(handles::handle(id, r#"{"op":"identity"}"#), handles::NO_ENGINE);
    }
}
