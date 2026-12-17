//! A group (rule 8) over the JSON boundary: made only with verified devices, every member posts, its admin's commit
//! adds and removes accounts (a new account's verified devices in, a dropped account's every leaf out). A forged change no
//! admin signed is refused in the engine's own tests (`engine.rs`).
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::{json, Value};

/// Opens `event` on each device and answers what each one read.
fn deliver(event: &Value, group: &Value, to: &mut [&mut Device]) -> Vec<Value> {
    to.iter_mut()
        .map(|d| {
            ok(
                &mut d.session,
                json!({ "op": "open", "groupId": group, "event": event }),
            )
        })
        .collect()
}

/// Every device knows the log and every account in it.
async fn verified(kt: &Kt, devices: &mut [&mut Device], accounts: &[&str]) {
    for d in devices.iter_mut() {
        trust(kt, d).await;
        for account in accounts {
            look_up(kt, d, account).await;
        }
    }
}

#[tokio::test]
async fn a_group_takes_verified_devices_every_member_posts_and_only_its_admin_changes_who_is_in_it() {
    let kt = Kt::new(&[11; 32], &[12; 32]).await.unwrap();
    let mut alice = device("alice", "a1", "app-allo");
    let mut bob = device("bob", "b1", "app-allo");
    let mut carol = device("carol", "c1", "app-allo");
    let mut dave = device("dave", "d1", "app-allo");
    // A device of Bob's the log never listed: it gets nothing.
    let mut hidden = device("bob", "b-hidden", "app-allo");
    publish(&kt, "alice", &[&alice]).await;
    publish(&kt, "bob", &[&bob]).await;
    publish(&kt, "carol", &[&carol]).await;
    publish(&kt, "dave", &[&dave]).await;
    let everyone = ["alice", "bob", "carol", "dave"];
    verified(&kt, &mut [&mut alice, &mut bob, &mut carol, &mut dave], &everyone).await;

    // Alice makes a group with Bob and Carol: their verified devices only.
    let claimed = vec![claim(&mut bob), claim(&mut carol), claim(&mut hidden)];
    let prepared = ok(
        &mut alice.session,
        json!({ "op": "prepareGroup", "accounts": ["bob", "carol"], "name": "Viaje", "claimed": claimed }),
    );
    assert_eq!(prepared["refused"], json!(["b-hidden"]));
    let request = &prepared["request"];
    assert_eq!(request["kind"], "group");
    assert_eq!(request["memberAccountIds"], json!(["bob", "carol"]));
    assert_eq!(
        request["initialCommit"]["commit"]["welcome"]["recipients"],
        json!(["b1", "c1"])
    );
    let group = prepared["groupId"].clone();
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event(
        "mls_welcome",
        &alice,
        &request["initialCommit"]["commit"]["welcome"]["payload"],
    );
    for joined in deliver(&welcome, &group, &mut [&mut bob, &mut carol]) {
        assert_eq!(joined["kind"], "joined");
    }
    let members = ok(&mut bob.session, json!({ "op": "groupMembers", "groupId": group }));
    assert_eq!(members["accounts"], json!(["alice", "bob", "carol"]));
    assert_eq!(members["admins"], json!(["alice"]));
    assert_eq!(members["admin"], false);
    assert_eq!(members["name"], "Viaje");
    assert_eq!(
        ok(&mut alice.session, json!({ "op": "groupMembers", "groupId": group }))["admin"],
        true
    );

    // Every member posts, and every other member reads it.
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "hola" }),
    );
    for opened in deliver(
        &event("app_message", &bob, &sealed["payload"]),
        &group,
        &mut [&mut alice, &mut carol],
    ) {
        assert_eq!(opened["text"], "hola");
    }

    // A member is no admin: it cannot change who is in the group.
    let refused = call(
        &mut bob.session,
        json!({ "op": "groupRoster", "groupId": group, "accounts": ["alice", "bob"] }),
    );
    assert_eq!(refused["error"]["code"], "forbidden");

    // Alice adds Dave and drops Carol in one commit.
    let changed = ok(
        &mut alice.session,
        json!({ "op": "groupRoster", "groupId": group, "accounts": ["alice", "bob", "dave"], "name": "Viaje a Roma", "claimed": [claim(&mut dave)] }),
    );
    let commit = &changed["event"]["commit"];
    assert_eq!(commit["addedAccountIds"], json!(["dave"]));
    assert_eq!(commit["removedAccountIds"], json!(["carol"]));
    assert_eq!(commit["removedLeaves"], json!(["c1"]));
    assert_eq!(
        commit["addedLeaves"],
        json!([{ "instanceId": "d1", "accountId": "dave" }])
    );
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));
    let delivered = event("mls_commit", &alice, &changed["event"]["payload"]);
    let [for_bob, for_carol] =
        <[Value; 2]>::try_from(deliver(&delivered, &group, &mut [&mut bob, &mut carol])).unwrap();
    assert_eq!(for_bob["kind"], "commit");
    assert_eq!(for_bob["accountsAdded"], json!(["dave"]));
    assert_eq!(for_bob["accountsRemoved"], json!(["carol"]));
    assert_eq!(for_carol["removedSelf"], true);
    let joined = deliver(
        &event("mls_welcome", &alice, &commit["welcome"]["payload"]),
        &group,
        &mut [&mut dave],
    );
    assert_eq!(joined[0]["kind"], "joined");
    assert_eq!(
        ok(&mut dave.session, json!({ "op": "groupMembers", "groupId": group }))["accounts"],
        json!(["alice", "bob", "dave"])
    );
    assert_eq!(
        ok(&mut bob.session, json!({ "op": "groupMembers", "groupId": group }))["name"],
        "Viaje a Roma"
    );

    // Carol reads nothing after; Dave reads what comes next.
    let next = ok(
        &mut alice.session,
        json!({ "op": "seal", "groupId": group, "text": "bienvenido" }),
    );
    let next = event("app_message", &alice, &next["payload"]);
    assert_eq!(deliver(&next, &group, &mut [&mut dave])[0]["text"], "bienvenido");
    assert_ne!(
        call(
            &mut carol.session,
            json!({ "op": "open", "groupId": group, "event": next })
        )["kind"],
        "application"
    );

    // Devices as in a direct conversation: Bob's new device, once the log lists it, is added by any member (Dave, no
    // admin), and every member takes that commit; Carol's device, no longer a member's, is refused.
    let mut bob2 = device("bob", "b2", "app-allo");
    publish(&kt, "bob", &[&bob, &bob2]).await;
    for d in [&mut alice, &mut bob, &mut dave] {
        trust(&kt, d).await;
        look_up(&kt, d, "bob").await;
    }
    let added = ok(
        &mut dave.session,
        json!({ "op": "addDevices", "groupId": group, "claimed": [claim(&mut bob2), claim(&mut carol)] }),
    );
    assert_eq!(added["refused"], json!(["c1"]));
    assert_eq!(
        added["event"]["commit"]["addedLeaves"],
        json!([{ "instanceId": "b2", "accountId": "bob" }])
    );
    ok(&mut dave.session, json!({ "op": "mergePending", "groupId": group }));
    let delivered = event("mls_commit", &dave, &added["event"]["payload"]);
    for opened in deliver(&delivered, &group, &mut [&mut alice, &mut bob]) {
        assert_eq!(opened["kind"], "commit");
    }
}
