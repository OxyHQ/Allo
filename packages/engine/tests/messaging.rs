//! The messaging core end to end over the JSON boundary: devices made before the server names them, Key Transparency
//! publishing them, a 1:1 conversation with every verified device of both people, send and receive, an external join
//! admitted from the log, and every refusal when a device is not in a verified list.
use allo_engine::api::Session;
use allo_engine::messaging::signed_request_message;
use allo_kt::{device_list_value, DeviceEntry, Kt};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::{json, Value};

fn call(s: &mut Session, req: Value) -> Value {
    serde_json::from_str(&s.handle(&req.to_string())).unwrap()
}

fn ok(s: &mut Session, req: Value) -> Value {
    let reply = call(s, req.clone());
    assert!(reply.get("error").is_none(), "{req} -> {reply}");
    reply["ok"].clone()
}

struct Device {
    session: Session,
    account: String,
    id: String,
    sign: String,
    transfer: String,
    app: String,
}

/// A device: keys first (`prepareDevice`), then the id the server gives, then its identity.
fn device(account: &str, id: &str, app: &str) -> Device {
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

fn entry(d: &Device) -> DeviceEntry {
    DeviceEntry {
        instance_id: d.id.clone(),
        application_id: d.app.clone(),
        platform: "android".into(),
        signing_public_key: d.sign.clone(),
        transfer_public_key: d.transfer.clone(),
    }
}

async fn publish(kt: &Kt, account: &str, devices: &[&Device]) {
    let entries: Vec<DeviceEntry> = devices.iter().map(|d| entry(d)).collect();
    kt.publish(vec![(account.into(), device_list_value(&entries))])
        .await
        .unwrap();
}

/// What `GET /v1/kt/epoch` answers, trusted by the device.
async fn trust(kt: &Kt, d: &mut Device) {
    let at = kt.head().await.unwrap();
    let head = json!({
        "op": "ktTrustEpoch",
        "epoch": at.epoch,
        "rootHash": B64.encode(&at.root_hash),
        "signature": B64.encode(&at.signature),
        "vrfPublicKey": B64.encode(kt.vrf_public_key().await.unwrap()),
        "signingPublicKey": B64.encode(kt.signing_public_key()),
    });
    ok(&mut d.session, head);
}

/// What `GET /v1/kt/lookup/:account` answers, accepted by the device.
async fn look_up(kt: &Kt, d: &mut Device, account: &str) -> Value {
    let (proof, at) = kt.lookup(account).await.unwrap();
    ok(
        &mut d.session,
        json!({
            "op": "ktAcceptLookup", "account": account, "epoch": at.epoch, "rootHash": B64.encode(&at.root_hash),
            "signature": B64.encode(&at.signature), "proof": B64.encode(&proof),
        }),
    )
}

/// One uploaded key package of `d`, as the claim answers it.
fn claim(d: &mut Device) -> Value {
    let upload = ok(&mut d.session, json!({ "op": "keyPackageUpload", "count": 1 }));
    let kp = &upload["keyPackages"][0];
    assert_eq!(kp["ciphersuite"], 1);
    json!({ "instanceId": d.id, "ciphersuite": 1, "ref": kp["ref"], "data": kp["data"] })
}

/// A delivered event, as the sync stream carries it.
fn event(kind: &str, sender: &Device, payload: &Value) -> Value {
    json!({
        "id": "e", "conversationId": "c", "seq": 1, "kind": kind, "epoch": 0,
        "senderAccountId": sender.account, "senderInstanceId": sender.id, "payload": payload, "blobIds": [],
        "createdAt": "2026-12-11T00:00:00.000Z",
    })
}

#[test]
fn requests_are_signed_as_the_server_verifies_them() {
    let mut d = device("alice", "a-mention", "app-mention");
    let body = "{\"keyPackages\":[]}";
    let headers = ok(
        &mut d.session,
        json!({ "op": "signRequest", "method": "put", "target": "/v1/key-packages", "timestampMs": 1765400000000u64, "body": body }),
    );
    assert_eq!(headers["X-Allo-Instance"], "a-mention");
    assert_eq!(headers["X-Allo-Timestamp"], "1765400000000");
    let key: [u8; 32] = B64.decode(&d.sign).unwrap().try_into().unwrap();
    let key = VerifyingKey::from_bytes(&key).unwrap();
    let digest: String = {
        use std::fmt::Write;
        let mut out = String::new();
        for b in sha256(body.as_bytes()) {
            write!(out, "{b:02x}").unwrap();
        }
        out
    };
    let message = signed_request_message("PUT", "/v1/key-packages", 1765400000000, &digest);
    assert!(message.starts_with("allo-v1\nPUT\n/v1/key-packages\n1765400000000\n"));
    let signature = Signature::from_slice(&B64.decode(headers["X-Allo-Signature"].as_str().unwrap()).unwrap()).unwrap();
    key.verify(message.as_bytes(), &signature).unwrap();

    // The socket signs `GET /socket` with the empty body's digest.
    let auth = ok(&mut d.session, json!({ "op": "signSocket", "timestampMs": 5 }));
    let empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let message = signed_request_message("GET", "/socket", 5, empty);
    let signature = Signature::from_slice(&B64.decode(auth["signature"].as_str().unwrap()).unwrap()).unwrap();
    key.verify(message.as_bytes(), &signature).unwrap();
    assert_eq!(auth["instanceId"], "a-mention");

    // A target with a host is refused.
    let reply = call(
        &mut d.session,
        json!({ "op": "signRequest", "method": "GET", "target": "https://x/v1", "timestampMs": 1 }),
    );
    assert_eq!(reply["error"]["code"], "invalid_state");
}

fn sha256(data: &[u8]) -> Vec<u8> {
    // The engine's own digest, through a signature we can recompute: SHA-256 of `data` via a second engine would be
    // circular, so use the standard library-free implementation the test crate already pulls in (akd's dependency).
    use sha2::{Digest, Sha256};
    Sha256::digest(data).to_vec()
}

#[tokio::test]
async fn a_direct_conversation_reaches_every_verified_device_and_nothing_else() {
    let kt = Kt::new(&[3; 32], &[4; 32]).await.unwrap();
    let mut mention = device("alice", "a-mention", "app-mention");
    let mut allo = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    // Bob's second device exists on the server but the log never published it: it must get nothing.
    let mut hidden = device("bob", "b-hidden", "app-allo");
    publish(&kt, "alice", &[&mention, &allo]).await;
    publish(&kt, "bob", &[&bob]).await;
    for d in [&mut mention, &mut allo, &mut bob] {
        trust(&kt, d).await;
    }

    // Mention's device sees its own account's list for the first time, and Bob's.
    let mine = look_up(&kt, &mut mention, "alice").await;
    assert_eq!(mine["change"]["first"], true);
    assert_eq!(mine["list"]["devices"].as_array().unwrap().len(), 2);
    look_up(&kt, &mut mention, "bob").await;

    // The claim answered a package for every device it was asked about, the hidden one included.
    let claimed = vec![claim(&mut allo), claim(&mut bob), claim(&mut hidden)];
    let prepared = ok(
        &mut mention.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": claimed }),
    );
    assert_eq!(prepared["refused"], json!(["b-hidden"]));
    let request = &prepared["request"];
    assert_eq!(request["kind"], "dm");
    assert_eq!(request["memberAccountIds"], json!(["bob"]));
    let commit = &request["initialCommit"];
    assert_eq!(commit["kind"], "mls_commit");
    assert_eq!(commit["epoch"], 0);
    assert_eq!(commit["commit"]["newEpoch"], 1);
    assert_eq!(commit["commit"]["welcome"]["recipients"], json!(["a-allo", "b-allo"]));
    assert_eq!(
        commit["commit"]["addedLeaves"],
        json!([{ "instanceId": "a-allo", "accountId": "alice" }, { "instanceId": "b-allo", "accountId": "bob" }])
    );
    let group = prepared["groupId"].clone();
    // The server created it: the first commit becomes the group's state.
    assert_eq!(
        ok(&mut mention.session, json!({ "op": "mergePending", "groupId": group })),
        1
    );

    // Both recipients join from the Welcome the server delivers to them.
    let welcome = event("mls_welcome", &mention, &commit["commit"]["welcome"]["payload"]);
    for d in [&mut allo, &mut bob] {
        let joined = ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": welcome }),
        );
        assert_eq!(joined["kind"], "joined");
        // Neither has looked anyone up yet: sealing must wait for it.
        assert!(!joined["unverified"].as_array().unwrap().is_empty());
    }

    // Mention sends a post's link at once.
    let text = "{\"v\":1,\"t\":\"text\",\"body\":\"https://mention.earth/p/1\"}";
    let sealed = ok(
        &mut mention.session,
        json!({ "op": "seal", "groupId": group, "text": text, "key": "send-1" }),
    );
    assert_eq!(sealed["kind"], "app_message");
    assert_eq!(sealed["epoch"], 1);
    assert_eq!(sealed["idempotencyKey"], "send-1");
    let delivered = event("app_message", &mention, &sealed["payload"]);
    let opened = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": delivered }),
    );
    assert_eq!(opened["kind"], "application");
    assert_eq!(opened["message"]["body"], "https://mention.earth/p/1");
    assert_eq!(opened["sender"]["instanceId"], "a-mention");
    let opened = ok(
        &mut allo.session,
        json!({ "op": "open", "groupId": group, "event": delivered }),
    );
    assert_eq!(opened["text"], text);
    // Its own message coming back is recognised, not decrypted.
    assert_eq!(
        ok(
            &mut mention.session,
            json!({ "op": "open", "groupId": group, "event": delivered })
        )["kind"],
        "own"
    );

    // Bob replies only once he has verified both accounts.
    let reply = call(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "hi" }),
    );
    assert_eq!(reply["error"]["code"], "unverified");
    assert_eq!(reply["error"]["accounts"], json!(["alice", "bob"]));
    trust(&kt, &mut bob).await;
    look_up(&kt, &mut bob, "alice").await;
    look_up(&kt, &mut bob, "bob").await;
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "hi" }),
    );
    let opened = ok(
        &mut mention.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &sealed["payload"]) }),
    );
    assert_eq!(opened["text"], "hi");

    // The state survives an export (the host keeps it in a SecretVault-wrapped store), the verified lists with it.
    ok(
        &mut mention.session,
        json!({ "op": "setAppData", "data": "{\"cursor\":\"MA\"}" }),
    );
    let key = B64.encode([42u8; 32]);
    let sealed = ok(&mut mention.session, json!({ "op": "exportSealed", "storageKey": key }));
    let mut restored = Session::new();
    let wrong = call(
        &mut restored,
        json!({ "op": "restoreSealed", "storageKey": B64.encode([1u8; 32]), "sealed": sealed }),
    );
    assert_eq!(wrong["error"]["code"], "decrypt");
    ok(
        &mut restored,
        json!({ "op": "restoreSealed", "storageKey": key, "sealed": sealed }),
    );
    // Nothing of the plaintext state shows in what reaches the disk.
    let plain = B64
        .decode(
            ok(&mut mention.session, json!({ "op": "exportState" }))
                .as_str()
                .unwrap(),
        )
        .unwrap();
    let on_disk = B64.decode(sealed.as_str().unwrap()).unwrap();
    assert!(!on_disk.windows(20).any(|w| w == &plain[..20]));
    let held = ok(&mut restored, json!({ "op": "verifiedDevices", "account": "bob" }));
    assert_eq!(ok(&mut restored, json!({ "op": "appData" })), "{\"cursor\":\"MA\"}");
    assert_eq!(held["devices"][0]["id"], "b-allo");
    let again = ok(
        &mut restored,
        json!({ "op": "seal", "groupId": group, "text": "still here" }),
    );
    assert_eq!(again["epoch"], 1);
}

