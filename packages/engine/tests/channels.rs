//! Private channels end to end over the JSON boundary (ADR 0004, 5): a channel group with every verified device of its
//! admins, a follower's device joining by external commit, admins posting, a follower sending only reactions, a
//! forged non-reaction dropped and counted, and the admins written into the group by an admin's commit.
use allo_engine::api::Session;
use allo_kt::{device_list_value, DeviceEntry, Kt};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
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

#[tokio::test]
async fn a_private_channel_lets_only_its_admins_post_and_its_followers_react() {
    let kt = Kt::new(&[11; 32], &[12; 32]).await.unwrap();
    let mut a1 = device("alice", "a-allo", "app-allo");
    let mut a2 = device("alice", "a-mention", "app-mention");
    let mut carol = device("carol", "c-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(&kt, "alice", &[&a1, &a2]).await;
    publish(&kt, "carol", &[&carol]).await;
    publish(&kt, "bob", &[&bob]).await;
    for d in [&mut a1, &mut a2, &mut carol, &mut bob] {
        trust(&kt, d).await;
        for account in ["alice", "carol", "bob"] {
            look_up(&kt, d, account).await;
        }
    }

    // Only an admin creates one, and only admins' verified devices are added: Bob's package is refused.
    let claimed = vec![claim(&mut a2), claim(&mut carol), claim(&mut bob)];
    let refused = call(
        &mut bob.session,
        json!({ "op": "prepareChannel", "channelId": "ch-1", "admins": ["alice"], "claimed": [] }),
    );
    assert_eq!(refused["error"]["code"], "forbidden");
    let prepared = ok(
        &mut a1.session,
        json!({ "op": "prepareChannel", "channelId": "ch-1", "admins": ["carol", "alice", "alice"], "claimed": claimed }),
    );
    assert_eq!(prepared["refused"], json!(["b-allo"]));
    let request = &prepared["request"];
    assert_eq!(request["kind"], "channel");
    assert_eq!(request["memberAccountIds"], json!(["carol"]));
    let commit = &request["initialCommit"];
    assert_eq!(
        commit["commit"]["welcome"]["recipients"],
        json!(["a-mention", "c-allo"])
    );
    let group = prepared["groupId"].clone();
    ok(&mut a1.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event("mls_welcome", &a1, &commit["commit"]["welcome"]["payload"]);
    for d in [&mut a2, &mut carol] {
        assert_eq!(
            ok(
                &mut d.session,
                json!({ "op": "open", "groupId": group, "event": welcome })
            )["kind"],
            "joined"
        );
    }
    let info = ok(&mut carol.session, json!({ "op": "channelInfo", "groupId": group }));
    assert_eq!(
        info,
        json!({ "channelId": "ch-1", "admins": ["alice", "carol"], "admin": true, "dropped": 0 })
    );

    // Approved, Bob's device joins by external commit; every admin device admits it from the log.
    let group_info = ok(&mut a1.session, json!({ "op": "groupInfo", "groupId": group }));
    let joined = ok(&mut bob.session, json!({ "op": "joinGroup", "groupInfo": group_info }));
    assert_eq!(joined["event"]["commit"]["kind"], "external");
    ok(&mut bob.session, json!({ "op": "mergePending", "groupId": group }));
    let join = event("mls_commit", &bob, &joined["event"]["payload"]);
    for d in [&mut a1, &mut a2, &mut carol] {
        assert_eq!(
            ok(&mut d.session, json!({ "op": "open", "groupId": group, "event": join }))["kind"],
            "commit"
        );
    }
    assert_eq!(
        ok(&mut bob.session, json!({ "op": "channelInfo", "groupId": group }))["admin"],
        false
    );

    // An admin posts and the follower reads it.
    let post = "{\"v\":1,\"t\":\"text\",\"body\":\"first post\"}";
    let sealed = ok(&mut a1.session, json!({ "op": "seal", "groupId": group, "text": post }));
    let opened = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &a1, &sealed["payload"]) }),
    );
    assert_eq!(opened["message"]["body"], "first post");

    // The follower seals only a reaction.
    let reply = call(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": post }),
    );
    assert_eq!(reply["error"]["code"], "forbidden");
    let reaction =
        "{\"v\":1,\"t\":\"reaction\",\"target\":{\"kind\":\"event\",\"id\":\"e1\"},\"key\":\"👍\",\"op\":\"add\"}";
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": reaction }),
    );
    let opened = ok(
        &mut a2.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &sealed["payload"]) }),
    );
    assert_eq!(opened["kind"], "application");
    assert_eq!(opened["message"]["t"], "reaction");

    // A follower's device that goes around `seal` (the raw `encrypt`) is dropped by every device, and counted.
    let forged = ok(
        &mut bob.session,
        json!({ "op": "encrypt", "groupId": group, "text": post }),
    );
    let dropped = ok(
        &mut carol.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &forged) }),
    );
    assert_eq!(dropped["kind"], "dropped");
    assert_eq!(dropped["sender"]["accountId"], "bob");
    assert_eq!(
        ok(&mut carol.session, json!({ "op": "channelInfo", "groupId": group }))["dropped"],
        1
    );

    // A follower commits nothing and cannot change the admins.
    let reply = call(
        &mut bob.session,
        json!({ "op": "commit", "groupId": group, "remove": [0] }),
    );
    assert_eq!(reply["error"]["code"], "forbidden");
    let reply = call(
        &mut bob.session,
        json!({ "op": "channelAdmins", "groupId": group, "admins": ["bob"] }),
    );
    assert_eq!(reply["error"]["code"], "forbidden");

    // An admin writes Oxy's new answer into the group: Bob becomes an admin, and his posts open everywhere.
    let changed = ok(
        &mut carol.session,
        json!({ "op": "channelAdmins", "groupId": group, "admins": ["alice", "carol", "bob"], "key": "admins-1" }),
    );
    assert_eq!(changed["kind"], "mls_commit");
    assert_eq!(changed["idempotencyKey"], "admins-1");
    ok(&mut carol.session, json!({ "op": "mergePending", "groupId": group }));
    let change = event("mls_commit", &carol, &changed["payload"]);
    for d in [&mut a1, &mut a2, &mut bob] {
        assert_eq!(
            ok(
                &mut d.session,
                json!({ "op": "open", "groupId": group, "event": change })
            )["kind"],
            "commit"
        );
    }
    let info = ok(&mut bob.session, json!({ "op": "channelInfo", "groupId": group }));
    assert_eq!(info["admins"], json!(["alice", "bob", "carol"]));
    assert_eq!(info["admin"], true);
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": post }),
    );
    let opened = ok(
        &mut a1.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &sealed["payload"]) }),
    );
    assert_eq!(opened["kind"], "application");

    // A conversation that is no channel says so.
    let mut dave = device("dave", "d-allo", "app-allo");
    publish(&kt, "dave", &[&dave]).await;
    trust(&kt, &mut dave).await;
    look_up(&kt, &mut a1, "dave").await;
    look_up(&kt, &mut dave, "alice").await;
    let direct = ok(
        &mut a1.session,
        json!({ "op": "prepareDirect", "peer": "dave", "claimed": [claim(&mut dave)] }),
    );
    assert_eq!(
        ok(
            &mut a1.session,
            json!({ "op": "channelInfo", "groupId": direct["groupId"] })
        ),
        Value::Null
    );
}
