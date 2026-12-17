//! The messaging core (ADR 0003, phase 2, milestone 3, step 2): what a device sends Allo's API and makes of what it
//! receives, sans-I/O. Each function builds the exact body of a request (`docs/platform/api-v1.md`) or reads one event,
//! and the host performs the HTTP and the socket. The rules it keeps:
//!
//! - **Signed requests**: `X-Allo-Instance`, `X-Allo-Timestamp` and an Ed25519 `X-Allo-Signature` over
//!   `allo-v1\nMETHOD\npathWithQuery\ntimestampMs\nsha256hex(body)` (`signedRequestMessage`), by the instance's key.
//! - **Verify before encrypting**: a key package is added, a group is joined and a message is sealed only when every
//!   device involved is in the device lists this engine verified against Key Transparency (`Directory`); otherwise the
//!   answer is `unverified` with the accounts to look up, and nothing is sent.
//! - **Admission from the log**: an external joiner is admitted only when its account's verified list holds it.
//! - **A removed device leaves every group**: a leaf whose account's verified list no longer holds it is removed by one
//!   commit of the group's elector, the lowest-index verified leaf that stays (`remove_revoked`).
//! - **A 1:1 conversation with every verified device of both people**: `prepare_direct` adds a claimed key package of
//!   each verified device of the peer and of this account (but this one), and nothing else.
//! - **A private channel** (ADR 0004, 5): `prepare_channel` makes a `channel` conversation with every verified device of
//!   its admins; followers' devices join it by external commit once approved; only admins post, and a follower seals
//!   only reactions.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

use crate::engine::{is_reaction, Admission, ChannelInfo, Engine, EngineError, Leaf, Processed, Roster};

/// The first line of every signed request (`REQUEST_SIGNING_CONTEXT`).
pub const REQUEST_SIGNING_CONTEXT: &str = "allo-v1";
/// The path a socket handshake signs (`SOCKET_SIGNING_PATH`).
pub const SOCKET_SIGNING_PATH: &str = "/socket";
pub const INSTANCE_HEADER: &str = "X-Allo-Instance";
pub const TIMESTAMP_HEADER: &str = "X-Allo-Timestamp";
pub const SIGNATURE_HEADER: &str = "X-Allo-Signature";
/// Ciphersuite 1 on the wire (`KeyPackageUpload.ciphersuite`).
pub const CIPHERSUITE_ID: u16 = 1;
/// At most this many key packages in one upload (`MAX_KEY_PACKAGES_PER_UPLOAD`).
pub const MAX_KEY_PACKAGES_PER_UPLOAD: usize = 50;