#[tokio::test]
async fn a_new_device_joins_by_external_commit_only_once_the_log_lists_it() {
    let kt = Kt::new(&[5; 32], &[6; 32]).await.unwrap();
    let mut allo = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(&kt, "alice", &[&allo]).await;
    publish(&kt, "bob", &[&bob]).await;
    for d in [&mut allo, &mut bob] {
        trust(&kt, d).await;
        look_up(&kt, d, "alice").await;
        look_up(&kt, d, "bob").await;
    }
    let prepared = ok(
        &mut allo.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": [claim(&mut bob)] }),
    );
    let group = prepared["groupId"].clone();
    ok(&mut allo.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event(
        "mls_welcome",
        &allo,
        &prepared["request"]["initialCommit"]["commit"]["welcome"]["payload"],
    );
    ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": welcome }),
    );
    let group_info = ok(&mut allo.session, json!({ "op": "groupInfo", "groupId": group }));

    // Alice signs in to Mention: a new device, registered and published.
    let mut mention = device("alice", "a-mention", "app-mention");
    trust(&kt, &mut mention).await;
    // It refuses to join a tree it cannot vouch for.
    let reply = call(
        &mut mention.session,
        json!({ "op": "joinGroup", "groupInfo": group_info }),
    );
    assert_eq!(reply["error"]["code"], "unverified");
    publish(&kt, "alice", &[&allo, &mention]).await;
    look_up(&kt, &mut mention, "alice").await;
    look_up(&kt, &mut mention, "bob").await;
    let joined = ok(
        &mut mention.session,
        json!({ "op": "joinGroup", "groupInfo": group_info, "key": "join-1" }),
    );
    let event_body = &joined["event"];
    assert_eq!(event_body["commit"]["kind"], "external");
    assert_eq!(
        event_body["commit"]["addedLeaves"],
        json!([{ "instanceId": "a-mention", "accountId": "alice" }])
    );
    assert_eq!(event_body["epoch"], 1);
    ok(&mut mention.session, json!({ "op": "mergePending", "groupId": group }));
    let commit = event("mls_commit", &mention, &event_body["payload"]);

    // Bob's device admits it only after its own lookup shows the new device: the server's word is not enough.
    let refused = call(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": commit }),
    );
    assert_eq!(refused["error"]["code"], "join_refused");
    let seen = look_up(&kt, &mut bob, "alice").await;
    assert_eq!(seen["change"]["added"][0]["id"], "a-mention");
    assert_eq!(seen["change"]["first"], false);
    let admitted = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": commit }),
    );
    assert_eq!(admitted["kind"], "commit");
    assert_eq!(admitted["epoch"], 1);

    // Alice's own Allo device is alerted by its own lookup (self-monitoring), and admits the join too.
    let mine = look_up(&kt, &mut allo, "alice").await;
    assert_eq!(mine["change"]["added"][0]["app"], "app-mention");
    assert_eq!(
        ok(
            &mut allo.session,
            json!({ "op": "open", "groupId": group, "event": commit })
        )["kind"],
        "commit"
    );

    // Every device of both people reads what Mention's new device sends.
    let sealed = ok(
        &mut mention.session,
        json!({ "op": "seal", "groupId": group, "text": "from mention" }),
    );
    for d in [&mut allo, &mut bob] {
        let opened = ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": event("app_message", &mention, &sealed["payload"]) }),
        );
        assert_eq!(opened["text"], "from mention");
    }
}

