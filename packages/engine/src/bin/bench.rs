//! `allo-engine-bench`: the phase-0 numbers on a device (ADR 0003, 2.3). The same scenario as
//! `interop/bench.ts` runs in a browser engine: a 1:1 group, 100 messages each way, the state saved
//! and reopened, then a 20-member group made by one commit. Run on Android with
//! `adb push … /data/local/tmp && adb shell /data/local/tmp/allo-engine-bench`.

use std::time::Instant;

use allo_engine::engine::{Engine, Processed};

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

fn main() {
    let g = b"bench-group";
    let body = vec![b'x'; 120];

    let t = Instant::now();
    let mut alice = Engine::new();
    alice.create_identity("alice", "a1", None).unwrap();
    let mut bob = Engine::new();
    bob.create_identity("bob", "b1", None).unwrap();
    println!("identities: {:.1} ms", ms(t));

    let t = Instant::now();
    let kps = bob.key_packages(100).unwrap();
    println!("100 key packages: {:.1} ms ({} bytes each)", ms(t), kps[0].wire.len());

    let t = Instant::now();
    alice.create_group(g).unwrap();
    let out = alice.commit(g, &[kps[0].wire.clone()], &[]).unwrap();
    alice.merge_pending(g).unwrap();
    bob.join_welcome(out.welcome.as_ref().unwrap()).unwrap();
    println!("1:1 group (create, add, Welcome join): {:.1} ms", ms(t));

    let t = Instant::now();
    let cts: Vec<Vec<u8>> = (0..100).map(|_| alice.encrypt(g, &body).unwrap()).collect();
    println!("encrypt 100: {:.1} ms ({} bytes each)", ms(t), cts[0].len());

    let state = bob.export_state();
    let t = Instant::now();
    let mut reopened = Engine::import_state(&state).unwrap();
    let opened = ms(t);
    for ct in &cts {
        match reopened.process(g, ct, None).unwrap() {
            Processed::Application { .. } => {}
            other => panic!("{other:?}"),
        }
    }
    println!(
        "open state ({} bytes) + decrypt 100: {:.1} ms (open {:.1} ms)",
        state.len(),
        ms(t),
        opened
    );

    let t = Instant::now();
    let mut members: Vec<Engine> = (0..19)
        .map(|i| {
            let mut e = Engine::new();
            e.create_identity("m", &format!("i{i}"), None).unwrap();
            e
        })
        .collect();
    let wires: Vec<Vec<u8>> = members
        .iter_mut()
        .map(|e| e.key_packages(1).unwrap().remove(0).wire)
        .collect();
    let made = ms(t);
    let t = Instant::now();
    alice.create_group(b"big").unwrap();
    let out = alice.commit(b"big", &wires, &[]).unwrap();
    alice.merge_pending(b"big").unwrap();
    let commit_ms = ms(t);
    let t = Instant::now();
    members[0].join_welcome(out.welcome.as_ref().unwrap()).unwrap();
    println!(
        "20-member group: commit adding 19 {:.1} ms, one Welcome join {:.1} ms (19 identities {:.1} ms)",
        commit_ms,
        ms(t),
        made
    );
}