fn bad(what: &str) -> EngineError {
    EngineError::InvalidState(format!("bad request: {what}"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `signedRequestMessage()`: the bytes a request signature covers.
pub fn signed_request_message(method: &str, path_with_query: &str, timestamp_ms: u64, body_sha256_hex: &str) -> String {
    format!(
        "{REQUEST_SIGNING_CONTEXT}\n{}\n{path_with_query}\n{timestamp_ms}\n{body_sha256_hex}",
        method.to_uppercase()
    )
}

/// The three headers of an instance-signed request. `body` is the exact text sent (empty for none).
pub fn sign_request(
    engine: &Engine,
    method: &str,
    path_with_query: &str,
    timestamp_ms: u64,
    body: &str,
) -> Result<Value, EngineError> {
    if !path_with_query.starts_with('/') || path_with_query.contains("://") {
        return Err(bad("the target is a path with its query, starting with `/`"));
    }
    let instance = engine.identity().ok_or(EngineError::NoIdentity)?.instance_id;
    let digest = hex(&engine.sha256(body.as_bytes())?);
    let message = signed_request_message(method, path_with_query, timestamp_ms, &digest);
    let signature = B64.encode(engine.sign(message.as_bytes())?);
    Ok(json!({
        INSTANCE_HEADER: instance,
        TIMESTAMP_HEADER: timestamp_ms.to_string(),
        SIGNATURE_HEADER: signature,
    }))
}

/// The socket handshake's `auth` (`SocketAuth`): a signed `GET /socket` with an empty body, made anew on every connect.
pub fn sign_socket(engine: &Engine, timestamp_ms: u64) -> Result<Value, EngineError> {
    let instance = engine.identity().ok_or(EngineError::NoIdentity)?.instance_id;
    let digest = hex(&engine.sha256(b"")?);
    let message = signed_request_message("GET", SOCKET_SIGNING_PATH, timestamp_ms, &digest);
    Ok(json!({
        "instanceId": instance,
        "timestamp": timestamp_ms,
        "signature": B64.encode(engine.sign(message.as_bytes())?),
    }))
}

/// `PUT /v1/key-packages`' body: `count` new key packages (`UploadKeyPackagesRequest`).
pub fn key_package_upload(engine: &mut Engine, count: usize) -> Result<Value, EngineError> {
    if count == 0 || count > MAX_KEY_PACKAGES_PER_UPLOAD {
        return Err(bad("an upload holds 1 to 50 key packages"));
    }
    let packages = engine.key_packages(count)?;
    Ok(json!({
        "keyPackages": packages
            .iter()
            .map(|k| json!({ "ciphersuite": CIPHERSUITE_ID, "ref": B64.encode(&k.key_package_ref), "data": B64.encode(&k.wire) }))
            .collect::<Vec<_>>(),
    }))
}

/// A fresh idempotency key (16 random bytes, hex), when the host gave none.
fn idempotency_key(engine: &Engine, given: Option<&str>) -> Result<String, EngineError> {
    match given {
        Some(k) if !k.is_empty() && k.len() <= 128 => Ok(k.to_string()),
        Some(_) => Err(bad("an idempotency key is 1 to 128 characters")),
        None => Ok(hex(&engine.random(16)?)),
    }
}

/// The admission rule's input from the verified lists, plus what the host adds.
pub fn admission(engine: &Engine, extra: Option<&Admission>) -> Admission {
    let mut out = Admission::default();
    for (account, devices) in engine.directory.trusted() {
        out.trusted.insert(account, devices);
    }
    if let Some(extra) = extra {
        for (account, devices) in &extra.trusted {
            out.trusted
                .entry(account.clone())
                .or_default()
                .extend(devices.iter().cloned());
        }
    }
    out
}

/// A 1:1 conversation with `peer`, ready to post (`POST /v1/conversations`). `claimed` is the answer to
/// `POST /v1/key-packages/claim` for the verified devices of both accounts (`ClaimedKeyPackage[]`). Each key package
/// is added only when it names the instance it was claimed for and that instance is in its account's verified list
/// with that key; one that is not is left out (`refused`). The group's first commit stays pending until the server
/// answers: `created: true` → `mergePending`; `created: false` (the conversation already existed) → `deleteGroup`,
/// then join the existing one.
pub fn prepare_direct(
    engine: &mut Engine,
    peer: &str,
    claimed: &[Value],
    conversation_key: Option<&str>,
    commit_key: Option<&str>,
) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    if peer.is_empty() || peer == me.account_id {
        return Err(bad("a 1:1 conversation names another account"));
    }
    let mut add: Vec<Vec<u8>> = vec![];
    let mut added: Vec<Value> = vec![];
    let mut recipients: Vec<String> = vec![];
    let mut refused: Vec<String> = vec![];
    for item in claimed {
        let instance = item
            .get("instanceId")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("a claimed key package names its instanceId"))?;
        let data = item
            .get("data")
            .and_then(Value::as_str)
            .and_then(|d| B64.decode(d).ok())
            .ok_or_else(|| bad("a claimed key package's data is base64"))?;
        let ok = match engine.key_package_identity(&data) {
            Ok(leaf) => {
                leaf.instance_id == instance
                    && (leaf.account_id == peer || leaf.account_id == me.account_id)
                    && !is_me(&leaf, &me)
                    && engine.directory.verifies(&leaf)
                    && !recipients.contains(&leaf.instance_id)
            }
            Err(_) => false,
        };
        if !ok {
            refused.push(instance.to_string());
            continue;
        }
        let leaf = engine.key_package_identity(&data)?;
        added.push(json!({ "instanceId": leaf.instance_id, "accountId": leaf.account_id }));
        recipients.push(leaf.instance_id);
        add.push(data);
    }
    let group_id = engine.random(16)?;
    engine.create_direct(&group_id, &Roster::direct(&me.account_id, peer)?)?;
    let mut request = json!({
        "kind": "dm",
        "mlsGroupId": B64.encode(&group_id),
        "memberAccountIds": [peer],
        "idempotencyKey": idempotency_key(engine, conversation_key)?,
    });
    let mut group_info = Value::Null;
    if add.is_empty() {
        // Nobody to add yet (the peer has no device with a key package): the group starts with this leaf alone, and its
        // epoch-0 GroupInfo is published (`PUT /v1/conversations/:id/group-info`) so their devices join by external commit.
        group_info = Value::String(B64.encode(engine.group_info(&group_id)?));
    } else {
        let out = engine.commit(&group_id, &add, &[])?;
        let mut commit = json!({
            "newEpoch": out.epoch + 1,
            "kind": "member",
            "addedLeaves": added,
            "removedLeaves": [],
            "groupInfo": B64.encode(&out.group_info),
        });
        if let Some(welcome) = &out.welcome {
            commit["welcome"] = json!({ "payload": B64.encode(welcome), "recipients": recipients });
        }
        request["initialCommit"] = json!({
            "idempotencyKey": idempotency_key(engine, commit_key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        });
    }
    Ok(json!({
        "groupId": B64.encode(&group_id),
        "request": request,
        "groupInfo": group_info,
        "refused": refused,
    }))
}

/// A private channel's conversation, ready to post (`POST /v1/conversations` with `kind: "channel"`): a new channel group
/// naming `channel_id` and `admins` (this device's account among them), with a claimed key package of every verified
/// device of the admins but this one. As [`prepare_direct`], each package is added only when it names the instance it
/// was claimed for, belongs to an admin and is in that account's verified list; the first commit stays pending until
/// the server answers. Followers are never added here: approved, their devices join by external commit.
pub fn prepare_channel(
    engine: &mut Engine,
    channel_id: &str,
    admins: &[String],
    claimed: &[Value],
    conversation_key: Option<&str>,
    commit_key: Option<&str>,
) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let channel = ChannelInfo::new(channel_id, admins)?.with_members(&[])?;
    if !channel.is_admin(&me.account_id) {
        return Err(EngineError::Forbidden("only an admin creates a channel".into()));
    }
    let mut add: Vec<Vec<u8>> = vec![];
    let mut added: Vec<Value> = vec![];
    let mut recipients: Vec<String> = vec![];
    let mut refused: Vec<String> = vec![];
    for item in claimed {
        let instance = item
            .get("instanceId")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("a claimed key package names its instanceId"))?;
        let data = item
            .get("data")
            .and_then(Value::as_str)
            .and_then(|d| B64.decode(d).ok())
            .ok_or_else(|| bad("a claimed key package's data is base64"))?;
        let leaf = engine.key_package_identity(&data).ok().filter(|leaf| {
            leaf.instance_id == instance
                && channel.is_admin(&leaf.account_id)
                && !is_me(leaf, &me)
                && engine.directory.verifies(leaf)
                && !recipients.contains(&leaf.instance_id)
        });
        let Some(leaf) = leaf else {
            refused.push(instance.to_string());
            continue;
        };
        added.push(json!({ "instanceId": leaf.instance_id, "accountId": leaf.account_id }));
        recipients.push(leaf.instance_id);
        add.push(data);
    }
    let group_id = engine.random(16)?;
    engine.create_channel(&group_id, &channel)?;
    let others: Vec<&String> = channel.admins.iter().filter(|a| **a != me.account_id).collect();
    let mut request = json!({
        "kind": "channel",
        "mlsGroupId": B64.encode(&group_id),
        "memberAccountIds": others,
        "idempotencyKey": idempotency_key(engine, conversation_key)?,
    });
    let mut group_info = Value::Null;
    if add.is_empty() {
        group_info = Value::String(B64.encode(engine.group_info(&group_id)?));
    } else {
        let out = engine.commit(&group_id, &add, &[])?;
        let mut commit = json!({
            "newEpoch": out.epoch + 1,
            "kind": "member",
            "addedLeaves": added,
            "removedLeaves": [],
            "groupInfo": B64.encode(&out.group_info),
        });
        if let Some(welcome) = &out.welcome {
            commit["welcome"] = json!({ "payload": B64.encode(welcome), "recipients": recipients });
        }
        request["initialCommit"] = json!({
            "idempotencyKey": idempotency_key(engine, commit_key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        });
    }
    Ok(json!({
        "groupId": B64.encode(&group_id),
        "request": request,
        "groupInfo": group_info,
        "refused": refused,
    }))
}

/// The verified key packages of `claimed` (`ClaimedKeyPackage[]`) for devices of `accounts`, never this device's own, each
/// instance once: `(packages, addedLeaves, instance ids)`, and the instances `refused` (a package that does not name the
/// instance it was claimed for, of another account, or not in its account's verified list with that key).
#[allow(clippy::type_complexity)]
fn verified_packages(
    engine: &Engine,
    claimed: &[Value],
    accounts: &[String],
) -> Result<(Vec<Vec<u8>>, Vec<Value>, Vec<String>, Vec<String>), EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let (mut add, mut added, mut recipients, mut refused) = (vec![], vec![], vec![], vec![]);
    for item in claimed {
        let instance = item
            .get("instanceId")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("a claimed key package names its instanceId"))?;
        let data = item
            .get("data")
            .and_then(Value::as_str)
            .and_then(|d| B64.decode(d).ok())
            .ok_or_else(|| bad("a claimed key package's data is base64"))?;
        let leaf = engine.key_package_identity(&data).ok().filter(|leaf| {
            leaf.instance_id == instance
                && accounts.contains(&leaf.account_id)
                && !is_me(leaf, &me)
                && engine.directory.verifies(leaf)
                && !recipients.contains(&leaf.instance_id)
        });
        let Some(leaf) = leaf else {
            refused.push(instance.to_string());
            continue;
        };
        added.push(json!({ "instanceId": leaf.instance_id, "accountId": leaf.account_id }));
        recipients.push(leaf.instance_id);
        add.push(data);
    }
    Ok((add, added, recipients, refused))
}

