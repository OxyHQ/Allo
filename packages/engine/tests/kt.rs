//! The engine verifies what `allo-kt` publishes, under one log only: its epochs' signatures, lookups and histories at an
//! epoch it trusts, and an append-only proof before it trusts a newer epoch. A forged root, a split view, another
//! account's proof, a forged audit and another log are refused.
mod common;

use allo_engine::api::Session;
use allo_kt::{device_list_value, DeviceEntry, Kt};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use common::{audit_answer, call, ok, use_log};
use serde_json::{json, Value};

fn dev(id: &str) -> DeviceEntry {
    DeviceEntry {
        instance_id: id.into(),
        application_id: "app-allo".into(),
        platform: "android".into(),
        signing_public_key: "s".into(),
        transfer_public_key: "t".into(),
    }
}

fn signed(at: &allo_kt::SignedEpoch) -> Value {
    json!({ "epoch": at.epoch, "rootHash": B64.encode(&at.root_hash), "signature": B64.encode(&at.signature) })
}

async fn epoch_answer(kt: &Kt) -> Value {
    let mut v = signed(&kt.head().await.unwrap());
    v["op"] = json!("ktTrustEpoch");
    v["vrfPublicKey"] = json!(B64.encode(kt.vrf_public_key().await.unwrap()));
    v["signingPublicKey"] = json!(B64.encode(kt.signing_public_key()));
    v
}

async fn proof_answer(kt: &Kt, op: &str, account: &str) -> Value {
    let (proof, at) = if op == "ktAcceptLookup" {
        kt.lookup(account).await.unwrap()
    } else {
        kt.history(account).await.unwrap()
    };
    let mut v = signed(&at);
    v["op"] = json!(op);
    v["account"] = json!(account);
    v["proof"] = json!(B64.encode(proof));
    v
}

#[tokio::test]
async fn only_allos_compiled_log_is_trusted() {
    // A fresh engine trusts the log compiled from `kt-log.json`: a server's own log, keys and all, is refused from the
    // very first answer (this is what a device does before any test names its log).
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    let mut s = Session::new();
    let refused = call(&mut s, epoch_answer(&kt).await);
    assert_eq!(refused["error"]["code"], "decrypt");
    assert!(refused["error"]["message"].as_str().unwrap().contains("not Allo's"));
    assert_eq!(
        call(&mut s, proof_answer(&kt, "ktAcceptLookup", "alice").await)["error"]["code"],
        "decrypt"
    );

    // Once a test names its log, another one cannot take its place.
    use_log(&kt, &mut s).await;
    ok(&mut s, epoch_answer(&kt).await);
    let other = Kt::new(&[5; 32], &[6; 32]).await.unwrap();
    let swap = json!({
        "op": "ktUseLog",
        "vrfPublicKey": B64.encode(other.vrf_public_key().await.unwrap()),
        "signingPublicKey": B64.encode(other.signing_public_key()),
    });
    assert_eq!(call(&mut s, swap)["error"]["code"], "decrypt");
    assert_eq!(call(&mut s, epoch_answer(&other).await)["error"]["code"], "decrypt");
}

