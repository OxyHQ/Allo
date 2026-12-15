//! The ghost-joiner rule end to end (engine rule 7): a device every log lists is still refused by a conversation that does
//! not admit its account. A direct conversation admits its two accounts, for good; a private channel its admins and the
//! followers an admin approved; a group from before the roster only accounts already in it. Every membership change a
//! commit makes is named to the host.
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::{json, Value};

async fn everyone_knows_everyone(kt: &Kt, devices: &mut [&mut Device], accounts: &[&str]) {
    for d in devices.iter_mut() {
        trust(kt, d).await;
        for account in accounts {
            look_up(kt, d, account).await;
        }
    }
}

/// What a modified client posts to join anyway: the raw external commit, with no admission check of its own.
fn forged_join(d: &mut Device, group_info: &Value) -> Value {
    let out = ok(
        &mut d.session,
        json!({ "op": "joinExternal", "groupInfo": group_info, "resync": false }),
    );
    event("mls_commit", d, &out["commit"])
}

#[tokio::test]
async fn a_third_accounts_device_never_joins_a_direct_conversation_even_with_the_log_listing_it() {
    let kt = Kt::new(&[31; 32], &[32; 32]).await.unwrap();
    let mut alice = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    let mut carol = device("carol", "c-allo", "app-allo");
    publish(&kt, "alice", &[&alice]).await;
    publish(&kt, "bob", &[&bob]).await;
    publish(&kt, "carol", &[&carol]).await;
    everyone_knows_everyone(&kt, &mut [&mut alice, &mut bob, &mut carol], &["alice", "bob", "carol"]).await;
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
    let group_info = ok(&mut alice.session, json!({ "op": "groupInfo", "groupId": group }));

    // Carol's engine does not try.
    let refused = call(
        &mut carol.session,
        json!({ "op": "joinGroup", "groupInfo": group_info }),
    );
    assert_eq!(refused["error"]["code"], "join_refused");

    // A server (or a modified client) posts her external commit anyway: both members refuse it, their group untouched.
    let ghost = forged_join(&mut carol, &group_info);
    for d in [&mut alice, &mut bob] {
        let reply = call(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": ghost }),
        );
        assert_eq!(reply["error"]["code"], "join_refused", "{reply}");
        assert_eq!(ok(&mut d.session, json!({ "op": "epoch", "groupId": group })), 1);
    }
}

#[tokio::test]
async fn a_removed_last_device_comes_back_as_a_new_one_and_every_change_is_named() {
    let kt = Kt::new(&[33; 32], &[34; 32]).await.unwrap();
    let mut allo = device("alice", "a-allo", "app-allo");
    let mut mention = device("alice", "a-mention", "app-mention");
    let mut bob = device("bob", "b-allo", "app-allo");
    publish(&kt, "alice", &[&allo, &mention]).await;
    publish(&kt, "bob", &[&bob]).await;
    everyone_knows_everyone(&kt, &mut [&mut allo, &mut mention, &mut bob], &["alice", "bob"]).await;
    let claimed = vec![claim(&mut mention), claim(&mut bob)];
    let prepared = ok(
        &mut allo.session,
        json!({ "op": "prepareDirect", "peer": "bob", "claimed": claimed }),
    );
    let group = prepared["groupId"].clone();
    ok(&mut allo.session, json!({ "op": "mergePending", "groupId": group }));
    let welcome = event(
        "mls_welcome",
        &allo,
        &prepared["request"]["initialCommit"]["commit"]["welcome"]["payload"],
    );
    for d in [&mut mention, &mut bob] {
        ok(
            &mut d.session,
            json!({ "op": "open", "groupId": group, "event": welcome }),
        );
    }

    // Bob removes his only device: the elector (Alice's Allo) removes its leaf, and Alice's Mention is told Bob left.
    publish(&kt, "bob", &[]).await;
    look_up(&kt, &mut allo, "bob").await;
    let removal = ok(&mut allo.session, json!({ "op": "removeRevoked", "groupId": group }));
    assert_eq!(removal["status"], "commit");
    ok(&mut allo.session, json!({ "op": "mergePending", "groupId": group }));
    let commit = event("mls_commit", &allo, &removal["event"]["payload"]);
    let seen = ok(
        &mut mention.session,
        json!({ "op": "open", "groupId": group, "event": commit }),
    );
    assert_eq!(seen["kind"], "commit");
    assert_eq!(seen["accountsRemoved"], json!(["bob"]));
    assert_eq!(seen["accountsAdded"], json!([]));
    assert_eq!(seen["removed"][0]["instanceId"], "b-allo");
    assert_eq!(seen["added"], json!([]));

    // His next device: the conversation still names Bob, so it joins, and the change is named again.
    let mut new = device("bob", "b-new", "app-allo");
    publish(&kt, "bob", &[&new]).await;
    trust(&kt, &mut new).await;
    look_up(&kt, &mut new, "alice").await;
    look_up(&kt, &mut new, "bob").await;
    let info = removal["event"]["commit"]["groupInfo"].clone();
    let joined = ok(&mut new.session, json!({ "op": "joinGroup", "groupInfo": info }));
    ok(&mut new.session, json!({ "op": "mergePending", "groupId": group }));
    let join = event("mls_commit", &new, &joined["event"]["payload"]);
    look_up(&kt, &mut allo, "bob").await;
    let seen = ok(
        &mut allo.session,
        json!({ "op": "open", "groupId": group, "event": join }),
    );
    assert_eq!(seen["accountsAdded"], json!(["bob"]));
    assert_eq!(seen["added"][0]["instanceId"], "b-new");
    assert_eq!(seen["added"][0]["accountId"], "bob");
}