/// A group conversation (rule 8), ready to post (`POST /v1/conversations` with `kind: "group"`): a new group naming this
/// device's account (its admin) and `accounts`, with a claimed key package of every verified device of them all but this
/// one. As [`prepare_direct`], a package is added only when it names the instance it was claimed for, belongs to one of
/// the group's accounts and is in that account's verified list; one that is not is `refused`, and an account none of
/// whose devices could be added stays in the roster, its devices joining later by external commit. The first commit
/// stays pending until the server answers.
pub fn prepare_group(
    engine: &mut Engine,
    accounts: &[String],
    name: &str,
    claimed: &[Value],
    conversation_key: Option<&str>,
    commit_key: Option<&str>,
) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let mut all: Vec<String> = accounts.to_vec();
    all.push(me.account_id.clone());
    let roster = Roster::group(&all, std::slice::from_ref(&me.account_id))?.named(name)?;
    let others: Vec<&String> = roster.accounts.iter().filter(|a| **a != me.account_id).collect();
    if others.is_empty() {
        return Err(bad("a group names another account"));
    }
    let (add, added, recipients, refused) = verified_packages(engine, claimed, &roster.accounts)?;
    let group_id = engine.random(16)?;
    engine.create_team(&group_id, &roster)?;
    let mut request = json!({
        "kind": "group",
        "mlsGroupId": B64.encode(&group_id),
        "memberAccountIds": others,
        "idempotencyKey": idempotency_key(engine, conversation_key)?,
    });
    let mut group_info = Value::Null;
    if add.is_empty() {
        group_info = Value::String(B64.encode(engine.group_info(&group_id)?));
    } else {
        let out = engine.commit(&group_id, &add, &[])?;
        let mut commit = json!({
            "newEpoch": out.epoch + 1,
            "kind": "member",
            "addedLeaves": added,
            "removedLeaves": [],
            "groupInfo": B64.encode(&out.group_info),
        });
        if let Some(welcome) = &out.welcome {
            commit["welcome"] = json!({ "payload": B64.encode(welcome), "recipients": recipients });
        }
        request["initialCommit"] = json!({
            "idempotencyKey": idempotency_key(engine, commit_key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        });
    }
    Ok(json!({
        "groupId": B64.encode(&group_id),
        "request": request,
        "groupInfo": group_info,
        "refused": refused,
    }))
}