#[tokio::test]
async fn the_log_cannot_be_swapped_or_rolled_back() {
    let kt = Kt::new(&[7; 32], &[8; 32]).await.unwrap();
    let other = Kt::new(&[9; 32], &[10; 32]).await.unwrap();
    let mut d = device("alice", "a-allo", "app-allo");
    publish(&kt, "alice", &[&d]).await;
    publish(&other, "alice", &[&d]).await;

    // Nothing is accepted before an epoch is trusted.
    let (proof, at) = kt.lookup("alice").await.unwrap();
    let lookup = json!({
        "op": "ktAcceptLookup", "account": "alice", "epoch": at.epoch, "rootHash": B64.encode(&at.root_hash),
        "signature": B64.encode(&at.signature), "proof": B64.encode(&proof),
    });
    assert_eq!(call(&mut d.session, lookup.clone())["error"]["code"], "decrypt");
    trust(&kt, &mut d).await;
    ok(&mut d.session, lookup.clone());

    // Another log's epoch, under keys this device did not pin, is refused.
    let oat = other.head().await.unwrap();
    let swapped = call(
        &mut d.session,
        json!({
            "op": "ktTrustEpoch", "epoch": oat.epoch, "rootHash": B64.encode(&oat.root_hash), "signature": B64.encode(&oat.signature),
            "vrfPublicKey": B64.encode(other.vrf_public_key().await.unwrap()), "signingPublicKey": B64.encode(other.signing_public_key()),
        }),
    );
    assert_eq!(swapped["error"]["code"], "decrypt");

    // A newer list is taken; the older answer afterwards is refused.
    let mut second = device("alice", "a-mention", "app-mention");
    publish(&kt, "alice", &[&d, &second]).await;
    trust(&kt, &mut second).await;
    let newer = look_up(&kt, &mut d, "alice").await;
    assert_eq!(newer["list"]["version"], 2);
    assert_eq!(call(&mut d.session, lookup)["error"]["code"], "decrypt");
}