#[tokio::test]
async fn a_group_from_before_the_roster_admits_its_peer_once_and_nobody_else() {
    let kt = Kt::new(&[35; 32], &[36; 32]).await.unwrap();
    let mut alice = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    let mut carol = device("carol", "c-allo", "app-allo");
    publish(&kt, "alice", &[&alice]).await;
    publish(&kt, "bob", &[&bob]).await;
    publish(&kt, "carol", &[&carol]).await;
    everyone_knows_everyone(&kt, &mut [&mut alice, &mut bob, &mut carol], &["alice", "bob", "carol"]).await;
    // A conversation made before rosters: Alice alone, waiting for her peer's first device.
    let group = json!("bGVnYWN5LWdyb3VwLTAx");
    ok(&mut alice.session, json!({ "op": "createGroup", "groupId": group }));
    let info = ok(&mut alice.session, json!({ "op": "groupInfo", "groupId": group }));
    let joined = ok(&mut bob.session, json!({ "op": "joinGroup", "groupInfo": info }));
    ok(&mut bob.session, json!({ "op": "mergePending", "groupId": group }));
    let join = event("mls_commit", &bob, &joined["event"]["payload"]);
    let seen = ok(
        &mut alice.session,
        json!({ "op": "open", "groupId": group, "event": join }),
    );
    assert_eq!(seen["accountsAdded"], json!(["bob"]));

    // Now it holds two accounts: a third is refused, by her own engine and by the members.
    let info = joined["event"]["commit"]["groupInfo"].clone();
    let refused = call(&mut carol.session, json!({ "op": "joinGroup", "groupInfo": info }));
    assert_eq!(refused["error"]["code"], "join_refused");
    let ghost = forged_join(&mut carol, &info);
    let reply = call(
        &mut alice.session,
        json!({ "op": "open", "groupId": group, "event": ghost }),
    );
    assert_eq!(reply["error"]["code"], "join_refused");
}

#[tokio::test]
async fn a_private_channel_admits_only_approved_followers_and_unapproving_removes_their_devices() {
    let kt = Kt::new(&[37; 32], &[38; 32]).await.unwrap();
    let mut admin = device("alice", "a-allo", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    let mut carol = device("carol", "c-allo", "app-allo");
    publish(&kt, "alice", &[&admin]).await;
    publish(&kt, "bob", &[&bob]).await;
    publish(&kt, "carol", &[&carol]).await;
    everyone_knows_everyone(&kt, &mut [&mut admin, &mut bob, &mut carol], &["alice", "bob", "carol"]).await;
    let prepared = ok(
        &mut admin.session,
        json!({ "op": "prepareChannel", "channelId": "ch-g", "admins": ["alice"], "claimed": [] }),
    );
    let group = prepared["groupId"].clone();
    let approve = ok(
        &mut admin.session,
        json!({ "op": "channelMembers", "groupId": group, "members": ["bob"] }),
    );
    ok(&mut admin.session, json!({ "op": "mergePending", "groupId": group }));
    let info = approve["commit"]["groupInfo"].clone();
    let joined = ok(&mut bob.session, json!({ "op": "joinGroup", "groupInfo": info }));
    ok(&mut bob.session, json!({ "op": "mergePending", "groupId": group }));
    let join = event("mls_commit", &bob, &joined["event"]["payload"]);
    ok(
        &mut admin.session,
        json!({ "op": "open", "groupId": group, "event": join }),
    );

    // Carol was never approved: her join is refused even though the log lists her device.
    let info = joined["event"]["commit"]["groupInfo"].clone();
    let ghost = forged_join(&mut carol, &info);
    let reply = call(
        &mut admin.session,
        json!({ "op": "open", "groupId": group, "event": ghost }),
    );
    assert_eq!(reply["error"]["code"], "join_refused");

    // Bob unfollows: the admin's commit drops him and removes his device in the same commit.
    let drop = ok(
        &mut admin.session,
        json!({ "op": "channelMembers", "groupId": group, "members": [] }),
    );
    assert_eq!(drop["commit"]["removedLeaves"], json!(["b-allo"]));
    assert_eq!(drop["commit"]["removedAccountIds"], json!(["bob"]));
    ok(&mut admin.session, json!({ "op": "mergePending", "groupId": group }));
    let seen = ok(
        &mut bob.session,
        json!({ "op": "open", "groupId": group, "event": event("mls_commit", &admin, &drop["payload"]) }),
    );
    assert_eq!(seen["removedSelf"], true);
    assert_eq!(seen["accountsRemoved"], json!(["bob"]));
}