/// An admin's commit setting a group's accounts to `accounts` and, when given, its admins to `admins` and its name to `name`
/// (rule 8), ready to
/// post (`POST /v1/conversations/:id/events`): a new account's verified devices in `claimed` are added, and an account
/// left out loses every leaf in the same commit; its `addedAccountIds` and `removedAccountIds` name both, so the server
/// changes the membership with it (a new account with no device yet included). Answers `{event, refused}`; the commit is
/// pending until the server answers (`mergePending`, or `clearPending` on `epoch_conflict`).
pub fn group_roster_commit(
    engine: &mut Engine,
    group_id: &[u8],
    accounts: &[String],
    admins: Option<&[String]>,
    name: Option<&str>,
    claimed: &[Value],
    key: Option<&str>,
) -> Result<Value, EngineError> {
    let current = engine
        .roster(group_id)?
        .filter(Roster::is_group)
        .ok_or_else(|| EngineError::InvalidState("the conversation is not a group".into()))?;
    let next = Roster::group(accounts, admins.unwrap_or(&current.admins))?.named(name.unwrap_or(&current.name))?;
    let joining: Vec<String> = next
        .accounts
        .iter()
        .filter(|a| !current.accounts.contains(a))
        .cloned()
        .collect();
    let leaving: Vec<String> = current
        .accounts
        .iter()
        .filter(|a| !next.accounts.contains(a))
        .cloned()
        .collect();
    let (add, added, recipients, refused) = verified_packages(engine, claimed, &joining)?;
    let (out, dropped) = engine.set_group_roster(group_id, &next, &add)?;
    let mut commit = json!({
        "newEpoch": out.epoch + 1,
        "kind": "member",
        "addedLeaves": added,
        "removedLeaves": dropped.iter().map(|l| l.instance_id.as_str()).collect::<Vec<_>>(),
        "groupInfo": B64.encode(&out.group_info),
    });
    if !joining.is_empty() {
        commit["addedAccountIds"] = json!(joining);
    }
    if !leaving.is_empty() {
        commit["removedAccountIds"] = json!(leaving);
    }
    if let Some(welcome) = &out.welcome {
        commit["welcome"] = json!({ "payload": B64.encode(welcome), "recipients": recipients });
    }
    Ok(json!({
        "event": {
            "idempotencyKey": idempotency_key(engine, key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        },
        "refused": refused,
    }))
}

/// What the engine knows of a group (rule 8): `{accounts, admins, admin, name}` (`admin`: this device's account is one),
/// or `null` for a conversation that is no group.
pub fn group_roster(engine: &Engine, group_id: &[u8]) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    Ok(match engine.roster(group_id)?.filter(Roster::is_group) {
        None => Value::Null,
        Some(r) => json!({
            "accounts": r.accounts,
            "admins": r.admins,
            "admin": r.is_admin(&me.account_id),
            "name": r.name,
        }),
    })
}

/// An admin's commit writing `admins` into the channel's extension, ready to post (`POST /v1/conversations/:id/events`);
/// pending until the server answers (`mergePending`, or `clearPending` on `epoch_conflict`).
pub fn channel_admins_commit(
    engine: &mut Engine,
    group_id: &[u8],
    admins: &[String],
    key: Option<&str>,
) -> Result<Value, EngineError> {
    let out = engine.set_channel_admins(group_id, admins)?;
    Ok(json!({
        "idempotencyKey": idempotency_key(engine, key)?,
        "kind": "mls_commit",
        "epoch": out.epoch,
        "payload": B64.encode(&out.commit),
        "commit": {
            "newEpoch": out.epoch + 1,
            "kind": "member",
            "addedLeaves": [],
            "removedLeaves": [],
            "groupInfo": B64.encode(&out.group_info),
        },
    }))
}

