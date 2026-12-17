//! The engine's one boundary: a JSON request in, a JSON reply out, bytes as standard base64.
//!
//! Every host calls this and nothing else (WASM on the web, JNI on Android, the C ABI on iOS), so the
//! three bindings are one function each and a Bloom `extern native` interface carries plain strings.
//!
//! A request is `{"op": "<name>", ...}`; a reply is `{"ok": <value>}` or
//! `{"error": {"code": "<code>", "message": "..."}}` with the codes of [`EngineError::code`]. The ops:
//!
//! | op | request | `ok` |
//! | --- | --- | --- |
//! | `createIdentity` | `accountId`, `instanceId`, optional `signingPrivateKey` + `signingPublicKey` | `{accountId, instanceId, signingPublicKey}` |
//! | `identity` | | the same, or `null` |
//! | `keyPackages` | `count` | `[{ref, wire}]` |
//! | `createGroup` | `groupId` | `null` |
//! | `commit` | `groupId`, `add` (key package wires), `remove` (leaf indexes) | `{commit, welcome?, groupInfo, epoch}` |
//! | `mergePending` / `clearPending` | `groupId` | the new epoch / `null` |
//! | `groupInfo` | `groupId` | base64 |
//! | `welcomeRefs` | `welcome` | `[base64]` |
//! | `joinWelcome` | `welcome` | the group id |
//! | `joinExternal` | `groupInfo`, `resync` | `{groupId, commit, groupInfo, epoch}` |
//! | `encrypt` | `groupId`, `plaintext` (base64) or `text` (UTF-8) | base64 |
//! | `process` | `groupId`, `message`, optional `trusted` (`{accountId: [{id, signingPublicKey}]}`) | `{kind, epoch, plaintext?, text?, sender?}`, or a commit's `messaging::commit_json` |
//! | `deleteGroup` | `groupId` | `null` |
//! | `members` | `groupId` | `[{leafIndex, accountId, instanceId, signaturePublicKey}]` |
//! | `epoch` / `ownLeafIndex` / `isActive` | `groupId` | number / number / bool |
//! | `groups` | | `[base64]` |
//! | `exportState` | | base64: the state in the clear; tests and the bench only (built with `cleartext-state`) |
//! | `prepareDevice` | | `{signingPublicKey, transferPublicKey}`: the device's keys before `POST /v1/devices` names it |
//! | `transferKey` | | the X25519 transfer public key (base64) |
//! | `historySeal` | `instanceId`, `text` | base64: `text` sealed (HPKE) to that device's transfer key, which this account's verified list holds; another account's device or this one is `forbidden` |
//! | `historyOpen` | `sealed` | the text another device of this account sealed to this one, or `decrypt` |
//! | `signRequest` | `method`, `target` (path and query), `timestampMs`, optional `body` (the exact text) | the three `X-Allo-*` headers |
//! | `signSocket` | `timestampMs` | `{instanceId, timestamp, signature}` (`SocketAuth`) |
//! | `keyPackageUpload` | `count` (1 to 50) | the body of `PUT /v1/key-packages` |
//! | `ktTrustEpoch` | the answer of `GET /v1/kt/epoch` | the newest trusted epoch; its keys must be Allo's (`kt-log.json`); a newer epoch is `kt_behind` until audited |
//! | `ktAudit` | the answer of `GET /v1/kt/audit?from=<head>&to=…` (`proof`, `epochs`) | the newest trusted epoch, moved along the append-only proof |
//! | `ktAcceptLookup` | `account` and the answer of `GET /v1/kt/lookup/:account` | `{list: {epoch, version, devices}, change: {first, added, removed}}` |
//! | `ktAcceptHistory` | `account` and the answer of `GET /v1/kt/history/:account` | `[{epoch, version, devices}]`, newest first: every version of the list (self-monitoring) |
//! | `ktUseLog` | `vrfPublicKey`, `signingPublicKey` | `null`; tests only (built with `test-log`): run against a test's own log |
//! | `verifiedDevices` | `account` | `{epoch, version, devices}` or `null` |
//! | `prepareDirect` | `peer`, `claimed` (the claim's `keyPackages`), optional `conversationKey`, `commitKey` | `{groupId, request, groupInfo, refused}` |
//! | `joinGroup` | `groupInfo` (base64), optional `key` | `{groupId, event}` |
//! | `addDevices` | `groupId`, `claimed` (the claim's `keyPackages`), optional `key` | `{event, refused}`: the member commit adding the verified devices the group admits and lacks (`messaging::add_devices`) |
//! | `removeRevoked` | `groupId`, optional `force`, `left` (accounts that left), `key` | `{status: clean \| selfRevoked \| selfLeft \| waiting \| commit, removing?, elector?, event?, unverified}` (`messaging::remove_revoked`) |
//! | `seal` | `groupId`, `text` or `plaintext`, optional `key` | the event to post (`SubmitEventRequest`) |
//! | `open` | optional `groupId`, `event` (`ConversationEvent`), optional `trusted` | `{kind, ...}` (`messaging::open`) |
//! | `exportSealed` | `storageKey` (32 bytes, base64) | the state sealed with AES-256-GCM (base64): what the host may write to disk |
//! | `setAppData` / `appData` | `data` (text) / | `null` / the text: the host's own record, sealed with the state |
//! | `prepareChannel` | `channelId`, `admins` (account ids, this one among them), `claimed`, optional `conversationKey`, `commitKey` | `{groupId, request, groupInfo, refused}` (ADR 0004, 5) |
//! | `channelAdmins` | `groupId`, `admins`, optional `key` | the commit event to post (an admin's) |
//! | `channelInfo` | `groupId` | `{channelId, admins, members, admin, dropped}` or `null` (`members: null` in a channel from before the list) |
//! | `channelMembers` | `groupId`, `members` (approved followers' accounts), optional `key` | the commit event to post (an admin's): approved accounts' devices may join, a dropped account's leaves are removed |
//! | `prepareGroup` | `accounts` (the other accounts), optional `name`, `claimed`, optional `conversationKey`, `commitKey` | `{groupId, request, groupInfo, refused}`: a group whose admin this account is (rule 8) |
//! | `groupRoster` | `groupId`, `accounts` (the whole new list, this account in it), optional `admins`, `name`, `claimed` (new accounts' devices), `key` | `{event, refused}`: an admin's commit; a new account's verified devices are added, a dropped account's leaves removed |
//! | `groupMembers` | `groupId` | `{accounts, admins, admin, name}` or `null` for a conversation that is no group |
//! | `restoreSealed` | `storageKey`, `sealed` | `null`: this session's engine is now the sealed one (`decrypt` when it does not open) |
//! | `fileKey` | | a fresh 32-byte file key (base64), for one attachment (ADR 0005) |
//! | `fileSeal` | `key`, `index`, `last`, `plaintext` (one chunk, at most 8 MiB) | the sealed chunk (base64): `plaintext + 16` bytes |
//! | `fileOpen` | `key`, `index`, `last`, `ciphertext` (one sealed chunk) | the chunk's plaintext (base64), or `decrypt` |
//!
//! `unverified` errors carry `accounts`: the accounts whose devices to look up in Key Transparency before trying again.
//! `kt_behind` errors carry `head` and `wanted`: audit from `head` to `wanted` (`ktAudit`) and try again.
//!
//! A new engine with a saved state is [`Session::from_state`] (the hosts' `importState`).

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Map, Value};

