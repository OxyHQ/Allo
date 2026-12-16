//! What every end-to-end test of the JSON boundary shares: a device made as a host makes it, a real `allo-kt` publishing
//! and proving device lists, and events shaped as the sync stream delivers them.
#![allow(dead_code)]

use allo_engine::api::Session;
use allo_kt::{device_list_value, DeviceEntry, Kt};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

pub fn call(s: &mut Session, req: Value) -> Value {
    serde_json::from_str(&s.handle(&req.to_string())).unwrap()
}

pub fn ok(s: &mut Session, req: Value) -> Value {
    let reply = call(s, req.clone());
    assert!(reply.get("error").is_none(), "{req} -> {reply}");
    reply["ok"].clone()
}

pub struct Device {
    pub session: Session,
    pub account: String,
    pub id: String,
    pub sign: String,
    pub transfer: String,
    pub app: String,
}

/// A device: keys first (`prepareDevice`), then the id the server gives, then its identity.
pub fn device(account: &str, id: &str, app: &str) -> Device {
    let mut session = Session::new();
    let keys = ok(&mut session, json!({ "op": "prepareDevice" }));
    // Asking again before the server answers gives the same keys.
    assert_eq!(ok(&mut session, json!({ "op": "prepareDevice" })), keys);
    let made = ok(
        &mut session,
        json!({ "op": "createIdentity", "accountId": account, "instanceId": id }),
    );
    assert_eq!(made["signingPublicKey"], keys["signingPublicKey"]);
    assert_eq!(made["transferPublicKey"], keys["transferPublicKey"]);
    Device {
        session,
        account: account.into(),
        id: id.into(),
        sign: keys["signingPublicKey"].as_str().unwrap().into(),
        transfer: keys["transferPublicKey"].as_str().unwrap().into(),
        app: app.into(),
    }
}

pub fn entry(d: &Device) -> DeviceEntry {
    DeviceEntry {
        instance_id: d.id.clone(),
        application_id: d.app.clone(),
        platform: "android".into(),
        signing_public_key: d.sign.clone(),
        transfer_public_key: d.transfer.clone(),
    }
}

pub async fn publish(kt: &Kt, account: &str, devices: &[&Device]) {
    let entries: Vec<DeviceEntry> = devices.iter().map(|d| entry(d)).collect();
    kt.publish(vec![(account.into(), device_list_value(&entries))])
        .await
        .unwrap();
}

/// The test's own log in place of Allo's (`ktUseLog`, test builds only).
pub async fn use_log(kt: &Kt, s: &mut Session) {
    ok(
        s,
        json!({
            "op": "ktUseLog",
            "vrfPublicKey": B64.encode(kt.vrf_public_key().await.unwrap()),
            "signingPublicKey": B64.encode(kt.signing_public_key()),
        }),
    );
}

/// What `GET /v1/kt/audit?from&to` answers: the append-only proof and every signed root it chains.
pub async fn audit_answer(kt: &Kt, from: u64, to: u64) -> Value {
    let proof = kt.audit(from, to).await.unwrap();
    let epochs: Vec<Value> = kt
        .signed_epochs(from, to)
        .iter()
        .map(|e| json!({ "epoch": e.epoch, "rootHash": B64.encode(&e.root_hash), "signature": B64.encode(&e.signature) }))
        .collect();
    json!({ "proof": B64.encode(proof), "epochs": epochs })
}

/// `req`, after auditing up to the epoch it needs when the device answers `kt_behind` (as `AlloChat` does).
pub async fn ok_audited(kt: &Kt, s: &mut Session, req: Value) -> Value {
    let reply = call(s, req.clone());
    if reply["error"]["code"] == "kt_behind" {
        let head = reply["error"]["head"].as_u64().unwrap();
        let wanted = reply["error"]["wanted"].as_u64().unwrap();
        let mut audit = audit_answer(kt, head, wanted).await;
        audit["op"] = json!("ktAudit");
        assert_eq!(ok(s, audit), json!(wanted));
        return ok(s, req);
    }
    assert!(reply.get("error").is_none(), "{req} -> {reply}");
    reply["ok"].clone()
}

/// What `GET /v1/kt/epoch` answers, trusted by the device (running against the test's own log).
pub async fn trust(kt: &Kt, d: &mut Device) {
    use_log(kt, &mut d.session).await;
    let at = kt.head().await.unwrap();
    let head = json!({
        "op": "ktTrustEpoch",
        "epoch": at.epoch,
        "rootHash": B64.encode(&at.root_hash),
        "signature": B64.encode(&at.signature),
        "vrfPublicKey": B64.encode(kt.vrf_public_key().await.unwrap()),
        "signingPublicKey": B64.encode(kt.signing_public_key()),
    });
    ok_audited(kt, &mut d.session, head).await;
}

/// What `GET /v1/kt/lookup/:account` answers, accepted by the device.
pub async fn look_up(kt: &Kt, d: &mut Device, account: &str) -> Value {
    let (proof, at) = kt.lookup(account).await.unwrap();
    ok_audited(
        kt,
        &mut d.session,
        json!({
            "op": "ktAcceptLookup", "account": account, "epoch": at.epoch, "rootHash": B64.encode(&at.root_hash),
            "signature": B64.encode(&at.signature), "proof": B64.encode(&proof),
        }),
    )
    .await
}

/// One uploaded key package of `d`, as the claim answers it.
pub fn claim(d: &mut Device) -> Value {
    let upload = ok(&mut d.session, json!({ "op": "keyPackageUpload", "count": 1 }));
    let kp = &upload["keyPackages"][0];
    assert_eq!(kp["ciphersuite"], 1);
    json!({ "instanceId": d.id, "ciphersuite": 1, "ref": kp["ref"], "data": kp["data"] })
}

/// A delivered event, as the sync stream carries it.
pub fn event(kind: &str, sender: &Device, payload: &Value) -> Value {
    json!({
        "id": "e", "conversationId": "c", "seq": 1, "kind": kind, "epoch": 0,
        "senderAccountId": sender.account, "senderInstanceId": sender.id, "payload": payload, "blobIds": [],
        "createdAt": "2026-12-11T00:00:00.000Z",
    })
}