/// An admin's commit writing a private channel's approved members (`channelMembers`), ready to post: approving lets the
/// account's devices join by external commit; dropping an account (unfollowed, declined, removed) removes every leaf of
/// it in the same commit. Pending until the server answers (`mergePending`, or `clearPending` on `epoch_conflict`).
pub fn channel_members_commit(
    engine: &mut Engine,
    group_id: &[u8],
    members: &[String],
    key: Option<&str>,
) -> Result<Value, EngineError> {
    let (out, dropped) = engine.set_channel_members(group_id, members)?;
    let mut removed_accounts: Vec<&str> = dropped.iter().map(|l| l.account_id.as_str()).collect();
    removed_accounts.sort();
    removed_accounts.dedup();
    let mut commit = json!({
        "newEpoch": out.epoch + 1,
        "kind": "member",
        "addedLeaves": [],
        "removedLeaves": dropped.iter().map(|l| l.instance_id.as_str()).collect::<Vec<_>>(),
        "groupInfo": B64.encode(&out.group_info),
    });
    if !removed_accounts.is_empty() {
        commit["removedAccountIds"] = json!(removed_accounts);
    }
    Ok(json!({
        "idempotencyKey": idempotency_key(engine, key)?,
        "kind": "mls_commit",
        "epoch": out.epoch,
        "payload": B64.encode(&out.commit),
        "commit": commit,
    }))
}

/// What the engine knows of a channel group: `{channelId, admins, admin, dropped}` (`admin`: this device's account is
/// one), or `null` for a conversation that is no channel.
pub fn channel_info(engine: &Engine, group_id: &[u8]) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    Ok(match engine.channel(group_id)? {
        None => Value::Null,
        Some(c) => json!({
            "channelId": c.channel_id,
            "admins": c.admins,
            "members": c.members,
            "admin": c.is_admin(&me.account_id),
            "dropped": engine.channel_dropped(group_id),
        }),
    })
}

/// Adds to a group this device holds the devices it should hold and does not: a peer's devices after the peer left a
/// direct conversation and came back, an approved account's first device, or a new device of this account (ADR 0003, 3.1
/// and 4). `claimed` is the answer to `POST /v1/key-packages/claim` (`ClaimedKeyPackage[]`). A key package is added only
/// when it names the instance it was claimed for, that instance is in its account's verified list with that key, its
/// account is one the group admits (rule 7: a direct conversation's two accounts, a channel's admins and members; in a
/// group from before the roster, an account already in it, or the single other account of a tree that holds one), and
/// the instance holds no leaf yet; any other is `refused`. Answers `{event, refused}`, `event` null when nothing is added:
/// the member commit with its Welcome, pending until the server answers (`mergePending`, or `clearPending` on
/// `epoch_conflict`).
pub fn add_devices(
    engine: &mut Engine,
    group_id: &[u8],
    claimed: &[Value],
    key: Option<&str>,
) -> Result<Value, EngineError> {
    let members = engine.members(group_id)?;
    let admitted = engine.admitted(group_id)?;
    let held: Vec<(&str, &str)> = members
        .iter()
        .map(|m| (m.account_id.as_str(), m.instance_id.as_str()))
        .collect();
    let mut tree_accounts: Vec<String> = members.iter().map(|m| m.account_id.clone()).collect();
    tree_accounts.sort();
    tree_accounts.dedup();
    let mut add: Vec<Vec<u8>> = vec![];
    let mut added: Vec<Value> = vec![];
    let mut recipients: Vec<String> = vec![];
    let mut refused: Vec<String> = vec![];
    let mut newcomer: Option<String> = None;
    for item in claimed {
        let instance = item
            .get("instanceId")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("a claimed key package names its instanceId"))?;
        let data = item
            .get("data")
            .and_then(Value::as_str)
            .and_then(|d| B64.decode(d).ok())
            .ok_or_else(|| bad("a claimed key package's data is base64"))?;
        let leaf = engine.key_package_identity(&data).ok().filter(|leaf| {
            let account_ok = match &admitted {
                Some(accounts) => accounts.contains(&leaf.account_id),
                None => {
                    tree_accounts.contains(&leaf.account_id)
                        || (tree_accounts.len() == 1 && newcomer.as_ref().is_none_or(|n| *n == leaf.account_id))
                }
            };
            leaf.instance_id == instance
                && account_ok
                && !held.contains(&(leaf.account_id.as_str(), leaf.instance_id.as_str()))
                && engine.directory.verifies(leaf)
                && !recipients.contains(&leaf.instance_id)
        });
        let Some(leaf) = leaf else {
            refused.push(instance.to_string());
            continue;
        };
        if admitted.is_none() && !tree_accounts.contains(&leaf.account_id) {
            newcomer = Some(leaf.account_id.clone());
        }
        added.push(json!({ "instanceId": leaf.instance_id, "accountId": leaf.account_id }));
        recipients.push(leaf.instance_id);
        add.push(data);
    }
    if add.is_empty() {
        return Ok(json!({ "event": Value::Null, "refused": refused }));
    }
    let out = engine.commit(group_id, &add, &[])?;
    let mut commit = json!({
        "newEpoch": out.epoch + 1,
        "kind": "member",
        "addedLeaves": added,
        "removedLeaves": [],
        "groupInfo": B64.encode(&out.group_info),
    });
    if let Some(welcome) = &out.welcome {
        commit["welcome"] = json!({ "payload": B64.encode(welcome), "recipients": recipients });
    }
    Ok(json!({
        "event": {
            "idempotencyKey": idempotency_key(engine, key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        },
        "refused": refused,
    }))
}