use crate::directory::Directory;
use crate::engine::{Admission, Engine, EngineError, IdentityInfo, Leaf, Processed};
use crate::file;
use crate::messaging;

/// An engine behind the JSON boundary.
pub struct Session {
    pub engine: Engine,
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

fn bad(what: &str) -> EngineError {
    EngineError::InvalidState(format!("bad request: {what}"))
}

fn field<'a>(req: &'a Map<String, Value>, name: &str) -> Result<&'a Value, EngineError> {
    req.get(name).ok_or_else(|| bad(&format!("missing `{name}`")))
}

fn text<'a>(req: &'a Map<String, Value>, name: &str) -> Result<&'a str, EngineError> {
    field(req, name)?
        .as_str()
        .ok_or_else(|| bad(&format!("`{name}` is not a string")))
}

fn bytes(req: &Map<String, Value>, name: &str) -> Result<Vec<u8>, EngineError> {
    B64.decode(text(req, name)?)
        .map_err(|_| bad(&format!("`{name}` is not base64")))
}

fn bytes_list(req: &Map<String, Value>, name: &str) -> Result<Vec<Vec<u8>>, EngineError> {
    match req.get(name) {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| {
                v.as_str()
                    .and_then(|s| B64.decode(s).ok())
                    .ok_or_else(|| bad(&format!("`{name}` holds a value that is not base64")))
            })
            .collect(),
        Some(_) => Err(bad(&format!("`{name}` is not a list"))),
    }
}