/// Key Transparency answers for fixed devices, for the Bloom tests of AlloSDK's `AlloChat` (they cannot run `allo-kt`):
/// `ALLO_KT_FIXTURE=<path> cargo test --test messaging kt_fixture` writes them as a Bloom file. Alice has Mention and Allo,
/// Bob has Allo; then Alice adds a third device. The seeds are test-only constants.
#[tokio::test]
async fn kt_fixture() {
    use ed25519_dalek::SigningKey;
    let devices = [
        ("alice", "a-mention", "app-mention", 11u8),
        ("alice", "a-allo", "app-allo", 12),
        ("bob", "b-allo", "app-allo", 13),
        ("alice", "a-new", "app-allo", 14),
    ];
    let entry_of = |(_, id, app, seed): &(&str, &str, &str, u8)| DeviceEntry {
        instance_id: id.to_string(),
        application_id: app.to_string(),
        platform: "android".into(),
        signing_public_key: B64.encode(SigningKey::from_bytes(&[*seed; 32]).verifying_key().to_bytes()),
        transfer_public_key: B64.encode([*seed; 32]),
    };
    let kt = Kt::new(&[21; 32], &[22; 32]).await.unwrap();
    kt.publish(vec![(
        "alice".into(),
        device_list_value(&[entry_of(&devices[0]), entry_of(&devices[1])]),
    )])
    .await
    .unwrap();
    kt.publish(vec![("bob".into(), device_list_value(&[entry_of(&devices[2])]))])
        .await
        .unwrap();
    let signed = |at: &allo_kt::SignedEpoch, proof: Option<&[u8]>| {
        let mut v =
            json!({ "epoch": at.epoch, "rootHash": B64.encode(&at.root_hash), "signature": B64.encode(&at.signature) });
        if let Some(p) = proof {
            v["proof"] = json!(B64.encode(p));
        }
        v
    };
    let keys = json!({
        "vrfPublicKey": B64.encode(kt.vrf_public_key().await.unwrap()),
        "signingPublicKey": B64.encode(kt.signing_public_key()),
    });
    let mut head = signed(&kt.head().await.unwrap(), None);
    head["vrfPublicKey"] = keys["vrfPublicKey"].clone();
    head["signingPublicKey"] = keys["signingPublicKey"].clone();
    let (pa, aa) = kt.lookup("alice").await.unwrap();
    let (pb, ab) = kt.lookup("bob").await.unwrap();
    kt.publish(vec![(
        "alice".into(),
        device_list_value(&[entry_of(&devices[0]), entry_of(&devices[1]), entry_of(&devices[3])]),
    )])
    .await
    .unwrap();
    let mut later = signed(&kt.head().await.unwrap(), None);
    later["vrfPublicKey"] = keys["vrfPublicKey"].clone();
    later["signingPublicKey"] = keys["signingPublicKey"].clone();
    let (pa3, aa3) = kt.lookup("alice").await.unwrap();
    let (pb3, ab3) = kt.lookup("bob").await.unwrap();
    let seeds: serde_json::Map<String, Value> = devices
        .iter()
        .map(|(_, id, _, seed)| {
            let key = SigningKey::from_bytes(&[*seed; 32]);
            (
                id.to_string(),
                json!([B64.encode(key.to_bytes()), B64.encode(key.verifying_key().to_bytes())]),
            )
        })
        .collect();
    let fixture = json!({
        "seeds": seeds,
        "epoch": head,
        "lookup": { "alice": signed(&aa, Some(&pa)), "bob": signed(&ab, Some(&pb)) },
        "laterEpoch": later,
        "laterLookup": { "alice": signed(&aa3, Some(&pa3)), "bob": signed(&ab3, Some(&pb3)) },
    });
    // The fixture must verify as the engine verifies it.
    let mut s = Session::new();
    let mut trust = fixture["epoch"].clone();
    trust["op"] = json!("ktTrustEpoch");
    ok(&mut s, trust);
    let mut look = fixture["lookup"]["alice"].clone();
    look["op"] = json!("ktAcceptLookup");
    look["account"] = json!("alice");
    assert_eq!(ok(&mut s, look)["list"]["devices"].as_array().unwrap().len(), 2);
    if let Ok(path) = std::env::var("ALLO_KT_FIXTURE") {
        let text = format!(
            "// Generated by `ALLO_KT_FIXTURE=<this file> cargo test --test messaging kt_fixture` in packages/engine: Key Transparency\n// answers of a real `allo-kt` for fixed test devices (test-only seeds), which `bloom test` cannot produce. Do not edit.\n\nlet KT_FIXTURE = {}\n",
            serde_json::to_string(&fixture.to_string()).unwrap()
        );
        std::fs::write(path, text).unwrap();
    }
}