/// Joins an existing conversation from its stored GroupInfo (`GET /v1/conversations/:id/group-info`) by external
/// commit: every leaf of its tree must be a verified device first. A device that already holds a leaf under its key
/// (it lost its state) resyncs. Answers the group id and the event to post (`POST /v1/conversations/:id/events`); the
/// join stays pending until the server answers (`mergePending`, or `clearPending` on `epoch_conflict`).
pub fn join_group(engine: &mut Engine, group_info: &[u8], key: Option<&str>) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let (group_id, _, leaves) = engine.group_info_leaves(group_info)?;
    // An external join of this group made before and never merged (the app stopped between making it and the server's
    // answer, or its post failed and nothing cleared it): drop it and join from this GroupInfo. If that earlier commit was
    // accepted after all, the tree holds this device's leaf and this join is a resync.
    if engine.has_pending_join(&group_id) {
        engine.clear_pending(&group_id)?;
    }
    if !engine.may_join(group_info)? {
        return Err(EngineError::JoinRefused(
            "this account is not one the conversation admits".into(),
        ));
    }
    let unverified = engine.directory.unverified(&leaves);
    if !unverified.is_empty() {
        return Err(EngineError::Unverified(unverified));
    }
    let resync = leaves.iter().any(|l| l.signature_public_key == me.signing_public_key);
    let (group_id, out) = engine.join_external(group_info, resync)?;
    let mut commit = json!({
        "newEpoch": out.epoch + 1,
        "kind": if resync { "resync" } else { "external" },
        "addedLeaves": [{ "instanceId": me.instance_id, "accountId": me.account_id }],
        "removedLeaves": [],
        "groupInfo": B64.encode(&out.group_info),
    });
    if resync {
        commit["removedLeaves"] = json!([me.instance_id]);
    }
    Ok(json!({
        "groupId": B64.encode(&group_id),
        "event": {
            "idempotencyKey": idempotency_key(engine, key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": commit,
        },
    }))
}

/// One application message for the group, ready to post: refused with `unverified` while a member's device is not in
/// a verified list (look its account up and seal again).
pub fn seal(engine: &mut Engine, group_id: &[u8], plaintext: &[u8], key: Option<&str>) -> Result<Value, EngineError> {
    if let Some(channel) = engine.channel(group_id)? {
        let me = engine.identity().ok_or(EngineError::NoIdentity)?;
        if !channel.is_admin(&me.account_id) && !is_reaction(plaintext) {
            return Err(EngineError::Forbidden("a follower sends only reactions".into()));
        }
    }
    let members = engine.members(group_id)?;
    let unverified = engine.directory.unverified(&members);
    if !unverified.is_empty() {
        return Err(EngineError::Unverified(unverified));
    }
    let epoch = engine.epoch(group_id)?;
    let ciphertext = engine.encrypt(group_id, plaintext)?;
    Ok(json!({
        "idempotencyKey": idempotency_key(engine, key)?,
        "kind": "app_message",
        "epoch": epoch,
        "payload": B64.encode(&ciphertext),
    }))
}

/// What [`revoked_leaves`] finds in a group, from this engine's verified lists alone.
struct Revocation {
    /// Leaves whose account has a verified list that does not hold them (that instance with that key): revoked devices,
    /// or devices the log never published. Never this device's own leaf.
    revoked: Vec<Leaf>,
    /// Accounts with leaves in the group and no verified list held: nothing is decided about them until they are looked
    /// up.
    unknown: Vec<String>,
    /// This device's own account's list is held and does not hold this device: it was revoked.
    self_revoked: bool,
    /// This device's own account is among the accounts that left.
    self_left: bool,
    /// The leaf that commits the removal: the lowest-index leaf that stays and is verified (in a channel, an admin's).
    elector: Option<Leaf>,
}