fn strings(req: &Map<String, Value>, name: &str) -> Result<Vec<String>, EngineError> {
    field(req, name)?
        .as_array()
        .ok_or_else(|| bad(&format!("`{name}` is not a list")))?
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_string)
                .ok_or_else(|| bad(&format!("`{name}` holds a value that is not a string")))
        })
        .collect()
}

fn number(req: &Map<String, Value>, name: &str) -> Result<u64, EngineError> {
    field(req, name)?
        .as_u64()
        .ok_or_else(|| bad(&format!("`{name}` is not a whole number")))
}

fn flag(req: &Map<String, Value>, name: &str) -> Result<bool, EngineError> {
    field(req, name)?
        .as_bool()
        .ok_or_else(|| bad(&format!("`{name}` is not a boolean")))
}

fn b64(bytes: &[u8]) -> Value {
    Value::String(B64.encode(bytes))
}

fn identity_json(i: &IdentityInfo) -> Value {
    json!({
        "accountId": i.account_id,
        "instanceId": i.instance_id,
        "signingPublicKey": B64.encode(&i.signing_public_key),
    })
}

fn leaf_json(l: &Leaf) -> Value {
    json!({
        "leafIndex": l.leaf_index,
        "accountId": l.account_id,
        "instanceId": l.instance_id,
        "signaturePublicKey": B64.encode(&l.signature_public_key),
    })
}

fn admission(req: &Map<String, Value>) -> Result<Option<Admission>, EngineError> {
    let Some(trusted) = req.get("trusted") else {
        return Ok(None);
    };
    if trusted.is_null() {
        return Ok(None);
    }
    let accounts = trusted.as_object().ok_or_else(|| bad("`trusted` is not an object"))?;
    let mut out = Admission::default();
    for (account, instances) in accounts {
        let list = instances.as_array().ok_or_else(|| bad("`trusted` lists are arrays"))?;
        let mut parsed = Vec::with_capacity(list.len());
        for item in list {
            let item = item.as_object().ok_or_else(|| bad("a trusted instance is an object"))?;
            parsed.push((text(item, "id")?.to_string(), bytes(item, "signingPublicKey")?));
        }
        out.trusted.insert(account.clone(), parsed);
    }
    Ok(Some(out))
}

impl Session {
    pub fn new() -> Self {
        Self { engine: Engine::new() }
    }

    /// A session over a state in the clear (`Engine::export_state`; only a test build exports one).
    pub fn from_state(state: &[u8]) -> Result<Self, EngineError> {
        Ok(Self {
            engine: Engine::import_state(state)?,
        })
    }

    /// One request, one reply (never panics on bad input; a reply always comes back).
    pub fn handle(&mut self, request: &str) -> String {
        let reply = match serde_json::from_str::<Value>(request) {
            Ok(Value::Object(req)) => self.dispatch(&req),
            _ => Err(bad("not a JSON object")),
        };
        match reply {
            Ok(value) => json!({ "ok": value }).to_string(),
            Err(EngineError::Unverified(accounts)) => {
                let e = EngineError::Unverified(accounts.clone());
                json!({ "error": { "code": e.code(), "message": e.to_string(), "accounts": accounts } }).to_string()
            }
            Err(EngineError::KtBehind { head, wanted }) => {
                let e = EngineError::KtBehind { head, wanted };
                json!({ "error": { "code": e.code(), "message": e.to_string(), "head": head, "wanted": wanted } })
                    .to_string()
            }
            Err(e) => json!({ "error": { "code": e.code(), "message": e.to_string() } }).to_string(),
        }
    }

