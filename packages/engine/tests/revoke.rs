//! A device removed in Settings → Devices leaves every group (ADR 0003, 3.3): once the log stops listing it, the group's
//! elector (the lowest-index verified leaf that stays) commits the Remove, the group re-keys, and nothing sent after it
//! opens on the removed device. Only the elector commits unless a sender forces it; nobody decides about an account it
//! has not looked up; a channel's Remove is an admin's.
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::{json, Value};

/// Alice's Mention (leaf 0) makes a 1:1 with Bob holding Alice's Allo (leaf 1) and Bob's Allo (leaf 2); every device has
/// verified both accounts.
async fn direct(kt: &Kt) -> (Device, Device, Device, Value) {
    let mut mention = device("alice", "a-mention", "app-mention");
    let mut allo = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(kt, "alice", &[&mention, &allo]).await;
    publish(kt, "bob", &[&bob]).await;
    for d in [&mut mention, &mut allo, &mut bob] {
        trust(kt, d).await;
        look_up(kt, d, "alice").await;
        look_up(kt, d, "bob").await;
    }
    let claimed = vec![claim(&mut allo), claim(&mut bob)];
    let prepared = ok(
        &mut mention.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": claimed }),
    );
    let group = prepared["groupId"].clone();
    ok(&mut mention.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event(
        "mls_welcome",
        &mention,
        &prepared["request"]["initialCommit"]["commit"]["welcome"]["payload"],
    );
    for d in [&mut allo, &mut bob] {
        ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": welcome }),
        );
    }
    (mention, allo, bob, group)
}

fn remove_revoked(d: &mut Device, group: &Value, force: bool) -> Value {
    ok(
        &mut d.session,
        json!({ "op": "removeRevoked", "groupId": group, "force": force, "key": "remove-1" }),
    )
}

#[tokio::test]
async fn a_removed_device_is_removed_from_the_group_by_its_elector_and_reads_nothing_after() {
    let kt = Kt::new(&[21; 32], &[22; 32]).await.unwrap();
    let (mut mention, mut allo, mut bob, group) = direct(&kt).await;
    assert_eq!(remove_revoked(&mut bob, &group, false)["status"], "clean");

    // Alice removes her Mention device: the log lists only her Allo device.
    publish(&kt, "alice", &[&allo]).await;

    // Until Bob looks Alice up again, his engine has nothing to act on: the server's word does not remove a leaf.
    assert_eq!(remove_revoked(&mut bob, &group, false)["status"], "clean");
    let seen = look_up(&kt, &mut bob, "alice").await;
    assert_eq!(seen["change"]["removed"], json!(["a-mention"]));

    // Bob cannot seal to a group that still holds a device the log no longer lists.
    let refused = call(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "too early" }),
    );
    assert_eq!(refused["error"]["code"], "unverified");
    assert_eq!(refused["error"]["accounts"], json!(["alice"]));

    // Bob is not the elector: Alice's Allo device (leaf 1, the lowest that stays) is, and Bob waits for it.
    let waiting = remove_revoked(&mut bob, &group, false);
    assert_eq!(waiting["status"], "waiting");
    assert_eq!(waiting["elector"]["instanceId"], "a-allo");
    assert_eq!(
        waiting["removing"],
        json!([{ "instanceId": "a-mention", "accountId": "alice" }])
    );

    // The removed device sees, from its own account's list, that it was removed, and commits nothing.
    look_up(&kt, &mut mention, "alice").await;
    assert_eq!(remove_revoked(&mut mention, &group, false)["status"], "selfRevoked");

    // The elector commits the Remove, exactly as the server takes it.
    look_up(&kt, &mut allo, "alice").await;
    let committed = remove_revoked(&mut allo, &group, false);
    assert_eq!(committed["status"], "commit");
    let posted = &committed["event"];
    assert_eq!(posted["kind"], "mls_commit");
    assert_eq!(posted["idempotencyKey"], "remove-1");
    assert_eq!(posted["epoch"], 1);
    assert_eq!(posted["commit"]["newEpoch"], 2);
    assert_eq!(posted["commit"]["kind"], "member");
    assert_eq!(posted["commit"]["addedLeaves"], json!([]));
    assert_eq!(posted["commit"]["removedLeaves"], json!(["a-mention"]));
    assert!(posted["commit"].get("welcome").is_none());
    assert_eq!(
        ok(&mut allo.session, json!({ "op": "mergePending", "groupId": group })),
        2
    );
    let delivered = event("mls_commit", &allo, &posted["payload"]);
    let at_bob = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": delivered }),
    );
    assert_eq!(at_bob["kind"], "commit");
    assert_eq!(at_bob["removedSelf"], false);
    let at_mention = ok(
        &mut mention.session,
        json!({ "op": "open", "groupId": group, "event": delivered }),
    );
    assert_eq!(at_mention["removedSelf"], true);

    // Bob sends after the revoke: Alice's Allo device reads it, the removed device cannot.
    let members = ok(&mut bob.session, json!({ "op": "members", "groupId": group }));
    let ids: Vec<&str> = members
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["instanceId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["a-allo", "b-allo"]);
    let sealed = ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "after the revoke" }),
    );
    assert_eq!(sealed["epoch"], 2);
    let message = event("app_message", &bob, &sealed["payload"]);
    let opened = ok(
        &mut allo.session,
        json!({ "op": "open", "groupId": group, "event": message }),
    );
    assert_eq!(opened["text"], "after the revoke");
    let unread = call(
        &mut mention.session,
        json!({ "op": "open", "groupId": group, "event": message }),
    );
    assert!(unread.get("error").is_some(), "{unread}");
    assert_eq!(remove_revoked(&mut bob, &group, false)["status"], "clean");
}