fn revoked_leaves(engine: &Engine, group_id: &[u8], left: &[String]) -> Result<Revocation, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let channel = engine.channel(group_id)?;
    let members = engine.members(group_id)?;
    let mut revoked = vec![];
    let mut unknown = vec![];
    let mut self_revoked = false;
    let self_left = left.contains(&me.account_id);
    let mut elector: Option<Leaf> = None;
    for leaf in members {
        let mine = leaf.account_id == me.account_id && leaf.instance_id == me.instance_id;
        if left.contains(&leaf.account_id) {
            // The account left the conversation (the server's `member_left`): every leaf of it goes. Taking out on the
            // server's word only takes out; it never brings anyone in.
            if !mine {
                revoked.push(leaf);
            }
        } else if engine.directory.list(&leaf.account_id).is_none() {
            unknown.push(leaf.account_id.clone());
        } else if !engine.directory.verifies(&leaf) {
            if mine {
                self_revoked = true;
            } else {
                revoked.push(leaf);
            }
        } else if channel.as_ref().is_none_or(|c| c.is_admin(&leaf.account_id))
            && elector.as_ref().is_none_or(|e| leaf.leaf_index < e.leaf_index)
        {
            elector = Some(leaf);
        }
    }
    unknown.sort();
    unknown.dedup();
    Ok(Revocation {
        revoked,
        unknown,
        self_revoked,
        self_left,
        elector,
    })
}

/// Removes from the group every leaf that is no longer a verified device (ADR 0003, 3.3): a device removed in Settings →
/// Devices leaves the log, and one member commits the Remove, which re-keys the group so the removed device reads nothing
/// after it. Run it when a verified list changes (`ktAcceptLookup` answering `change.removed`), on the server's
/// `instance_revoked` control event, and before sealing when `seal` answered `unverified` and the lookup still does not
/// list a leaf. `left` names accounts that left the conversation (the server's `member_left`): every leaf of theirs is
/// removed in the same commit, whatever the log says (it only takes out, never brings in; they come back by `addDevices`).
///
/// Which member commits is decided the same way on every device, so the group gets one commit and not one per member:
/// the **elector** is the lowest-index leaf that stays and is in a verified list (in a channel, an admin's leaf). A
/// device that is not the elector commits only with `force` (it must send now and cannot wait; two commits at once
/// are settled by the server's epoch check, the loser answered `epoch_conflict` → `clearPending`, then this again).
///
/// Answers, every time with `unverified` (accounts with leaves here and no verified list held: look them up and call
/// again, nothing about them is decided before):
/// - `{status: "clean"}`: no leaf to remove;
/// - `{status: "selfRevoked"}`: this device's own account's list does not hold it: it was removed, and it stops;
/// - `{status: "selfLeft"}`: this device's own account is among `left`: it left the conversation, and commits nothing;
/// - `{status: "waiting", removing, elector}`: another device commits it;
/// - `{status: "commit", removing, event}`: the commit to post (`POST /v1/conversations/:id/events`), pending until
///   the server answers (`mergePending`, or `clearPending` on `epoch_conflict`).
pub fn remove_revoked(
    engine: &mut Engine,
    group_id: &[u8],
    force: bool,
    left: &[String],
    key: Option<&str>,
) -> Result<Value, EngineError> {
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    let found = revoked_leaves(engine, group_id, left)?;
    let removing: Vec<Value> = found
        .revoked
        .iter()
        .map(|l| json!({ "instanceId": l.instance_id, "accountId": l.account_id }))
        .collect();
    if found.self_left {
        return Ok(json!({ "status": "selfLeft", "unverified": found.unknown }));
    }
    if found.self_revoked {
        return Ok(json!({ "status": "selfRevoked", "unverified": found.unknown }));
    }
    if found.revoked.is_empty() {
        return Ok(json!({ "status": "clean", "unverified": found.unknown }));
    }
    let elected = found
        .elector
        .as_ref()
        .is_some_and(|e| e.account_id == me.account_id && e.instance_id == me.instance_id);
    if !elected && !force {
        return Ok(json!({
            "status": "waiting",
            "removing": removing,
            "elector": found.elector.as_ref().map(sender_json),
            "unverified": found.unknown,
        }));
    }
    let indexes: Vec<u32> = found.revoked.iter().map(|l| l.leaf_index).collect();
    let out = engine.commit(group_id, &[], &indexes)?;
    let removed_ids: Vec<&str> = found.revoked.iter().map(|l| l.instance_id.as_str()).collect();
    Ok(json!({
        "status": "commit",
        "removing": removing,
        "unverified": found.unknown,
        "event": {
            "idempotencyKey": idempotency_key(engine, key)?,
            "kind": "mls_commit",
            "epoch": out.epoch,
            "payload": B64.encode(&out.commit),
            "commit": {
                "newEpoch": out.epoch + 1,
                "kind": "member",
                "addedLeaves": [],
                "removedLeaves": removed_ids,
                "groupInfo": B64.encode(&out.group_info),
            },
        },
    }))
}

/// A processed commit, every membership change it makes named (rule 7): the host shows `accountsAdded` and
/// `accountsRemoved` in the conversation, and the leaves are for the devices list.
pub fn commit_json(
    epoch: u64,
    removed_self: bool,
    added: &[Leaf],
    removed: &[Leaf],
    accounts_added: &[String],
    accounts_removed: &[String],
) -> Value {
    json!({
        "kind": "commit",
        "epoch": epoch,
        "removedSelf": removed_self,
        "added": added.iter().map(sender_json).collect::<Vec<_>>(),
        "removed": removed.iter().map(sender_json).collect::<Vec<_>>(),
        "accountsAdded": accounts_added,
        "accountsRemoved": accounts_removed,
    })
}

