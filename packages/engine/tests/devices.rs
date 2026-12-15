//! A member adds the devices a group should hold and does not (`addDevices`): the peer who left a direct conversation
//! and wrote again, and a new device of the member's own account. Only verified devices of accounts the group admits,
//! not in the tree yet, are added; every other claimed package is refused.
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::{json, Value};

fn ids(list: &Value) -> Vec<String> {
    list.as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn the_peer_who_left_and_a_new_device_of_ones_own_are_added_and_nobody_else() {
    let kt = Kt::new(&[41; 32], &[42; 32]).await.unwrap();
    let mut alice = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    let mut carol = device("carol", "c-allo", "app-allo");
    let mut hidden = device("alice", "a-hidden", "app-allo");
    publish(&kt, "alice", &[&alice]).await;
    publish(&kt, "bob", &[&bob]).await;
    publish(&kt, "carol", &[&carol]).await;
    for d in [&mut alice, &mut bob, &mut carol] {
        trust(&kt, d).await;
        for account in ["alice", "bob", "carol"] {
            look_up(&kt, d, account).await;
        }
    }
    let prepared = ok(
        &mut alice.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": [claim(&mut bob)] }),
    );
    let group = prepared["groupId"].clone();
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));

    // Bob deleted the request: his leaf is gone from the group, and his device forgot it.
    ok(
        &mut alice.session,
        json!({ "op": "commit", "groupId": group, "add": [], "remove": [1] }),
    );
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));

    // He writes again: Alice adds his device back. Carol's (another account), one the log never listed, and nothing else.
    let claimed = vec![claim(&mut bob), claim(&mut carol), claim(&mut hidden)];
    let back = ok(
        &mut alice.session,
        json!({ "op": "addDevices", "groupId": group, "claimed": claimed, "key": "add-bob" }),
    );
    assert_eq!(ids(&back["refused"]), ["c-allo", "a-hidden"]);
    let posted = &back["event"];
    assert_eq!(posted["idempotencyKey"], "add-bob");
    assert_eq!(posted["kind"], "mls_commit");
    assert_eq!(posted["commit"]["kind"], "member");
    assert_eq!(
        posted["commit"]["addedLeaves"],
        json!([{ "instanceId": "b-allo", "accountId": "bob" }])
    );
    assert_eq!(posted["commit"]["welcome"]["recipients"], json!(["b-allo"]));
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event("mls_welcome", &alice, &posted["commit"]["welcome"]["payload"]);
    assert_eq!(
        ok(
            &mut bob.session,
            json!({ "op": "open", "groupId": group, "event": welcome })
        )["kind"],
        "joined"
    );
    let sealed = ok(
        &mut alice.session,
        json!({ "op": "seal", "groupId": group, "text": "welcome back" }),
    );
    let opened = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &alice, &sealed["payload"]) }),
    );
    assert_eq!(opened["text"], "welcome back");

    // Nothing to add now: no commit.
    let none = ok(
        &mut alice.session,
        json!({ "op": "addDevices", "groupId": group, "claimed": [claim(&mut bob)] }),
    );
    assert_eq!(none["event"], Value::Null);
    assert_eq!(ids(&none["refused"]), ["b-allo"]);

    // Alice signs in on a new device: once the log lists it, her device adds it, and Bob is told who came in.
    let mut new = device("alice", "a-new", "app-allo");
    publish(&kt, "alice", &[&alice, &new]).await;
    trust(&kt, &mut new).await;
    for account in ["alice", "bob"] {
        look_up(&kt, &mut new, account).await;
    }
    look_up(&kt, &mut alice, "alice").await;
    let mine = ok(
        &mut alice.session,
        json!({ "op": "addDevices", "groupId": group, "claimed": [claim(&mut new)] }),
    );
    assert!(ids(&mine["refused"]).is_empty());
    ok(&mut alice.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event("mls_welcome", &alice, &mine["event"]["commit"]["welcome"]["payload"]);
    ok(
        &mut new.session,
        json!({ "op": "open", "groupId": group, "event": welcome }),
    );
    look_up(&kt, &mut bob, "alice").await;
    let seen = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": event("mls_commit", &alice, &mine["event"]["payload"]) }),
    );
    assert_eq!(seen["added"][0]["instanceId"], "a-new");
    assert_eq!(seen["accountsAdded"], json!([]));
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "hi both" }),
    );
    let opened = ok(
        &mut new.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &bob, &sealed["payload"]) }),
    );
    assert_eq!(opened["text"], "hi both");
}
