//! The engine against itself: the scenarios of `@allo/core`'s crypto tests that the skeleton covers
//! (Welcome join, both directions, external join with admission, resync, epoch gating, pending
//! commits, state export). The cross-engine run with `@allo/core` is `interop/interop.test.ts`.

use allo_engine::engine::{Admission, Engine, EngineError, Processed};

fn engine(account: &str, instance: &str) -> Engine {
    let mut e = Engine::new();
    e.create_identity(account, instance, None).unwrap();
    e
}

fn admission_for(engines: &[&Engine]) -> Admission {
    let mut a = Admission::default();
    for e in engines {
        let i = e.identity().unwrap();
        a.trusted
            .entry(i.account_id)
            .or_default()
            .push((i.instance_id, i.signing_public_key));
    }
    a
}

const G: &[u8] = b"group-1";

/// Alice creates the group and adds Bob by key package and Welcome.
fn pair() -> (Engine, Engine) {
    let mut alice = engine("alice", "a1");
    let mut bob = engine("bob", "b1");
    alice.create_group(G).unwrap();
    let kp = bob.key_packages(1).unwrap().remove(0);
    let out = alice.commit(G, std::slice::from_ref(&kp.wire), &[]).unwrap();
    assert_eq!(out.epoch, 0);
    assert_eq!(alice.merge_pending(G).unwrap(), 1);
    let welcome = out.welcome.unwrap();
    assert_eq!(bob.welcome_refs(&welcome).unwrap(), vec![kp.key_package_ref]);
    assert_eq!(bob.join_welcome(&welcome).unwrap(), G);
    (alice, bob)
}

fn open(e: &mut Engine, ct: &[u8]) -> Vec<u8> {
    match e.process(G, ct, None).unwrap() {
        Processed::Application { plaintext, .. } => plaintext,
        other => panic!("expected an application message, got {other:?}"),
    }
}

#[test]
fn welcome_join_and_both_directions() {
    let (mut alice, mut bob) = pair();
    assert_eq!(bob.epoch(G).unwrap(), 1);
    let ct = alice.encrypt(G, b"hello bob").unwrap();
    assert_eq!(open(&mut bob, &ct), b"hello bob");
    let ct = bob.encrypt(G, b"hello alice").unwrap();
    match alice.process(G, &ct, None).unwrap() {
        Processed::Application { plaintext, sender, .. } => {
            assert_eq!(plaintext, b"hello alice");
            let sender = sender.unwrap();
            assert_eq!((sender.account_id.as_str(), sender.instance_id.as_str()), ("bob", "b1"));
        }
        other => panic!("{other:?}"),
    }
    let members = alice.members(G).unwrap();
    assert_eq!(members.len(), 2);
    // Padding: a short message is at least one padding block.
    assert!(ct.len() >= 256);
}

#[test]
fn a_future_epoch_is_held_and_the_state_untouched() {
    let (mut alice, mut bob) = pair();
    let carol_kp = engine("carol", "c1").key_packages(1).unwrap().remove(0);
    let out = alice.commit(G, &[carol_kp.wire], &[]).unwrap();
    alice.merge_pending(G).unwrap();
    let ct = alice.encrypt(G, b"epoch 2").unwrap();
    assert_eq!(
        bob.process(G, &ct, None),
        Err(EngineError::FutureEpoch { message: 2, state: 1 })
    );
    assert_eq!(bob.epoch(G).unwrap(), 1);
    assert!(matches!(
        bob.process(G, &out.commit, None).unwrap(),
        Processed::Commit {
            epoch: 1,
            removed_self: false
        }
    ));
    assert_eq!(open(&mut bob, &ct), b"epoch 2");
    // The commit again is stale now.
    assert_eq!(
        bob.process(G, &out.commit, None),
        Err(EngineError::StaleEpoch { message: 1, state: 2 })
    );
}

#[test]
fn a_pending_commit_is_cleared_when_refused() {
    let (mut alice, _bob) = pair();
    let kp = engine("carol", "c1").key_packages(1).unwrap().remove(0);
    alice.commit(G, &[kp.wire], &[]).unwrap();
    alice.clear_pending(G).unwrap();
    assert_eq!(alice.epoch(G).unwrap(), 1);
    assert_eq!(alice.members(G).unwrap().len(), 2);
}