#[tokio::test]
async fn a_sender_that_cannot_wait_forces_the_remove_and_the_elector_then_has_nothing_to_do() {
    let kt = Kt::new(&[23; 32], &[24; 32]).await.unwrap();
    let (_mention, mut allo, mut bob, group) = direct(&kt).await;
    publish(&kt, "alice", &[&allo]).await;
    look_up(&kt, &mut bob, "alice").await;

    let forced = remove_revoked(&mut bob, &group, true);
    assert_eq!(forced["status"], "commit");
    assert_eq!(forced["event"]["commit"]["removedLeaves"], json!(["a-mention"]));
    ok(&mut bob.session, json!({ "op": "mergePending", "groupId": group }));
    ok(
        &mut bob.session,
        json!({ "op": "seal", "groupId": group, "text": "sent at once" }),
    );

    // Alice's Allo device takes Bob's commit; after its own lookup there is nothing left to remove.
    let commit = event("mls_commit", &bob, &forced["event"]["payload"]);
    ok(
        &mut allo.session,
        json!({ "op": "open", "groupId": group, "event": commit }),
    );
    look_up(&kt, &mut allo, "alice").await;
    assert_eq!(remove_revoked(&mut allo, &group, false)["status"], "clean");
}

#[tokio::test]
async fn an_account_not_looked_up_is_never_judged_and_never_elects() {
    let kt = Kt::new(&[25; 32], &[26; 32]).await.unwrap();
    let mut alice = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(&kt, "alice", &[&alice]).await;
    publish(&kt, "bob", &[&bob]).await;
    trust(&kt, &mut alice).await;
    look_up(&kt, &mut alice, "alice").await;
    look_up(&kt, &mut alice, "bob").await;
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
    ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": welcome }),
    );

    // Bob has looked nobody up: he removes nothing and names who to look up.
    let unknown = remove_revoked(&mut bob, &group, true);
    assert_eq!(unknown["status"], "clean");
    assert_eq!(unknown["unverified"], json!(["alice", "bob"]));
}

