//! The engine verifies what `allo-kt` publishes: the epoch signature, a lookup and a history; a forged root,
//! another account's proof and a wrong log key are refused.
use allo_engine::api::Session;
use allo_kt::{device_list_value, DeviceEntry, Kt};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

fn call(s: &mut Session, req: Value) -> Value {
    serde_json::from_str(&s.handle(&req.to_string())).unwrap()
}

#[tokio::test]
async fn the_engine_verifies_the_directory() {
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    let dev = |id: &str| DeviceEntry {
        instance_id: id.into(),
        application_id: "app-allo".into(),
        platform: "android".into(),
        signing_public_key: "s".into(),
        transfer_public_key: "t".into(),
    };
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1")]))])
        .await
        .unwrap();
    kt.publish(vec![("alice".into(), device_list_value(&[dev("a1"), dev("a2")]))])
        .await
        .unwrap();
    let vrf = B64.encode(kt.vrf_public_key().await.unwrap());
    let log = B64.encode(kt.signing_public_key());
    let mut s = Session::new();

    let (proof, at) = kt.lookup("alice").await.unwrap();
    let epoch = json!({
        "op": "ktVerifyEpoch", "signingPublicKey": log, "epoch": at.epoch,
        "rootHash": B64.encode(&at.root_hash), "signature": B64.encode(&at.signature),
    });
    assert_eq!(call(&mut s, epoch.clone())["ok"], json!(true));
    let mut wrong_key = epoch.clone();
    wrong_key["signingPublicKey"] = json!(B64.encode([5u8; 32]));
    assert_eq!(call(&mut s, wrong_key)["error"]["code"], "decrypt");

    let lookup = json!({
        "op": "ktVerifyLookup", "vrfPublicKey": vrf, "epoch": at.epoch,
        "rootHash": B64.encode(&at.root_hash), "account": "alice", "proof": B64.encode(&proof),
    });
    let ok = call(&mut s, lookup.clone());
    assert_eq!(ok["ok"]["version"], 2);
    assert_eq!(ok["ok"]["devices"].as_array().unwrap().len(), 2);
    assert_eq!(ok["ok"]["devices"][1]["id"], "a2");
    let mut other = lookup.clone();
    other["account"] = json!("bob");
    assert_eq!(call(&mut s, other)["error"]["code"], "decrypt");
    let mut forged = lookup;
    forged["rootHash"] = json!(B64.encode([0u8; 32]));
    assert_eq!(call(&mut s, forged)["error"]["code"], "decrypt");

    let (proof, at) = kt.history("alice").await.unwrap();
    let history = call(
        &mut s,
        json!({
            "op": "ktVerifyHistory", "vrfPublicKey": vrf, "epoch": at.epoch,
            "rootHash": B64.encode(&at.root_hash), "account": "alice", "proof": B64.encode(&proof),
        }),
    );
    let versions = history["ok"].as_array().unwrap();
    assert_eq!(versions.len(), 2);
}