#[test]
fn external_join_admitted_and_refused() {
    let (mut alice, mut bob) = pair();
    let mut bob2 = engine("bob", "b2");
    let info = alice.group_info(G).unwrap();
    let (gid, join) = bob2.join_external(&info, false).unwrap();
    assert_eq!(gid, G);
    assert_eq!(join.epoch, 1);

    // Nobody admits a joiner without a policy, nor one outside the chain.
    assert!(matches!(
        alice.process(G, &join.commit, None),
        Err(EngineError::JoinRefused(_))
    ));
    let wrong = admission_for(&[&bob]);
    assert!(matches!(
        alice.process(G, &join.commit, Some(&wrong)),
        Err(EngineError::JoinRefused(_))
    ));
    assert_eq!(alice.epoch(G).unwrap(), 1);

    let ok = admission_for(&[&bob, &bob2]);
    assert!(matches!(
        alice.process(G, &join.commit, Some(&ok)).unwrap(),
        Processed::Commit {
            removed_self: false,
            ..
        }
    ));
    assert!(matches!(
        bob.process(G, &join.commit, Some(&ok)).unwrap(),
        Processed::Commit { .. }
    ));
    assert_eq!(bob2.merge_pending(G).unwrap(), 2);
    let ct = bob2.encrypt(G, b"from my second device").unwrap();
    assert_eq!(open(&mut alice, &ct), b"from my second device");
    assert_eq!(open(&mut bob, &ct), b"from my second device");
    // The joiner's GroupInfo describes the epoch it created.
    let info2 = bob2.group_info(G).unwrap();
    assert_eq!(join.group_info, info2);
}

#[test]
fn resync_replaces_the_former_leaf_and_reports_removed_self() {
    let (mut alice, mut bob) = pair();
    let info = alice.group_info(G).unwrap();

    // The same instance (same signing key) that lost its group state.
    let mut bob_again = Engine::import_state(&bob.export_state()).unwrap();
    bob_again.delete_group(G).unwrap();
    // A plain join of an instance already in the tree is refused before anything is sent.
    assert!(matches!(
        bob_again.join_external(&info, false),
        Err(EngineError::InvalidState(_))
    ));
    // And a resync of an instance with no leaf.
    assert!(matches!(
        engine("bob", "b9").join_external(&info, true),
        Err(EngineError::InvalidState(_))
    ));

    let (_, join) = bob_again.join_external(&info, true).unwrap();
    let ok = admission_for(&[&bob]);
    assert!(matches!(
        alice.process(G, &join.commit, Some(&ok)).unwrap(),
        Processed::Commit {
            removed_self: false,
            ..
        }
    ));
    match bob.process(G, &join.commit, Some(&ok)).unwrap() {
        Processed::Commit { removed_self, .. } => assert!(removed_self),
        other => panic!("{other:?}"),
    }
    bob_again.merge_pending(G).unwrap();
    let members = alice.members(G).unwrap();
    assert_eq!(members.len(), 2);
    assert_eq!(members.iter().filter(|m| m.instance_id == "b1").count(), 1);
    let ct = bob_again.encrypt(G, b"back").unwrap();
    assert_eq!(open(&mut alice, &ct), b"back");
}

#[test]
fn a_leaf_of_this_instance_under_another_key_is_never_replaced() {
    let (alice, _bob) = pair();
    // Another engine claiming bob's instance id with a different key: no member would admit a commit
    // replacing bob's leaf, so the engine does not build one.
    let mut impostor = engine("bob", "b1");
    let info = alice.group_info(G).unwrap();
    assert!(matches!(
        impostor.join_external(&info, false),
        Err(EngineError::InvalidState(_))
    ));
    assert!(matches!(
        impostor.join_external(&info, true),
        Err(EngineError::InvalidState(_))
    ));
}

#[test]
fn a_refused_external_join_drops_its_group() {
    let (alice, _bob) = pair();
    let mut bob2 = engine("bob", "b2");
    let info = alice.group_info(G).unwrap();
    bob2.join_external(&info, false).unwrap();
    // Pending joins survive a restart.
    let mut bob2 = Engine::import_state(&bob2.export_state()).unwrap();
    bob2.clear_pending(G).unwrap();
    assert!(bob2.group_ids().is_empty());
    // And it can join again.
    bob2.join_external(&info, false).unwrap();
    assert_eq!(bob2.merge_pending(G).unwrap(), 2);
}

#[test]
fn state_round_trips() {
    let (mut alice, bob) = pair();
    let saved = bob.export_state();
    let mut bob = Engine::import_state(&saved).unwrap();
    assert_eq!(bob.epoch(G).unwrap(), 1);
    let ct = alice.encrypt(G, b"after restart").unwrap();
    assert_eq!(open(&mut bob, &ct), b"after restart");
    assert!(Engine::import_state(b"nope").is_err());
}

#[test]
fn removing_a_member_ends_its_reading() {
    let (mut alice, mut bob) = pair();
    let bob_leaf = bob.own_leaf_index(G).unwrap();
    let out = alice.commit(G, &[], &[bob_leaf]).unwrap();
    alice.merge_pending(G).unwrap();
    match bob.process(G, &out.commit, None).unwrap() {
        Processed::Commit { removed_self, .. } => assert!(removed_self),
        other => panic!("{other:?}"),
    }
    assert!(!bob.is_active(G).unwrap());
    let ct = alice.encrypt(G, b"not for bob").unwrap();
    assert!(bob.process(G, &ct, None).is_err());
}