#[tokio::test]
async fn a_followers_removed_device_is_removed_by_an_admin_and_never_by_a_follower() {
    let kt = Kt::new(&[27; 32], &[28; 32]).await.unwrap();
    let mut admin = device("alice", "a-allo", "app-allo");
    let mut follower = device("bob", "b-allo", "app-allo");
    let mut old = device("bob", "b-old", "app-allo");
    publish(&kt, "alice", &[&admin]).await;
    publish(&kt, "bob", &[&follower, &old]).await;
    for d in [&mut admin, &mut follower, &mut old] {
        trust(&kt, d).await;
        look_up(&kt, d, "alice").await;
        look_up(&kt, d, "bob").await;
    }
    let prepared = ok(
        &mut admin.session,
        json!({ "op": "prepareChannel", "channelId": "ch-1", "admins": ["alice"], "claimed": [] }),
    );
    let group = prepared["groupId"].clone();
    // Bob is an approved follower: the admin's commit writes him into the channel's members.
    let approve = ok(
        &mut admin.session,
        json!({ "op": "channelMembers", "groupId": group, "members": ["bob"] }),
    );
    ok(&mut admin.session, json!({ "op": "mergePending", "groupId": group }));
    let mut info = approve["commit"]["groupInfo"].clone();
    // Both of Bob's devices follow (approved), joining one after the other by external commit.
    let joined = ok(&mut follower.session, json!({ "op": "joinGroup", "groupInfo": info }));
    ok(&mut follower.session, json!({ "op": "mergePending", "groupId": group }));
    let commit = event("mls_commit", &follower, &joined["event"]["payload"]);
    ok(
        &mut admin.session,
        json!({ "op": "open", "groupId": group, "event": commit }),
    );
    info = joined["event"]["commit"]["groupInfo"].clone();
    let joined = ok(&mut old.session, json!({ "op": "joinGroup", "groupInfo": info }));
    ok(&mut old.session, json!({ "op": "mergePending", "groupId": group }));
    let commit = event("mls_commit", &old, &joined["event"]["payload"]);
    for d in [&mut admin, &mut follower] {
        ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": commit }),
        );
    }

    // Bob removes his old device. His follower device has the lower leaf, but only an admin commits in a channel.
    publish(&kt, "bob", &[&follower]).await;
    look_up(&kt, &mut follower, "bob").await;
    let waiting = remove_revoked(&mut follower, &group, false);
    assert_eq!(waiting["status"], "waiting");
    assert_eq!(waiting["elector"]["instanceId"], "a-allo");
    let refused = call(
        &mut follower.session,
        json!({ "op": "removeRevoked", "groupId": group, "force": true }),
    );
    assert_eq!(refused["error"]["code"], "forbidden");

    look_up(&kt, &mut admin, "bob").await;
    let committed = remove_revoked(&mut admin, &group, false);
    assert_eq!(committed["status"], "commit");
    assert_eq!(committed["event"]["commit"]["removedLeaves"], json!(["b-old"]));
}

#[tokio::test]
async fn an_account_that_left_loses_every_leaf_by_the_electors_commit_and_comes_back_by_add_devices() {
    let kt = Kt::new(&[29; 32], &[30; 32]).await.unwrap();
    let (mut mention, mut allo, mut bob, group) = direct(&kt).await;

    // Bob deleted the request: the server says `member_left`. His device is still in the log, but he is out of the
    // conversation, so every leaf of his goes, by the elector (Alice's Mention, leaf 0).
    let left = json!(["bob"]);
    let own = ok(
        &mut bob.session,
        json!({ "op": "removeRevoked", "groupId": group, "left": left }),
    );
    assert_eq!(own["status"], "selfLeft");
    let waiting = ok(
        &mut allo.session,
        json!({ "op": "removeRevoked", "groupId": group, "left": left }),
    );
    assert_eq!(waiting["status"], "waiting");
    assert_eq!(waiting["elector"]["instanceId"], "a-mention");
    let committed = ok(
        &mut mention.session,
        json!({ "op": "removeRevoked", "groupId": group, "left": left }),
    );
    assert_eq!(committed["status"], "commit");
    assert_eq!(committed["event"]["commit"]["removedLeaves"], json!(["b-allo"]));
    ok(&mut mention.session, json!({ "op": "mergePending", "groupId": group }));
    let seen = ok(
        &mut allo.session,
        json!({ "op": "open", "groupId": group, "event": event("mls_commit", &mention, &committed["event"]["payload"]) }),
    );
    assert_eq!(seen["accountsRemoved"], json!(["bob"]));

    // He writes again: Alice adds his device back, and he reads what she sends.
    let back = ok(
        &mut mention.session,
        json!({ "op": "addDevices", "groupId": group, "claimed": [claim(&mut bob)] }),
    );
    assert_eq!(back["refused"], json!([]));
    ok(&mut mention.session, json!({ "op": "mergePending", "groupId": group }));
    ok(&mut bob.session, json!({ "op": "deleteGroup", "groupId": group }));
    let welcome = event("mls_welcome", &mention, &back["event"]["commit"]["welcome"]["payload"]);
    ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": welcome }),
    );
    let sealed = ok(
        &mut mention.session,
        json!({ "op": "seal", "groupId": group, "text": "again" }),
    );
    let opened = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": event("app_message", &mention, &sealed["payload"]) }),
    );
    assert_eq!(opened["text"], "again");
}