#[tokio::test]
async fn lookups_and_histories_verify_at_a_trusted_epoch() {
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1"), dev("a2")]))])
        .await
        .unwrap();
    let mut s = Session::new();
    use_log(&kt, &mut s).await;
    assert_eq!(ok(&mut s, epoch_answer(&kt).await), json!(2));

    let lookup = proof_answer(&kt, "ktAcceptLookup", "alice").await;
    let list = ok(&mut s, lookup.clone());
    assert_eq!(list["list"]["version"], 2);
    assert_eq!(list["list"]["devices"][1]["id"], "a2");
    let mut other = lookup.clone();
    other["account"] = json!("bob");
    assert_eq!(call(&mut s, other)["error"]["code"], "decrypt");
    let mut forged = lookup.clone();
    forged["rootHash"] = json!(B64.encode([0u8; 32]));
    assert_eq!(call(&mut s, forged)["error"]["code"], "decrypt");

    // Self-monitoring: every version of the list, newest first, agreeing with the list held.
    let history = ok(&mut s, proof_answer(&kt, "ktAcceptHistory", "alice").await);
    let versions = history.as_array().unwrap();
    assert_eq!(versions.len(), 2);
    assert_eq!(versions[0]["version"], 2);
    assert_eq!(versions[1]["devices"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_newer_epoch_is_trusted_only_through_an_audit() {
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    let mut s = Session::new();
    use_log(&kt, &mut s).await;
    assert_eq!(ok(&mut s, epoch_answer(&kt).await), json!(1));

    // A hidden device: added, then removed, two epochs later.
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1"), dev("ghost")]))])
        .await
        .unwrap();
    kt.publish(vec![("bob".into(), device_list_value(&[dev("b1")]))])
        .await
        .unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();

    // Epoch 4 is past the trusted 1: no lookup, history or epoch at it is taken before the audit.
    let behind = call(&mut s, epoch_answer(&kt).await);
    assert_eq!(behind["error"]["code"], "kt_behind");
    assert_eq!(
        (behind["error"]["head"].clone(), behind["error"]["wanted"].clone()),
        (json!(1), json!(4))
    );
    assert_eq!(
        call(&mut s, proof_answer(&kt, "ktAcceptLookup", "bob").await)["error"]["code"],
        "kt_behind"
    );

    // A forged audit: a root swapped in the chain, a gap, a chain that does not start at the head.
    let answer = audit_answer(&kt, 1, 4).await;
    let mut swapped = answer.clone();
    swapped["op"] = json!("ktAudit");
    swapped["epochs"][2]["rootHash"] = answer["epochs"][1]["rootHash"].clone();
    assert_eq!(call(&mut s, swapped)["error"]["code"], "decrypt");
    let mut gap = answer.clone();
    gap["op"] = json!("ktAudit");
    gap["epochs"].as_array_mut().unwrap().remove(2);
    assert_eq!(call(&mut s, gap)["error"]["code"], "decrypt");
    let mut late = audit_answer(&kt, 2, 4).await;
    late["op"] = json!("ktAudit");
    assert_eq!(call(&mut s, late)["error"]["code"], "decrypt");
    let mut wrong_proof = answer.clone();
    wrong_proof["op"] = json!("ktAudit");
    wrong_proof["proof"] = audit_answer(&kt, 2, 3).await["proof"].clone();
    assert_eq!(call(&mut s, wrong_proof)["error"]["code"], "decrypt");

    // The real one moves the head to 4.
    let mut audit = answer;
    audit["op"] = json!("ktAudit");
    assert_eq!(ok(&mut s, audit), json!(4));
    assert_eq!(ok(&mut s, epoch_answer(&kt).await), json!(4));
    ok(&mut s, proof_answer(&kt, "ktAcceptLookup", "bob").await);

    // The device that came and went still shows in Alice's history.
    let history = ok(&mut s, proof_answer(&kt, "ktAcceptHistory", "alice").await);
    let ever: Vec<String> = history
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|v| {
            v["devices"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d["id"].as_str().unwrap().to_string())
        })
        .collect();
    assert!(ever.contains(&"ghost".to_string()));
}

#[tokio::test]
async fn two_roots_for_one_epoch_are_a_split_view() {
    // The same log key signing two different trees (a server showing each person its own): same epoch, other root.
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    let fork = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    fork.publish(vec![("alice".into(), device_list_value(&[dev("a1"), dev("spy")]))])
        .await
        .unwrap();
    let mut s = Session::new();
    use_log(&kt, &mut s).await;
    ok(&mut s, epoch_answer(&kt).await);
    let split = call(&mut s, epoch_answer(&fork).await);
    assert_eq!(split["error"]["code"], "decrypt");
    assert!(split["error"]["message"].as_str().unwrap().contains("split view"));
    assert_eq!(
        call(&mut s, proof_answer(&fork, "ktAcceptLookup", "alice").await)["error"]["code"],
        "decrypt"
    );
}

#[tokio::test]
async fn the_trusted_head_survives_the_saved_state() {
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    let mut s = Session::new();
    ok(
        &mut s,
        json!({ "op": "createIdentity", "accountId": "alice", "instanceId": "a1" }),
    );
    use_log(&kt, &mut s).await;
    ok(&mut s, epoch_answer(&kt).await);
    let key = B64.encode([1u8; 32]);
    let sealed = ok(&mut s, json!({ "op": "exportSealed", "storageKey": key }));
    let mut back = Session::new();
    ok(
        &mut back,
        json!({ "op": "restoreSealed", "storageKey": key, "sealed": sealed }),
    );
    // Still on the test's log, still at its head: a newer epoch needs the audit.
    kt.publish(vec![("bob".into(), device_list_value(&[dev("b1")]))])
        .await
        .unwrap();
    assert_eq!(call(&mut back, epoch_answer(&kt).await)["error"]["code"], "kt_behind");
}