/// Whether `leaf` is this device: its account and its instance, both (an instance id alone names no device across accounts).
fn is_me(leaf: &Leaf, me: &crate::engine::IdentityInfo) -> bool {
    leaf.account_id == me.account_id && leaf.instance_id == me.instance_id
}

fn sender_json(leaf: &Leaf) -> Value {
    json!({ "leafIndex": leaf.leaf_index, "accountId": leaf.account_id, "instanceId": leaf.instance_id })
}

/// One event of the sync stream (`SyncDelivery.event`, a `ConversationEvent`) for the group `group_id` (the
/// conversation's `mlsGroupId`). Answers what it was:
///
/// - `{kind: "joined", groupId, unverified}`: a Welcome let this device in; `unverified` names accounts whose leaves the
///   verified lists do not hold yet (look them up: sealing waits for them);
/// - `{kind: "application", epoch, text?, plaintext, sender, message?}`: a message (`message` is the decoded app message
///   when the text is JSON);
/// - `{kind: "commit", epoch, removedSelf, added, removed, accountsAdded, accountsRemoved}` (`commit_json`: every
///   membership change named), `{kind: "proposal", epoch}`;
/// - `{kind: "dropped", epoch, sender}`: a channel's message from a non-admin that is not a reaction, thrown away;
/// - `{kind: "control", control}`: the server's own event;
/// - `{kind: "own"}`: this device's own event coming back (already applied when it was accepted).
///
/// A message from a future epoch is the `future_epoch` error: keep it and open it after the events before it.
pub fn open(
    engine: &mut Engine,
    group_id: Option<&[u8]>,
    event: &Value,
    extra: Option<&Admission>,
) -> Result<Value, EngineError> {
    let kind = event
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("an event names its kind"))?;
    let payload = event
        .get("payload")
        .and_then(Value::as_str)
        .and_then(|p| B64.decode(p).ok())
        .ok_or_else(|| bad("an event's payload is base64"))?;
    if kind == "control" {
        let control: Value = serde_json::from_slice(&payload).map_err(|_| bad("a control payload is JSON"))?;
        return Ok(json!({ "kind": "control", "control": control }));
    }
    let me = engine.identity().ok_or(EngineError::NoIdentity)?;
    if kind == "mls_welcome" {
        let joined = engine.join_welcome(&payload)?;
        if let Some(expected) = group_id {
            if expected != joined.as_slice() {
                engine.delete_group(&joined)?;
                return Err(EngineError::Decrypt("the Welcome is for another group".into()));
            }
        }
        let members = engine.members(&joined)?;
        return Ok(json!({
            "kind": "joined",
            "groupId": B64.encode(&joined),
            "unverified": engine.directory.unverified(&members),
        }));
    }
    let group_id = group_id.ok_or_else(|| bad("a group event needs the conversation's groupId"))?;
    let rule = admission(engine, extra);
    // "Own" is what the message itself says, never the server's `senderInstanceId`: a message is this device's when its
    // sender data names this device's own leaf (`Processed::Own`). A handshake from an epoch already left is stale whoever
    // sent it; it is only called `own` when the server's labels name this very device, account and instance, since this
    // device merged its own commits when they were accepted.
    let processed = match engine.process(group_id, &payload, Some(&rule)) {
        Err(EngineError::StaleEpoch { .. })
            if event.get("senderInstanceId").and_then(Value::as_str) == Some(me.instance_id.as_str())
                && event.get("senderAccountId").and_then(Value::as_str) == Some(me.account_id.as_str()) =>
        {
            return Ok(json!({ "kind": "own" }));
        }
        other => other?,
    };
    Ok(match processed {
        Processed::Own { epoch } => json!({ "kind": "own", "epoch": epoch }),
        Processed::Application {
            plaintext,
            epoch,
            sender,
        } => {
            let text = String::from_utf8(plaintext.clone()).ok();
            let message = text
                .as_deref()
                .and_then(|t| serde_json::from_str::<Value>(t).ok())
                .filter(Value::is_object);
            json!({
                "kind": "application",
                "epoch": epoch,
                "plaintext": B64.encode(&plaintext),
                "text": text,
                "sender": sender.as_ref().map(sender_json),
                "message": message,
            })
        }
        Processed::Commit {
            epoch,
            removed_self,
            added,
            removed,
            accounts_added,
            accounts_removed,
        } => commit_json(
            epoch,
            removed_self,
            &added,
            &removed,
            &accounts_added,
            &accounts_removed,
        ),
        Processed::Proposal { epoch } => json!({ "kind": "proposal", "epoch": epoch }),
        Processed::Dropped { epoch, sender } => {
            json!({ "kind": "dropped", "epoch": epoch, "sender": sender.as_ref().map(sender_json) })
        }
    })
}
