//! Who sent a message is what the message says, never the server's labels: "own" is a message whose sender data names
//! this device's own leaf, and an application's sender is its MLS credential. An external join the app never finished
//! (no merge after it was made) does not lock the group: the next join from a GroupInfo goes through.
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::{json, Value};

/// `event`, with the server's labels set to `account`/`instance` whatever really sent it.
fn labelled(mut event: Value, account: &str, instance: &str) -> Value {
    event["senderAccountId"] = json!(account);
    event["senderInstanceId"] = json!(instance);
    event
}

async fn pair(kt: &Kt) -> (Device, Device, Value) {
    let mut alice = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(kt, "alice", &[&alice]).await;
    publish(kt, "bob", &[&bob]).await;
    for d in [&mut alice, &mut bob] {
        trust(kt, d).await;
        look_up(kt, d, "alice").await;
        look_up(kt, d, "bob").await;
    }
    let prepared = ok(
        &mut alice.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": [claim(&mut bob)] }),
    );
    let group = prepared["groupId"].clone();
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event(
        "mls_welcome",
        &alice,
        &prepared["request"]["initialCommit"]["commit"]["welcome"]["payload"],
    );
    assert_eq!(
        ok(
            &mut bob.session,
            json!({ "op": "open", "groupId": group, "event": welcome })
        )["kind"],
        "joined"
    );
    (alice, bob, group)
}

#[tokio::test]
async fn own_and_sender_come_from_the_message_not_the_servers_labels() {
    let kt = Kt::new(&[61; 32], &[62; 32]).await.unwrap();
    let (mut alice, mut bob, group) = pair(&kt).await;

    // Bob's message labelled as Alice's own by the server: Alice still reads it, from Bob (his credential).
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "from bob" }),
    );
    let disguised = labelled(event("app_message", &bob, &sealed["payload"]), "alice", "a-allo");
    let opened = ok(
        &mut alice.session,
        json!({ "op": "open", "groupId": group, "event": disguised }),
    );
    assert_eq!(opened["kind"], "application");
    assert_eq!(opened["text"], "from bob");
    assert_eq!(opened["sender"]["accountId"], "bob");
    assert_eq!(opened["sender"]["instanceId"], "b-allo");

    // Alice's own message back, labelled as Bob's: it is her own (its sender data names her leaf), not Bob's words.
    let mine = ok(
        &mut alice.session,
        json!({ "op": "seal", "groupId": group, "text": "from alice" }),
    );
    let as_bob = labelled(event("app_message", &alice, &mine["payload"]), "bob", "b-allo");
    assert_eq!(
        ok(
            &mut alice.session,
            json!({ "op": "open", "groupId": group, "event": as_bob })
        )["kind"],
        "own"
    );
    // And labelled as hers, the same.
    let back = event("app_message", &alice, &mine["payload"]);
    assert_eq!(
        ok(
            &mut alice.session,
            json!({ "op": "open", "groupId": group, "event": back })
        )["kind"],
        "own"
    );

    // Bob's commit labelled as Alice's: she applies it (the server cannot make her skip it).
    let commit = ok(
        &mut bob.session,
        json!({ "op": "commit", "groupId": group, "add": [], "remove": [] }),
    );
    ok(&mut bob.session, json!({ "op": "mergePending", "groupId": group }));
    let disguised = labelled(event("mls_commit", &bob, &json!(commit["commit"])), "alice", "a-allo");
    assert_eq!(
        ok(
            &mut alice.session,
            json!({ "op": "open", "groupId": group, "event": disguised })
        )["kind"],
        "commit"
    );
    let after = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "next epoch" }),
    );
    assert_eq!(
        ok(
            &mut alice.session,
            json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &after["payload"]) })
        )["text"],
        "next epoch"
    );

    // An old commit back is stale; "own" only when the labels name this very device, account and instance.
    let stale = event("mls_commit", &bob, &json!(commit["commit"]));
    assert_eq!(
        ok(
            &mut bob.session,
            json!({ "op": "open", "groupId": group, "event": stale.clone() })
        )["kind"],
        "own"
    );
    let other_account = labelled(stale, "carol", "b-allo");
    assert_eq!(
        call(
            &mut bob.session,
            json!({ "op": "open", "groupId": group, "event": other_account })
        )["error"]["code"],
        "stale_epoch"
    );
}

#[tokio::test]
async fn an_unfinished_external_join_does_not_lock_the_group() {
    let kt = Kt::new(&[63; 32], &[64; 32]).await.unwrap();
    let (mut alice, mut bob, group) = pair(&kt).await;
    let mut new = device("alice", "a-new", "app-allo");
    publish(&kt, "alice", &[&alice, &new]).await;
    trust(&kt, &mut new).await;
    for account in ["alice", "bob"] {
        look_up(&kt, &mut new, account).await;
    }
    for d in [&mut alice, &mut bob] {
        look_up(&kt, d, "alice").await;
    }
    let info = ok(&mut alice.session, json!({ "op": "groupInfo", "groupId": group }));

    // The new device joins, and the app stops before the server answers: nothing merged, nothing cleared.
    let first = ok(&mut new.session, json!({ "op": "joinGroup", "groupInfo": info }));
    assert_eq!(first["event"]["commit"]["kind"], "external");
    // Its next start joins again from the same GroupInfo (that first commit never reached anyone).
    let again = ok(&mut new.session, json!({ "op": "joinGroup", "groupInfo": info }));
    assert_eq!(again["event"]["commit"]["kind"], "external");

    // This time the server took the commit and the others applied it, but the app stopped before merging: the next
    // join, from the newer GroupInfo that holds its leaf, is a resync that replaces that leaf.
    for d in [&mut alice, &mut bob] {
        let opened = ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": event("mls_commit", &new, &again["event"]["payload"]) }),
        );
        assert_eq!(opened["kind"], "commit");
    }
    let newer = ok(&mut alice.session, json!({ "op": "groupInfo", "groupId": group }));
    let resync = ok(&mut new.session, json!({ "op": "joinGroup", "groupInfo": newer }));
    assert_eq!(resync["event"]["commit"]["kind"], "resync");
    ok(&mut new.session, json!({ "op": "mergePending", "groupId": group }));
    for d in [&mut alice, &mut bob] {
        ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": event("mls_commit", &new, &resync["event"]["payload"]) }),
        );
    }
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "all three" }),
    );
    assert_eq!(
        ok(
            &mut new.session,
            json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &sealed["payload"]) })
        )["text"],
        "all three"
    );
}