    fn dispatch(&mut self, req: &Map<String, Value>) -> Result<Value, EngineError> {
        let e = &mut self.engine;
        match text(req, "op")? {
            "createIdentity" => {
                let key = match (req.get("signingPrivateKey"), req.get("signingPublicKey")) {
                    (Some(Value::String(_)), Some(Value::String(_))) => {
                        Some((bytes(req, "signingPrivateKey")?, bytes(req, "signingPublicKey")?))
                    }
                    _ => None,
                };
                let info = e.create_identity(text(req, "accountId")?, text(req, "instanceId")?, key)?;
                let mut out = identity_json(&info);
                out["transferPublicKey"] = b64(&e.transfer_public_key()?);
                Ok(out)
            }
            "identity" => Ok(e.identity().map(|i| identity_json(&i)).unwrap_or(Value::Null)),
            "keyPackages" => {
                let count = field(req, "count")?
                    .as_u64()
                    .ok_or_else(|| bad("`count` is not a number"))?;
                if count == 0 || count > 1000 {
                    return Err(bad("`count` is 1 to 1000"));
                }
                let out = e.key_packages(count as usize)?;
                Ok(Value::Array(
                    out.iter()
                        .map(|k| json!({ "ref": B64.encode(&k.key_package_ref), "wire": B64.encode(&k.wire) }))
                        .collect(),
                ))
            }
            "createGroup" => {
                e.create_group(&bytes(req, "groupId")?)?;
                Ok(Value::Null)
            }
            "commit" => {
                let remove = match req.get("remove") {
                    None | Some(Value::Null) => vec![],
                    Some(Value::Array(items)) => items
                        .iter()
                        .map(|v| {
                            v.as_u64()
                                .map(|n| n as u32)
                                .ok_or_else(|| bad("`remove` holds leaf indexes"))
                        })
                        .collect::<Result<_, _>>()?,
                    Some(_) => return Err(bad("`remove` is not a list")),
                };
                let out = e.commit(&bytes(req, "groupId")?, &bytes_list(req, "add")?, &remove)?;
                Ok(json!({
                    "commit": B64.encode(&out.commit),
                    "welcome": out.welcome.as_deref().map(|w| B64.encode(w)),
                    "groupInfo": B64.encode(&out.group_info),
                    "epoch": out.epoch,
                }))
            }
            "mergePending" => Ok(json!(e.merge_pending(&bytes(req, "groupId")?)?)),
            "clearPending" => {
                e.clear_pending(&bytes(req, "groupId")?)?;
                Ok(Value::Null)
            }
            "groupInfo" => Ok(b64(&e.group_info(&bytes(req, "groupId")?)?)),
            "welcomeRefs" => {
                let refs = e.welcome_refs(&bytes(req, "welcome")?)?;
                Ok(Value::Array(refs.iter().map(|r| b64(r)).collect()))
            }
            "joinWelcome" => Ok(b64(&e.join_welcome(&bytes(req, "welcome")?)?)),
            "joinExternal" => {
                let resync = req.get("resync").and_then(Value::as_bool).unwrap_or(false);
                let (group_id, out) = e.join_external(&bytes(req, "groupInfo")?, resync)?;
                Ok(json!({
                    "groupId": B64.encode(&group_id),
                    "commit": B64.encode(&out.commit),
                    "groupInfo": B64.encode(&out.group_info),
                    "epoch": out.epoch,
                }))
            }
            "encrypt" => {
                // `text` (UTF-8) or `plaintext` (base64 bytes).
                let plaintext = match req.get("text") {
                    Some(Value::String(t)) => t.as_bytes().to_vec(),
                    _ => bytes(req, "plaintext")?,
                };
                Ok(b64(&e.encrypt(&bytes(req, "groupId")?, &plaintext)?))
            }
            "process" => {
                let admission = admission(req)?;
                let out = e.process(&bytes(req, "groupId")?, &bytes(req, "message")?, admission.as_ref())?;
                Ok(match out {
                    Processed::Application {
                        plaintext,
                        epoch,
                        sender,
                    } => json!({
                        "kind": "application",
                        "epoch": epoch,
                        "plaintext": B64.encode(&plaintext),
                        "text": std::str::from_utf8(&plaintext).ok(),
                        "sender": sender.as_ref().map(leaf_json),
                    }),
                    Processed::Commit {
                        epoch,
                        removed_self,
                        added,
                        removed,
                        accounts_added,
                        accounts_removed,
                    } => messaging::commit_json(
                        epoch,
                        removed_self,
                        &added,
                        &removed,
                        &accounts_added,
                        &accounts_removed,
                    ),
                    Processed::Proposal { epoch } => json!({ "kind": "proposal", "epoch": epoch }),
                    Processed::Dropped { epoch, sender } => json!({
                        "kind": "dropped",
                        "epoch": epoch,
                        "sender": sender.as_ref().map(leaf_json),
                    }),
                    Processed::Own { epoch } => json!({ "kind": "own", "epoch": epoch }),
                })
            }
            "deleteGroup" => {
                e.delete_group(&bytes(req, "groupId")?)?;
                Ok(Value::Null)
            }
            "members" => Ok(Value::Array(
                e.members(&bytes(req, "groupId")?)?.iter().map(leaf_json).collect(),
            )),
            "epoch" => Ok(json!(e.epoch(&bytes(req, "groupId")?)?)),
            "ownLeafIndex" => Ok(json!(e.own_leaf_index(&bytes(req, "groupId")?)?)),
            "isActive" => Ok(json!(e.is_active(&bytes(req, "groupId")?)?)),
            "groups" => Ok(Value::Array(e.group_ids().iter().map(|g| b64(g)).collect())),
            #[cfg(feature = "cleartext-state")]
            "exportState" => Ok(b64(&e.export_state())),
            "setAppData" => {
                e.app_data = text(req, "data")?.as_bytes().to_vec();
                Ok(Value::Null)
            }
            "appData" => Ok(Value::String(String::from_utf8_lossy(&e.app_data).into_owned())),
            "exportSealed" => Ok(b64(&e.export_sealed(&bytes(req, "storageKey")?)?)),
            "restoreSealed" => {
                *e = Engine::import_sealed(&bytes(req, "storageKey")?, &bytes(req, "sealed")?)?;
                Ok(Value::Null)
            }
            "prepareDevice" => {
                let (sign, transfer) = e.prepare_device()?;
                Ok(json!({ "signingPublicKey": B64.encode(sign), "transferPublicKey": B64.encode(transfer) }))
            }
            "transferKey" => Ok(b64(&e.transfer_public_key()?)),
            "historySeal" => Ok(b64(
                &e.history_seal(text(req, "instanceId")?, text(req, "text")?.as_bytes())?
            )),
            "historyOpen" => {
                let opened = e.history_open(&bytes(req, "sealed")?)?;
                Ok(Value::String(
                    String::from_utf8(opened).map_err(|_| bad("history is UTF-8 text"))?,
                ))
            }
            "signRequest" => {
                let body = req.get("body").and_then(Value::as_str).unwrap_or("");
                messaging::sign_request(
                    e,
                    text(req, "method")?,
                    text(req, "target")?,
                    number(req, "timestampMs")?,
                    body,
                )
            }
            "signSocket" => messaging::sign_socket(e, number(req, "timestampMs")?),
            "keyPackageUpload" => messaging::key_package_upload(e, number(req, "count")? as usize),
            "ktTrustEpoch" => {
                let head = e.directory.trust_epoch(
                    &bytes(req, "vrfPublicKey")?,
                    &bytes(req, "signingPublicKey")?,
                    number(req, "epoch")?,
                    &bytes(req, "rootHash")?,
                    &bytes(req, "signature")?,
                )?;
                Ok(json!(head))
            }
            "ktAudit" => {
                let epochs = match req.get("epochs") {
                    Some(Value::Array(items)) => items
                        .iter()
                        .map(|v| {
                            let o = v.as_object().ok_or_else(|| bad("`epochs` holds signed epochs"))?;
                            Ok((number(o, "epoch")?, bytes(o, "rootHash")?, bytes(o, "signature")?))
                        })
                        .collect::<Result<Vec<_>, EngineError>>()?,
                    _ => return Err(bad("`epochs` is a list")),
                };
                Ok(json!(e.directory.audit(&epochs, &bytes(req, "proof")?)?))
            }
            "ktAcceptHistory" => {
                let versions = e.directory.accept_history(
                    text(req, "account")?,
                    number(req, "epoch")?,
                    &bytes(req, "rootHash")?,
                    &bytes(req, "signature")?,
                    &bytes(req, "proof")?,
                )?;
                Ok(Value::Array(versions.iter().map(Directory::list_json).collect()))
            }
            #[cfg(feature = "test-log")]
            "ktUseLog" => {
                e.directory
                    .use_log(&bytes(req, "vrfPublicKey")?, &bytes(req, "signingPublicKey")?)?;
                Ok(Value::Null)
            }
            "ktAcceptLookup" => {
                let (list, change) = e.directory.accept_lookup(
                    text(req, "account")?,
                    number(req, "epoch")?,
                    &bytes(req, "rootHash")?,
                    &bytes(req, "signature")?,
                    &bytes(req, "proof")?,
                )?;
                Ok(json!({ "list": Directory::list_json(&list), "change": Directory::change_json(&change) }))
            }
            "verifiedDevices" => Ok(e
                .directory
                .list(text(req, "account")?)
                .map(Directory::list_json)
                .unwrap_or(Value::Null)),
            "prepareDirect" => {
                let claimed = match req.get("claimed") {
                    Some(Value::Array(items)) => items.clone(),
                    _ => return Err(bad("`claimed` is a list")),
                };
                messaging::prepare_direct(
                    e,
                    text(req, "peer")?,
                    &claimed,
                    req.get("conversationKey").and_then(Value::as_str),
                    req.get("commitKey").and_then(Value::as_str),
                )
            }
            "prepareChannel" => {
                let claimed = match req.get("claimed") {
                    Some(Value::Array(items)) => items.clone(),
                    None | Some(Value::Null) => vec![],
                    _ => return Err(bad("`claimed` is a list")),
                };
                messaging::prepare_channel(
                    e,
                    text(req, "channelId")?,
                    &strings(req, "admins")?,
                    &claimed,
                    req.get("conversationKey").and_then(Value::as_str),
                    req.get("commitKey").and_then(Value::as_str),
                )
            }
            "prepareGroup" => {
                let claimed = match req.get("claimed") {
                    Some(Value::Array(items)) => items.clone(),
                    None | Some(Value::Null) => vec![],
                    _ => return Err(bad("`claimed` is a list")),
                };
                messaging::prepare_group(
                    e,
                    &strings(req, "accounts")?,
                    req.get("name").and_then(Value::as_str).unwrap_or(""),
                    &claimed,
                    req.get("conversationKey").and_then(Value::as_str),
                    req.get("commitKey").and_then(Value::as_str),
                )
            }
            "groupRoster" => {
                let claimed = match req.get("claimed") {
                    Some(Value::Array(items)) => items.clone(),
                    None | Some(Value::Null) => vec![],
                    _ => return Err(bad("`claimed` is a list")),
                };
                let admins = match req.get("admins") {
                    None | Some(Value::Null) => None,
                    Some(_) => Some(strings(req, "admins")?),
                };
                messaging::group_roster_commit(
                    e,
                    &bytes(req, "groupId")?,
                    &strings(req, "accounts")?,
                    admins.as_deref(),
                    req.get("name").and_then(Value::as_str),
                    &claimed,
                    req.get("key").and_then(Value::as_str),
                )
            }
            "groupMembers" => messaging::group_roster(e, &bytes(req, "groupId")?),
            "channelAdmins" => messaging::channel_admins_commit(
                e,
                &bytes(req, "groupId")?,
                &strings(req, "admins")?,
                req.get("key").and_then(Value::as_str),
            ),
            "channelInfo" => messaging::channel_info(e, &bytes(req, "groupId")?),
            "channelMembers" => messaging::channel_members_commit(
                e,
                &bytes(req, "groupId")?,
                &strings(req, "members")?,
                req.get("key").and_then(Value::as_str),
            ),
            "joinGroup" => messaging::join_group(e, &bytes(req, "groupInfo")?, req.get("key").and_then(Value::as_str)),
            "addDevices" => {
                let claimed = match req.get("claimed") {
                    Some(Value::Array(items)) => items.clone(),
                    _ => return Err(bad("`claimed` is a list")),
                };
                messaging::add_devices(
                    e,
                    &bytes(req, "groupId")?,
                    &claimed,
                    req.get("key").and_then(Value::as_str),
                )
            }
            "removeRevoked" => messaging::remove_revoked(
                e,
                &bytes(req, "groupId")?,
                req.get("force").and_then(Value::as_bool).unwrap_or(false),
                &match req.get("left") {
                    None | Some(Value::Null) => vec![],
                    _ => strings(req, "left")?,
                },
                req.get("key").and_then(Value::as_str),
            ),
            "seal" => {
                let plaintext = match req.get("text") {
                    Some(Value::String(t)) => t.as_bytes().to_vec(),
                    _ => bytes(req, "plaintext")?,
                };
                messaging::seal(
                    e,
                    &bytes(req, "groupId")?,
                    &plaintext,
                    req.get("key").and_then(Value::as_str),
                )
            }
            "open" => {
                let group_id = match req.get("groupId") {
                    Some(Value::String(_)) => Some(bytes(req, "groupId")?),
                    _ => None,
                };
                let extra = admission(req)?;
                messaging::open(e, group_id.as_deref(), field(req, "event")?, extra.as_ref())
            }
            "fileKey" => Ok(b64(&file::new_key()?)),
            "fileSeal" => Ok(b64(&file::seal_chunk(
                &bytes(req, "key")?,
                number(req, "index")?,
                flag(req, "last")?,
                &bytes(req, "plaintext")?,
            )?)),
            "fileOpen" => Ok(b64(&file::open_chunk(
                &bytes(req, "key")?,
                number(req, "index")?,
                flag(req, "last")?,
                &bytes(req, "ciphertext")?,
            )?)),
            other => Err(bad(&format!("unknown op `{other}`"))),
        }
    }
}
