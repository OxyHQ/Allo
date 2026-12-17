//! The MLS engine: one instance's identity and its groups, on OpenMLS (ADR 0003, section 2).
//!
//! The wire format of the new system (no compatibility with the retired `@allo/core` groups, which are
//! deleted at the switch):
//! - RFC 9420 MLS, ciphersuite 1, `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (the one every MLS stack
//!   ships and the smallest; a post-quantum suite is a later, per-group choice);
//! - a basic credential whose identity is `accountId:instanceId` (UTF-8), signed by the instance's
//!   long-lived Ed25519 key, which every key package and leaf of the instance reuses; the server binds that
//!   key to the device, and the account's Key Transparency entry lists it (ADR 0003, 3.2);
//! - commits and application messages as `PrivateMessage` (the server sees an epoch, never a proposal),
//!   external commits as `PublicMessage`;
//! - every commit carries the ratchet tree in its Welcome and publishes a GroupInfo with `external_pub`
//!   and the ratchet tree, so a device with no leaf joins by external commit;
//! - application messages padded to a multiple of 256 bytes.
//!
//! The engine's rules, as code:
//! 1. epoch gating: a message from a future epoch is [`EngineError::FutureEpoch`], the group untouched;
//! 2. pending commit: [`Engine::commit`] and [`Engine::join_external`] leave the commit pending until the
//!    host says the server accepted it ([`Engine::merge_pending`]) or refused it ([`Engine::clear_pending`]);
//! 3. every commit publishes its epoch's GroupInfo;
//! 4. admission before processing: an external commit is merged only when its joiner is an instance of
//!    the account's verified chain carrying that signing key, and it removes nothing but the joiner's own
//!    former leaf (a resync). OpenMLS's `StagedCommit` shows the joiner before the merge;
//! 5. a resync that replaces our own leaf reports `removed_self`;
//! 6. a channel (ADR 0004, 5): a group whose GroupContext carries the `allo-channel` extension
//!    (`{channelId, admins}`). Only an admin's commits and proposals are processed (a follower's device does nothing
//!    but its own external join or resync); the extension stays, with its channel id, and changes only by an admin's
//!    commit; an application message from a non-admin is opened only when it is a `reaction`, anything else is
//!    dropped and counted; and a non-admin seals only reactions.
//! 7. who may be in a group (the ghost-joiner rule): a group's context names the accounts it admits (a direct
//!    conversation's two accounts, for good; a channel's admins and approved members); a commit adding, or an external
//!    commit joining, a device of any other account is refused, whoever signs it, and so is a Welcome into such a tree.
//!    A group from before the roster admits an external joiner only for an account that already holds a leaf, or as
//!    the second account of a tree that holds one. Every commit names the leaves and accounts it adds and removes.
//! 8. a group (a conversation of several accounts where every member posts): its context names its accounts and, among
//!    them, its admins. A commit that changes either list is processed only when an admin's device signed it, and the
//!    group stays a group; with rule 7, an account it drops loses every leaf in the same commit. Any member's device
//!    keeps a member's devices in (adds a verified device, removes a revoked one), as in a direct conversation.
//!
//! The engine is sans-I/O: it opens no socket, file or URL. Its whole state (the identity and OpenMLS's
//! storage) is [`Engine::export_state`] / [`Engine::import_state`], which the host keeps encrypted.

use std::collections::{HashMap, HashSet};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use openmls::prelude::tls_codec::{Deserialize as _, Serialize as _};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::crypto::OpenMlsCrypto;
use openmls_traits::random::OpenMlsRand;
use openmls_traits::signatures::Signer;
use openmls_traits::types::{AeadType, HashType, HpkeAeadType, HpkeCiphertext, HpkeConfig, HpkeKdfType, HpkeKemType};

use crate::directory::Directory;

/// Ciphersuite 1, the one every group uses.
pub const CIPHERSUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

/// Application messages are padded to a multiple of this, so a short message's length says little.
pub const PADDING: usize = 256;

/// Past epochs whose application keys are kept, so a message sent just before a commit still opens.
pub const MAX_PAST_EPOCHS: usize = 4;

/// The `allo-channel` GroupContext extension's type (RFC 9420's private-use range), ADR 0004 section 5. Every leaf
/// advertises it in its capabilities and a channel group requires it, so a device that could not keep the channel's
/// rules cannot be in one. A conversation that is no channel carries its roster under the same type (`Roster`): every
/// leaf already supports it, and an engine that predates the roster reads no channel there and keeps it as it is.
pub const CHANNEL_EXTENSION_TYPE: u16 = 0xF0A1;

/// The most admins one channel's extension names.
pub const MAX_CHANNEL_ADMINS: usize = 100;

/// The most approved members one private channel's extension names (ADR 0004, 5: 2,000 followers).
pub const MAX_CHANNEL_MEMBERS: usize = 2000;

/// The most accounts one group's roster names (the server takes at most 255 account changes in one commit).
pub const MAX_GROUP_ACCOUNTS: usize = 256;

/// What a channel group's `allo-channel` extension says: which channel it is, whose devices may post, and whose may read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelInfo {
    pub channel_id: String,
    /// Sorted, without repeats.
    pub admins: Vec<String>,
    /// The approved followers (sorted, without repeats, no admin among them): with the admins, the only accounts whose
    /// devices the group admits. `None` in a channel made before the list existed, which admits as a legacy group does.
    pub members: Option<Vec<String>>,
}

/// What a conversation that is no channel says of itself in its context (the ghost-joiner rule): its kind and the only
/// accounts whose devices may hold its leaves. A direct conversation names exactly its two accounts, for good, so no
/// server can bring a third account's device into it; a commit that changes or drops its roster is refused. A group
/// names its accounts and, among them, its admins: only an admin's commit changes either list (rule 8), and every
/// member posts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Roster {
    /// `dm` or `group`.
    pub kind: String,
    /// Sorted, without repeats.
    pub accounts: Vec<String>,
    /// A group's owner and admins (sorted, without repeats, every one in `accounts`); empty in a direct conversation.
    pub admins: Vec<String>,
    /// A group's name (at most 100 characters), which only its members read; empty when it has none, and in a direct
    /// conversation.
    pub name: String,
}

/// The longest group name, in characters.
pub const MAX_GROUP_NAME: usize = 100;

impl Roster {
    pub fn direct(a: &str, b: &str) -> Result<Self, EngineError> {
        let mut accounts = vec![a.to_string(), b.to_string()];
        accounts.sort();
        if a.is_empty() || b.is_empty() || a == b {
            return Err(EngineError::InvalidState(
                "a direct conversation names two accounts".into(),
            ));
        }
        Ok(Self {
            kind: "dm".into(),
            accounts,
            admins: vec![],
            name: String::new(),
        })
    }

    /// A group's roster: `accounts` (its admins among them) and `admins` (at least one), each sorted and deduplicated.
    pub fn group(accounts: &[String], admins: &[String]) -> Result<Self, EngineError> {
        let clean = |list: &[String]| {
            let mut out: Vec<String> = list.iter().filter(|a| !a.is_empty()).cloned().collect();
            out.sort();
            out.dedup();
            out
        };
        let (accounts, admins) = (clean(accounts), clean(admins));
        if accounts.is_empty() || accounts.len() > MAX_GROUP_ACCOUNTS {
            return Err(EngineError::InvalidState(format!(
                "a group names 1 to {MAX_GROUP_ACCOUNTS} accounts"
            )));
        }
        if admins.is_empty() || admins.iter().any(|a| !accounts.contains(a)) {
            return Err(EngineError::InvalidState(
                "a group names at least one admin, each one of its accounts".into(),
            ));
        }
        Ok(Self {
            kind: "group".into(),
            accounts,
            admins,
            name: String::new(),
        })
    }

    /// The same group named `name` (trimmed; empty for none).
    pub fn named(mut self, name: &str) -> Result<Self, EngineError> {
        let name = name.trim();
        if name.chars().count() > MAX_GROUP_NAME || name.chars().any(char::is_control) {
            return Err(EngineError::InvalidState(format!(
                "a group's name is at most {MAX_GROUP_NAME} characters, none of them a control character"
            )));
        }
        self.name = name.to_string();
        Ok(self)
    }

    pub fn is_group(&self) -> bool {
        self.kind == "group"
    }

    pub fn is_admin(&self, account_id: &str) -> bool {
        self.admins.iter().any(|a| a == account_id)
    }

    /// Canonical JSON: a direct conversation's `{"accounts":[..],"kind":"dm"}` (its bytes as before groups), a group's
    /// `{"accounts":[..],"admins":[..],"kind":"group"}`, with `"name"` when it has one.
    fn to_bytes(&self) -> Vec<u8> {
        let value = if self.is_group() && !self.name.is_empty() {
            serde_json::json!({ "accounts": self.accounts, "admins": self.admins, "kind": self.kind, "name": self.name })
        } else if self.is_group() {
            serde_json::json!({ "accounts": self.accounts, "admins": self.admins, "kind": self.kind })
        } else {
            serde_json::json!({ "accounts": self.accounts, "kind": self.kind })
        };
        value.to_string().into_bytes()
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
        let list = |key: &str| -> Option<Vec<String>> {
            value
                .get(key)?
                .as_array()?
                .iter()
                .map(|a| a.as_str().map(str::to_string))
                .collect()
        };
        let accounts = list("accounts")?;
        let roster = match value.get("kind")?.as_str()? {
            "dm" => {
                let [a, b] = accounts.as_slice() else {
                    return None;
                };
                Self::direct(a, b).ok()?
            }
            "group" => {
                let name = match value.get("name") {
                    None => "",
                    Some(n) => n.as_str()?,
                };
                Self::group(&accounts, &list("admins")?).ok()?.named(name).ok()?
            }
            _ => return None,
        };
        // Only the canonical form: what every member wrote, so two members never read one roster differently.
        (roster.to_bytes() == bytes).then_some(roster)
    }

    /// The GroupContext extensions of a direct conversation: the roster, and the requirement that every leaf supports it
    /// (as a channel's).
    fn extensions(&self) -> Result<Extensions<GroupContext>, EngineError> {
        Extensions::from_vec(vec![
            Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(
                &[ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE)],
                &[],
                &[],
            )),
            Extension::Unknown(CHANNEL_EXTENSION_TYPE, UnknownExtension(self.to_bytes())),
        ])
        .map_err(invalid("roster extension"))
    }
}

/// The roster a group's context names, or `None` for a channel or a conversation made before rosters.
fn roster_of(extensions: &Extensions<GroupContext>) -> Option<Roster> {
    extensions
        .unknown(CHANNEL_EXTENSION_TYPE)
        .and_then(|e| Roster::from_bytes(&e.0))
}

/// The accounts whose devices a group admits, from its context: a channel's admins and approved members, a roster's
/// accounts; `None` for a legacy group (see [`legacy_admits`]).
fn admitted_accounts(extensions: &Extensions<GroupContext>) -> Option<Vec<String>> {
    if let Some(channel) = channel_of(extensions) {
        let mut all = channel.admins.clone();
        all.extend(channel.members?);
        all.sort();
        all.dedup();
        return Some(all);
    }
    roster_of(extensions).map(|r| r.accounts)
}

/// A legacy group (no roster, or a channel with no member list) admits an external joiner only when its account already
/// holds a leaf, or when the tree holds a single account's leaves (a direct conversation waiting for its peer's first
/// device): never a third account.
fn legacy_admits(members: &[Leaf], account: &str) -> bool {
    let accounts: HashSet<&str> = members.iter().map(|m| m.account_id.as_str()).collect();
    accounts.contains(account) || accounts.len() <= 1
}

impl ChannelInfo {
    /// A channel's extension content, its admins sorted and deduplicated; refused when it names no channel or no admin.
    pub fn new(channel_id: &str, admins: &[String]) -> Result<Self, EngineError> {
        let mut admins: Vec<String> = admins.iter().filter(|a| !a.is_empty()).cloned().collect();
        admins.sort();
        admins.dedup();
        if channel_id.is_empty() || channel_id.len() > 128 {
            return Err(EngineError::InvalidState("a channel id is 1 to 128 characters".into()));
        }
        if admins.is_empty() || admins.len() > MAX_CHANNEL_ADMINS {
            return Err(EngineError::InvalidState(format!(
                "a channel names 1 to {MAX_CHANNEL_ADMINS} admins"
            )));
        }
        Ok(Self {
            channel_id: channel_id.to_string(),
            admins,
            members: None,
        })
    }

    /// The same channel admitting exactly `members` besides its admins (an admin among them is left out).
    pub fn with_members(mut self, members: &[String]) -> Result<Self, EngineError> {
        let mut members: Vec<String> = members
            .iter()
            .filter(|m| !m.is_empty() && !self.is_admin(m))
            .cloned()
            .collect();
        members.sort();
        members.dedup();
        if members.len() > MAX_CHANNEL_MEMBERS {
            return Err(EngineError::InvalidState(format!(
                "a channel admits at most {MAX_CHANNEL_MEMBERS} members"
            )));
        }
        self.members = Some(members);
        Ok(self)
    }

    pub fn is_admin(&self, account_id: &str) -> bool {
        self.admins.iter().any(|a| a == account_id)
    }

    /// The extension's bytes: canonical JSON (`{"admins":[...],"channelId":"...","members":[...]}`, `members` only when
    /// the channel has the list).
    fn to_bytes(&self) -> Vec<u8> {
        let mut value = serde_json::json!({ "admins": self.admins, "channelId": self.channel_id });
        if let Some(members) = &self.members {
            value["members"] = serde_json::json!(members);
        }
        value.to_string().into_bytes()
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
        let channel_id = value.get("channelId")?.as_str()?;
        let admins: Vec<String> = value
            .get("admins")?
            .as_array()?
            .iter()
            .map(|a| a.as_str().map(str::to_string))
            .collect::<Option<_>>()?;
        let channel = Self::new(channel_id, &admins).ok()?;
        match value.get("members") {
            None => Some(channel),
            Some(members) => {
                let members: Vec<String> = members
                    .as_array()?
                    .iter()
                    .map(|m| m.as_str().map(str::to_string))
                    .collect::<Option<_>>()?;
                channel.with_members(&members).ok()
            }
        }
    }

    /// The GroupContext extensions of a channel group: the extension and the requirement that every leaf supports it.
    fn extensions(&self) -> Result<Extensions<GroupContext>, EngineError> {
        Extensions::from_vec(vec![
            Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(
                &[ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE)],
                &[],
                &[],
            )),
            Extension::Unknown(CHANNEL_EXTENSION_TYPE, UnknownExtension(self.to_bytes())),
        ])
        .map_err(invalid("channel extensions"))
    }
}

/// The channel a group's context names, or `None` for a conversation that is no channel.
fn channel_of(extensions: &Extensions<GroupContext>) -> Option<ChannelInfo> {
    extensions
        .unknown(CHANNEL_EXTENSION_TYPE)
        .and_then(|e| ChannelInfo::from_bytes(&e.0))
}

/// The capabilities every Allo leaf advertises: OpenMLS's defaults plus the `allo-channel` extension.
fn leaf_capabilities() -> Capabilities {
    Capabilities::builder()
        .extensions(vec![ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE)])
        .build()
}

/// Whether an application message's plaintext is an AppMessage reaction (`{"v":1,"t":"reaction",...}`): the one kind a
/// channel's follower may send.
pub fn is_reaction(plaintext: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(plaintext)
        .ok()
        .and_then(|v| v.get("t").and_then(|t| t.as_str()).map(|t| t == "reaction"))
        .unwrap_or(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    /// No identity yet: call [`Engine::create_identity`] or import a state that holds one.
    NoIdentity,
    /// The group is not in this engine.
    UnknownGroup,
    /// A message from an epoch this group has not reached: queue it (rule 1).
    FutureEpoch { message: u64, state: u64 },
    /// A handshake message from an epoch this group has left.
    StaleEpoch { message: u64, state: u64 },
    /// An external commit whose joiner is not admitted (rule 4). The group is untouched.
    JoinRefused(String),
    /// A message, key package, Welcome or GroupInfo that does not decode or that OpenMLS refuses.
    Decrypt(String),
    /// A call that does not fit the group's state (no leaf, a pending commit, bad input).
    InvalidState(String),
    /// Devices of these accounts are not in the lists this engine verified against Key Transparency: look the accounts
    /// up (`ktAcceptLookup`) and try again. Nothing was encrypted to, or admitted from, them.
    Unverified(Vec<String>),
    /// A group's rule refuses it (rules 6 and 7): a non-admin's commit or proposal in a channel, a change of the extension
    /// by a non-admin or one that drops it, a non-admin sealing anything but a reaction; a commit bringing in an account the
    /// group does not admit, or changing a direct conversation's accounts. The group is untouched.
    Forbidden(String),
    /// A Key Transparency answer at an epoch past the newest this engine trusts: verify the append-only proof from
    /// `head` to `wanted` (`ktAudit`, the answer of `GET /v1/kt/audit?from=head&to=wanted`) and try again.
    KtBehind { head: u64, wanted: u64 },
}

impl EngineError {
    pub fn code(&self) -> &'static str {
        match self {
            EngineError::NoIdentity => "no_identity",
            EngineError::UnknownGroup => "unknown_group",
            EngineError::FutureEpoch { .. } => "future_epoch",
            EngineError::StaleEpoch { .. } => "stale_epoch",
            EngineError::JoinRefused(_) => "join_refused",
            EngineError::Decrypt(_) => "decrypt",
            EngineError::InvalidState(_) => "invalid_state",
            EngineError::Unverified(_) => "unverified",
            EngineError::Forbidden(_) => "forbidden",
            EngineError::KtBehind { .. } => "kt_behind",
        }
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EngineError::NoIdentity => write!(f, "no identity in this engine"),
            EngineError::UnknownGroup => write!(f, "no such group in this engine"),
            EngineError::FutureEpoch { message, state } => {
                write!(f, "message from epoch {message}, state at epoch {state}")
            }
            EngineError::StaleEpoch { message, state } => {
                write!(f, "stale handshake from epoch {message} at state epoch {state}")
            }
            EngineError::JoinRefused(why) => write!(f, "external join refused: {why}"),
            EngineError::Decrypt(why) => write!(f, "{why}"),
            EngineError::InvalidState(why) => write!(f, "{why}"),
            EngineError::Forbidden(why) => write!(f, "channel: {why}"),
            EngineError::KtBehind { head, wanted } => {
                write!(
                    f,
                    "key transparency: epoch {wanted} is past the trusted {head}; audit from {head} first"
                )
            }
            EngineError::Unverified(accounts) => {
                write!(
                    f,
                    "devices of {} are not in a verified device list",
                    accounts.join(", ")
                )
            }
        }
    }
}

impl std::error::Error for EngineError {}

fn decrypt<E: std::fmt::Debug>(what: &str) -> impl FnOnce(E) -> EngineError + '_ {
    move |e| EngineError::Decrypt(format!("{what}: {e:?}"))
}

fn invalid<E: std::fmt::Debug>(what: &str) -> impl FnOnce(E) -> EngineError + '_ {
    move |e| EngineError::InvalidState(format!("{what}: {e:?}"))
}

/// `accountId:instanceId`, the identity of an Allo basic credential.
pub fn identity_string(account_id: &str, instance_id: &str) -> String {
    format!("{account_id}:{instance_id}")
}

/// The account and instance a credential names, or `None` when it is no Allo identity.
pub fn parse_identity(identity: &[u8]) -> Option<(String, String)> {
    let text = std::str::from_utf8(identity).ok()?;
    let i = text.find(':')?;
    if i == 0 || i == text.len() - 1 {
        return None;
    }
    let (account, instance) = (&text[..i], &text[i + 1..]);
    if instance.contains(':') {
        return None;
    }
    Some((account.to_string(), instance.to_string()))
}

fn allo_identity(credential: &Credential) -> Option<(String, String)> {
    if credential.credential_type() != CredentialType::Basic {
        return None;
    }
    let basic = BasicCredential::try_from(credential.clone()).ok()?;
    parse_identity(basic.identity())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityInfo {
    pub account_id: String,
    pub instance_id: String,
    pub signing_public_key: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyPackageOut {
    /// The KeyPackageRef (RFC 9420 section 5.2): what the server indexes and a Welcome addresses.
    pub key_package_ref: Vec<u8>,
    /// `MLSMessage` with `mls_key_package`: what is uploaded.
    pub wire: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leaf {
    pub leaf_index: u32,
    pub account_id: String,
    pub instance_id: String,
    pub signature_public_key: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitOut {
    pub commit: Vec<u8>,
    pub welcome: Option<Vec<u8>>,
    /// The GroupInfo of the epoch the commit creates (rule 3).
    pub group_info: Vec<u8>,
    /// The epoch the commit is posted at; it creates `epoch + 1`.
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Processed {
    Application {
        plaintext: Vec<u8>,
        epoch: u64,
        sender: Option<Leaf>,
    },
    /// Every membership change it makes is named, so the host shows it (rule 7).
    Commit {
        epoch: u64,
        removed_self: bool,
        /// Leaves it adds (an external joiner included), and removes.
        added: Vec<Leaf>,
        removed: Vec<Leaf>,
        /// Accounts that hold a leaf after it and held none before, and the reverse.
        accounts_added: Vec<String>,
        accounts_removed: Vec<String>,
    },
    Proposal {
        epoch: u64,
    },
    /// A channel's application message from a non-admin that is not a reaction: opened, then thrown away (rule 6).
    Dropped {
        epoch: u64,
        sender: Option<Leaf>,
    },
    /// This device's own message coming back: its sender data, under the epoch's key, names this device's own leaf.
    Own {
        epoch: u64,
    },
}

/// Who may join by external commit: the verified chain of an account, as the host lists it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Admission {
    /// accountId → its chain-verified active instances: (instance id, enrolled Ed25519 public key).
    pub trusted: HashMap<String, Vec<(String, Vec<u8>)>>,
}

struct Identity {
    account_id: String,
    instance_id: String,
    signer: SignatureKeyPair,
}

/// The HPKE `info` of history sealed to a transfer key.
const HISTORY_INFO: &[u8] = b"allo-history-v1";

/// The X25519 transfer key's HPKE configuration (history, ADR 0003 section 4).
const TRANSFER_HPKE: HpkeConfig = HpkeConfig(
    HpkeKemType::DhKem25519,
    HpkeKdfType::HkdfSha256,
    HpkeAeadType::AesGcm128,
);

impl Identity {
    fn credential_with_key(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(identity_string(&self.account_id, &self.instance_id).into_bytes()).into(),
            signature_key: self.signer.public().into(),
        }
    }
}

/// One instance's MLS engine.
pub struct Engine {
    provider: OpenMlsRustCrypto,
    identity: Option<Identity>,
    groups: HashMap<Vec<u8>, MlsGroup>,
    /// Groups joined by an external commit the server has not accepted yet. OpenMLS merges an external
    /// commit as it builds it, so "pending" is the engine's: refused, the group is dropped.
    pending_joins: HashSet<Vec<u8>>,
    /// A device's keys made before the server names it (`prepare_device`): the signing key pair and the seed of the
    /// transfer key. `create_identity` takes them.
    prepared: Option<(SignatureKeyPair, Vec<u8>)>,
    /// The seed of this instance's X25519 transfer key (32 bytes; the key pair is derived from it).
    transfer_seed: Option<Vec<u8>>,
    /// The device lists verified against Key Transparency, and the log's pinned keys.
    pub directory: Directory,
    /// The host's own record (its conversation index, the messages it shows, its sync cursor), opaque here and kept in
    /// the state, so it is sealed at rest with everything else.
    pub app_data: Vec<u8>,
    /// Per channel group, the non-admin messages dropped since this engine started (rule 6; not kept in the state).
    dropped: HashMap<Vec<u8>, u64>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

fn create_config() -> MlsGroupCreateConfig {
    create_config_builder().build()
}

fn create_config_builder() -> MlsGroupCreateConfigBuilder {
    MlsGroupCreateConfig::builder()
        .ciphersuite(CIPHERSUITE)
        .capabilities(leaf_capabilities())
        .use_ratchet_tree_extension(true)
        .padding_size(PADDING)
        .max_past_epochs(MAX_PAST_EPOCHS)
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .use_ratchet_tree_extension(true)
        .padding_size(PADDING)
        .max_past_epochs(MAX_PAST_EPOCHS)
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .build()
}

fn wire<T: tls_codec::Serialize>(message: &T) -> Result<Vec<u8>, EngineError> {
    message.tls_serialize_detached().map_err(invalid("encode"))
}

fn unwire(bytes: &[u8]) -> Result<MlsMessageBodyIn, EngineError> {
    let mut slice = bytes;
    let message = MlsMessageIn::tls_deserialize(&mut slice).map_err(decrypt("not an MLS message"))?;
    Ok(message.extract())
}

impl Engine {
    pub fn new() -> Self {
        Self {
            provider: OpenMlsRustCrypto::default(),
            identity: None,
            groups: HashMap::new(),
            pending_joins: HashSet::new(),
            prepared: None,
            transfer_seed: None,
            directory: Directory::default(),
            app_data: Vec::new(),
            dropped: HashMap::new(),
        }
    }

    /// The device's keys before it is registered (`POST /v1/devices` sends their public halves; the server answers the
    /// instance id `create_identity` then takes): a new Ed25519 signing key and an X25519 transfer key, kept in the
    /// state. Calling it again gives the same keys, or the identity's once there is one.
    pub fn prepare_device(&mut self) -> Result<(Vec<u8>, Vec<u8>), EngineError> {
        if let Some(i) = &self.identity {
            let seed = self
                .transfer_seed
                .clone()
                .ok_or_else(|| EngineError::InvalidState("no transfer key".into()))?;
            return Ok((i.signer.public().to_vec(), self.transfer_public(&seed)?));
        }
        if self.prepared.is_none() {
            let signer = SignatureKeyPair::new(SignatureScheme::ED25519).map_err(invalid("key generation"))?;
            let seed = self.random(32)?;
            self.prepared = Some((signer, seed));
        }
        let (signer, seed) = self.prepared.as_ref().expect("prepared");
        Ok((signer.public().to_vec(), self.transfer_public(seed)?))
    }

    fn transfer_public(&self, seed: &[u8]) -> Result<Vec<u8>, EngineError> {
        Ok(self
            .provider
            .crypto()
            .derive_hpke_keypair(TRANSFER_HPKE, seed)
            .map_err(invalid("transfer key"))?
            .public)
    }

    /// This instance's X25519 transfer public key, once it has one.
    pub fn transfer_public_key(&self) -> Result<Vec<u8>, EngineError> {
        let seed = self
            .transfer_seed
            .as_ref()
            .ok_or_else(|| EngineError::InvalidState("no transfer key".into()))?;
        self.transfer_public(seed)
    }

    /// History for a new device of this account (ADR 0003, 4): `data` sealed (HPKE, base mode) to the transfer key the
    /// verified Key Transparency list of this engine's own account holds for `instance`, bound to it (`account:instance` as
    /// the associated data). Refused for another account's device, for this device, and for a device the list does not
    /// hold. Out: the KEM output's length (2 bytes, big-endian), the KEM output, the ciphertext.
    pub fn history_seal(&self, instance: &str, data: &[u8]) -> Result<Vec<u8>, EngineError> {
        let me = self.me()?;
        if instance == me.instance_id {
            return Err(EngineError::Forbidden(
                "history goes to another device of this account".into(),
            ));
        }
        let key = self
            .directory
            .list(&me.account_id)
            .and_then(|l| l.devices.iter().find(|d| d.id == instance))
            .map(|d| d.transfer.clone())
            .ok_or_else(|| EngineError::Unverified(vec![me.account_id.clone()]))?;
        let key = B64
            .decode(key)
            .map_err(|_| EngineError::Decrypt("a transfer key is not base64".into()))?;
        let aad = format!("{}:{}", me.account_id, instance);
        let sealed = self
            .provider
            .crypto()
            .hpke_seal(TRANSFER_HPKE, &key, HISTORY_INFO, aad.as_bytes(), data)
            .map_err(invalid("history seal"))?;
        let kem = sealed.kem_output.as_slice();
        let mut out = Vec::with_capacity(2 + kem.len() + sealed.ciphertext.as_slice().len());
        out.extend_from_slice(&(kem.len() as u16).to_be_bytes());
        out.extend_from_slice(kem);
        out.extend_from_slice(sealed.ciphertext.as_slice());
        Ok(out)
    }

    /// Opens history another device of this account sealed to this device's transfer key ([`Engine::history_seal`]).
    pub fn history_open(&self, sealed: &[u8]) -> Result<Vec<u8>, EngineError> {
        let me = self.me()?;
        let seed = self
            .transfer_seed
            .as_ref()
            .ok_or_else(|| EngineError::InvalidState("no transfer key".into()))?;
        let bad = || EngineError::Decrypt("history that does not open".into());
        if sealed.len() < 2 {
            return Err(bad());
        }
        let n = u16::from_be_bytes([sealed[0], sealed[1]]) as usize;
        if sealed.len() < 2 + n {
            return Err(bad());
        }
        let input = HpkeCiphertext {
            kem_output: sealed[2..2 + n].to_vec().into(),
            ciphertext: sealed[2 + n..].to_vec().into(),
        };
        let pair = self
            .provider
            .crypto()
            .derive_hpke_keypair(TRANSFER_HPKE, seed)
            .map_err(invalid("transfer key"))?;
        let aad = format!("{}:{}", me.account_id, me.instance_id);
        self.provider
            .crypto()
            .hpke_open(TRANSFER_HPKE, &input, &pair.private, HISTORY_INFO, aad.as_bytes())
            .map_err(|_| bad())
    }

    /// `n` random bytes from the crypto provider.
    pub fn random(&self, n: usize) -> Result<Vec<u8>, EngineError> {
        self.provider.rand().random_vec(n).map_err(invalid("random"))
    }

    pub fn sha256(&self, data: &[u8]) -> Result<Vec<u8>, EngineError> {
        self.provider
            .crypto()
            .hash(HashType::Sha2_256, data)
            .map_err(invalid("sha256"))
    }

    /// An Ed25519 signature by the instance's key over `message` (request signing, `docs/platform/api-v1.md`).
    pub fn sign(&self, message: &[u8]) -> Result<Vec<u8>, EngineError> {
        self.me()?.signer.sign(message).map_err(invalid("sign"))
    }

    /// Makes this engine the instance `account_id:instance_id`. `signing_key` is the instance's Ed25519
    /// key pair (32-byte seed, 32-byte public key) when the host already holds one (the key the server
    /// enrolled); otherwise a fresh one is generated.
    pub fn create_identity(
        &mut self,
        account_id: &str,
        instance_id: &str,
        signing_key: Option<(Vec<u8>, Vec<u8>)>,
    ) -> Result<IdentityInfo, EngineError> {
        if parse_identity(identity_string(account_id, instance_id).as_bytes()).is_none() {
            return Err(EngineError::InvalidState(
                "an account or instance id is empty or holds ':'".into(),
            ));
        }
        let (signer, seed) = match signing_key {
            Some((private, public)) => {
                if private.len() != 32 || public.len() != 32 {
                    return Err(EngineError::InvalidState("an Ed25519 key is 32 bytes".into()));
                }
                // A given key (a test's fixed device): its transfer key follows from it too, so a test's Key Transparency
                // answers, made ahead, can list it.
                let mut material = b"allo-transfer-seed-v1".to_vec();
                material.extend_from_slice(&private);
                let seed = self.sha256(&material)?;
                (
                    SignatureKeyPair::from_raw(SignatureScheme::ED25519, private, public),
                    seed,
                )
            }
            None => match self.prepared.take() {
                Some(prepared) => prepared,
                None => (
                    SignatureKeyPair::new(SignatureScheme::ED25519).map_err(invalid("key generation"))?,
                    self.random(32)?,
                ),
            },
        };
        self.transfer_seed = Some(seed);
        signer.store(self.provider.storage()).map_err(invalid("store signer"))?;
        let info = IdentityInfo {
            account_id: account_id.to_string(),
            instance_id: instance_id.to_string(),
            signing_public_key: signer.public().to_vec(),
        };
        self.identity = Some(Identity {
            account_id: account_id.to_string(),
            instance_id: instance_id.to_string(),
            signer,
        });
        Ok(info)
    }

    pub fn identity(&self) -> Option<IdentityInfo> {
        self.identity.as_ref().map(|i| IdentityInfo {
            account_id: i.account_id.clone(),
            instance_id: i.instance_id.clone(),
            signing_public_key: i.signer.public().to_vec(),
        })
    }

    fn me(&self) -> Result<&Identity, EngineError> {
        self.identity.as_ref().ok_or(EngineError::NoIdentity)
    }

    fn group(&self, group_id: &[u8]) -> Result<&MlsGroup, EngineError> {
        self.groups.get(group_id).ok_or(EngineError::UnknownGroup)
    }

    /// `count` key packages signed by the instance's long-lived key; their private halves stay in the
    /// engine's storage until a Welcome consumes them.
    pub fn key_packages(&mut self, count: usize) -> Result<Vec<KeyPackageOut>, EngineError> {
        let me = self.me()?;
        let credential = me.credential_with_key();
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            let bundle = KeyPackage::builder()
                .leaf_node_capabilities(leaf_capabilities())
                .build(CIPHERSUITE, &self.provider, &me.signer, credential.clone())
                .map_err(invalid("key package"))?;
            let key_package = bundle.key_package();
            let key_package_ref = key_package
                .hash_ref(self.provider.crypto())
                .map_err(invalid("key package ref"))?
                .as_slice()
                .to_vec();
            let message: MlsMessageOut = key_package.clone().into();
            out.push(KeyPackageOut {
                key_package_ref,
                wire: wire(&message)?,
            });
        }
        Ok(out)
    }

    /// A new group with this instance as its only member.
    pub fn create_group(&mut self, group_id: &[u8]) -> Result<(), EngineError> {
        if self.groups.contains_key(group_id) {
            return Err(EngineError::InvalidState("the group already exists".into()));
        }
        let me = self.me()?;
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &me.signer,
            &create_config(),
            GroupId::from_slice(group_id),
            me.credential_with_key(),
        )
        .map_err(invalid("create group"))?;
        self.groups.insert(group_id.to_vec(), group);
        Ok(())
    }

    /// A new direct conversation's group with this instance as its only member, its context naming both accounts (rule 7).
    pub fn create_direct(&mut self, group_id: &[u8], roster: &Roster) -> Result<(), EngineError> {
        if self.groups.contains_key(group_id) {
            return Err(EngineError::InvalidState("the group already exists".into()));
        }
        let me = self.me()?;
        if !roster.accounts.contains(&me.account_id) {
            return Err(EngineError::InvalidState(
                "a direct conversation names this account".into(),
            ));
        }
        let config = create_config_builder()
            .with_group_context_extensions(roster.extensions()?)
            .build();
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &me.signer,
            &config,
            GroupId::from_slice(group_id),
            me.credential_with_key(),
        )
        .map_err(invalid("create direct conversation"))?;
        self.groups.insert(group_id.to_vec(), group);
        Ok(())
    }

    /// A new group (rule 8) with this instance as its only member, its context naming `roster`'s accounts and admins, this
    /// device's account an admin of it.
    pub fn create_team(&mut self, group_id: &[u8], roster: &Roster) -> Result<(), EngineError> {
        if self.groups.contains_key(group_id) {
            return Err(EngineError::InvalidState("the group already exists".into()));
        }
        let me = self.me()?;
        if !roster.is_group() || !roster.is_admin(&me.account_id) {
            return Err(EngineError::Forbidden("only an admin of a group creates it".into()));
        }
        let config = create_config_builder()
            .with_group_context_extensions(roster.extensions()?)
            .build();
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &me.signer,
            &config,
            GroupId::from_slice(group_id),
            me.credential_with_key(),
        )
        .map_err(invalid("create team"))?;
        self.groups.insert(group_id.to_vec(), group);
        Ok(())
    }

    /// The roster a group's context names (a direct conversation's or a group's), `None` for a channel or a group from
    /// before rosters.
    pub fn roster(&self, group_id: &[u8]) -> Result<Option<Roster>, EngineError> {
        Ok(roster_of(self.group(group_id)?.extensions()))
    }

    /// An admin's commit writing `next` into a group's context (rule 8): the devices in `add_key_packages` (wire, each of an
    /// account `next` names) are added, and every leaf of an account `next` no longer names is removed in the same commit.
    /// Answers the commit and the leaves it removes. Pending until [`Engine::merge_pending`].
    pub fn set_group_roster(
        &mut self,
        group_id: &[u8],
        next: &Roster,
        add_key_packages: &[Vec<u8>],
    ) -> Result<(CommitOut, Vec<Leaf>), EngineError> {
        let current = self
            .roster(group_id)?
            .filter(Roster::is_group)
            .ok_or_else(|| EngineError::InvalidState("the conversation is not a group".into()))?;
        let me = self.me()?;
        if !current.is_admin(&me.account_id) {
            return Err(EngineError::Forbidden("only an admin changes a group's members".into()));
        }
        if !next.is_group() {
            return Err(EngineError::InvalidState("a group stays a group".into()));
        }
        if !next.accounts.contains(&me.account_id) {
            return Err(EngineError::InvalidState(
                "an admin leaves a group by leaving it, not by dropping itself".into(),
            ));
        }
        let mut key_packages = Vec::with_capacity(add_key_packages.len());
        for bytes in add_key_packages {
            let MlsMessageBodyIn::KeyPackage(kp) = unwire(bytes)? else {
                return Err(EngineError::InvalidState("expected an mls_key_package".into()));
            };
            let kp = kp
                .validate(self.provider.crypto(), ProtocolVersion::Mls10)
                .map_err(decrypt("key package refused"))?;
            let (account, _) = allo_identity(kp.leaf_node().credential())
                .ok_or_else(|| EngineError::InvalidState("key package credential is not an Allo identity".into()))?;
            if !next.accounts.contains(&account) {
                return Err(EngineError::Forbidden(format!(
                    "account {account} is not admitted to this group"
                )));
            }
            key_packages.push(kp);
        }
        let dropped: Vec<Leaf> = self
            .members(group_id)?
            .into_iter()
            .filter(|l| !next.accounts.contains(&l.account_id))
            .collect();
        let extensions = next.extensions()?;
        let signer = &self.identity.as_ref().ok_or(EngineError::NoIdentity)?.signer;
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !group.is_active() {
            return Err(EngineError::InvalidState("this leaf is no longer in the group".into()));
        }
        let epoch = group.epoch().as_u64();
        let bundle = group
            .commit_builder()
            .propose_group_context_extensions(extensions)
            .map_err(invalid("group roster"))?
            .propose_adds(key_packages)
            .propose_removals(dropped.iter().map(|l| LeafNodeIndex::new(l.leaf_index)))
            .load_psks(provider.storage())
            .map_err(invalid("psks"))?
            .build(provider.rand(), provider.crypto(), signer, |_| true)
            .map_err(invalid("commit"))?
            .stage_commit(provider)
            .map_err(invalid("stage commit"))?;
        let (commit, welcome, _) = bundle.into_messages();
        let commit = wire(&commit)?;
        let welcome = welcome.map(|w| wire(&w)).transpose()?;
        let group_info = self.pending_group_info(group_id)?;
        Ok((
            CommitOut {
                commit,
                welcome,
                group_info,
                epoch,
            },
            dropped,
        ))
    }

    /// The accounts a group admits (rule 7), or `None` for a group from before the roster.
    pub fn admitted(&self, group_id: &[u8]) -> Result<Option<Vec<String>>, EngineError> {
        Ok(admitted_accounts(self.group(group_id)?.extensions()))
    }

    /// Whether this device's account may join the group a GroupInfo describes (rule 7), before it builds a commit every
    /// member would refuse.
    pub fn may_join(&self, group_info: &[u8]) -> Result<bool, EngineError> {
        let me = self.me()?;
        let (_, _, leaves, admitted) = self.group_info_view(group_info)?;
        Ok(match admitted {
            Some(accounts) => accounts.contains(&me.account_id),
            None => legacy_admits(&leaves, &me.account_id),
        })
    }

    /// A new channel group (ADR 0004, 5) with this instance as its only member, its context carrying the
    /// `allo-channel` extension. This instance's account must be one of the admins.
    pub fn create_channel(&mut self, group_id: &[u8], channel: &ChannelInfo) -> Result<(), EngineError> {
        if self.groups.contains_key(group_id) {
            return Err(EngineError::InvalidState("the group already exists".into()));
        }
        let me = self.me()?;
        if !channel.is_admin(&me.account_id) {
            return Err(EngineError::Forbidden("only an admin creates a channel".into()));
        }
        let config = create_config_builder()
            .with_group_context_extensions(channel.extensions()?)
            .build();
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &me.signer,
            &config,
            GroupId::from_slice(group_id),
            me.credential_with_key(),
        )
        .map_err(invalid("create channel"))?;
        self.groups.insert(group_id.to_vec(), group);
        Ok(())
    }

    /// The channel a group is, or `None` for a conversation that is no channel.
    pub fn channel(&self, group_id: &[u8]) -> Result<Option<ChannelInfo>, EngineError> {
        Ok(channel_of(self.group(group_id)?.extensions()))
    }

    /// How many non-admin messages of a channel group this engine dropped since it started (rule 6).
    pub fn channel_dropped(&self, group_id: &[u8]) -> u64 {
        self.dropped.get(group_id).copied().unwrap_or(0)
    }

    /// An admin's commit writing `admins` into the channel's extension (the Oxy operators of the owner account, as the
    /// admin's app read them). Pending until [`Engine::merge_pending`], like every commit.
    pub fn set_channel_admins(&mut self, group_id: &[u8], admins: &[String]) -> Result<CommitOut, EngineError> {
        let current = self
            .channel(group_id)?
            .ok_or_else(|| EngineError::InvalidState("the group is not a channel".into()))?;
        let me = self.me()?;
        if !current.is_admin(&me.account_id) {
            return Err(EngineError::Forbidden("only an admin changes the admins".into()));
        }
        let mut next = ChannelInfo::new(&current.channel_id, admins)?;
        if let Some(members) = &current.members {
            // A demoted admin stays a reader: its devices keep their leaves, which rule 7 requires to be admitted.
            let mut kept = members.clone();
            kept.extend(current.admins.iter().filter(|a| !next.is_admin(a)).cloned());
            next = next.with_members(&kept)?;
        }
        let extensions = next.extensions()?;
        let signer = &self.identity.as_ref().ok_or(EngineError::NoIdentity)?.signer;
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !group.is_active() {
            return Err(EngineError::InvalidState("this leaf is no longer in the group".into()));
        }
        let epoch = group.epoch().as_u64();
        let bundle = group
            .commit_builder()
            .propose_group_context_extensions(extensions)
            .map_err(invalid("channel admins"))?
            .load_psks(provider.storage())
            .map_err(invalid("psks"))?
            .build(provider.rand(), provider.crypto(), signer, |_| true)
            .map_err(invalid("commit"))?
            .stage_commit(provider)
            .map_err(invalid("stage commit"))?;
        let (commit, welcome, _) = bundle.into_messages();
        let commit = wire(&commit)?;
        let welcome = welcome.map(|w| wire(&w)).transpose()?;
        let group_info = self.pending_group_info(group_id)?;
        Ok(CommitOut {
            commit,
            welcome,
            group_info,
            epoch,
        })
    }

    /// An admin's commit writing the private channel's approved members (ADR 0004, 5; rule 7): an approved follower's
    /// devices may then join by external commit, and an account dropped from the list loses every leaf in the same
    /// commit (unfollowed, declined or removed). Answers the commit and the leaves it removes. Pending until
    /// [`Engine::merge_pending`].
    pub fn set_channel_members(
        &mut self,
        group_id: &[u8],
        members: &[String],
    ) -> Result<(CommitOut, Vec<Leaf>), EngineError> {
        let current = self
            .channel(group_id)?
            .ok_or_else(|| EngineError::InvalidState("the group is not a channel".into()))?;
        let me = self.me()?;
        if !current.is_admin(&me.account_id) {
            return Err(EngineError::Forbidden(
                "only an admin approves a channel's members".into(),
            ));
        }
        let next = current.clone().with_members(members)?;
        let admitted: Vec<String> = next
            .admins
            .iter()
            .chain(next.members.iter().flatten())
            .cloned()
            .collect();
        let dropped: Vec<Leaf> = self
            .members(group_id)?
            .into_iter()
            .filter(|l| !admitted.contains(&l.account_id))
            .collect();
        let extensions = next.extensions()?;
        let signer = &self.identity.as_ref().ok_or(EngineError::NoIdentity)?.signer;
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !group.is_active() {
            return Err(EngineError::InvalidState("this leaf is no longer in the group".into()));
        }
        let epoch = group.epoch().as_u64();
        let bundle = group
            .commit_builder()
            .propose_group_context_extensions(extensions)
            .map_err(invalid("channel members"))?
            .propose_removals(dropped.iter().map(|l| LeafNodeIndex::new(l.leaf_index)))
            .load_psks(provider.storage())
            .map_err(invalid("psks"))?
            .build(provider.rand(), provider.crypto(), signer, |_| true)
            .map_err(invalid("commit"))?
            .stage_commit(provider)
            .map_err(invalid("stage commit"))?;
        let (commit, welcome, _) = bundle.into_messages();
        let commit = wire(&commit)?;
        let welcome = welcome.map(|w| wire(&w)).transpose()?;
        let group_info = self.pending_group_info(group_id)?;
        Ok((
            CommitOut {
                commit,
                welcome,
                group_info,
                epoch,
            },
            dropped,
        ))
    }

    /// One commit adding `add_key_packages` (wire) and removing `remove_leaves`. The commit stays
    /// pending until [`Engine::merge_pending`] (rule 2); its Welcome goes out with it (rule 2).
    pub fn commit(
        &mut self,
        group_id: &[u8],
        add_key_packages: &[Vec<u8>],
        remove_leaves: &[u32],
    ) -> Result<CommitOut, EngineError> {
        let mut key_packages = Vec::with_capacity(add_key_packages.len());
        for bytes in add_key_packages {
            let MlsMessageBodyIn::KeyPackage(kp) = unwire(bytes)? else {
                return Err(EngineError::InvalidState("expected an mls_key_package".into()));
            };
            let kp = kp
                .validate(self.provider.crypto(), ProtocolVersion::Mls10)
                .map_err(decrypt("key package refused"))?;
            if allo_identity(kp.leaf_node().credential()).is_none() {
                return Err(EngineError::InvalidState(
                    "key package credential is not an Allo identity".into(),
                ));
            }
            key_packages.push(kp);
        }
        if let Some(accounts) = self.admitted(group_id)? {
            for kp in &key_packages {
                let (account, _) = allo_identity(kp.leaf_node().credential()).expect("checked above");
                if !accounts.contains(&account) {
                    return Err(EngineError::Forbidden(format!(
                        "account {account} is not admitted to this group"
                    )));
                }
            }
        }
        if let Some(channel) = self.channel(group_id)? {
            if !channel.is_admin(&self.me()?.account_id) {
                return Err(EngineError::Forbidden("only an admin commits in a channel".into()));
            }
        }
        let signer = &self.identity.as_ref().ok_or(EngineError::NoIdentity)?.signer;
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !group.is_active() {
            return Err(EngineError::InvalidState("this leaf is no longer in the group".into()));
        }
        let epoch = group.epoch().as_u64();
        let bundle = group
            .commit_builder()
            .propose_adds(key_packages)
            .propose_removals(remove_leaves.iter().map(|i| LeafNodeIndex::new(*i)))
            .load_psks(provider.storage())
            .map_err(invalid("psks"))?
            .build(provider.rand(), provider.crypto(), signer, |_| true)
            .map_err(invalid("commit"))?
            .stage_commit(provider)
            .map_err(invalid("stage commit"))?;
        let (commit, welcome, _) = bundle.into_messages();
        let commit = wire(&commit)?;
        let welcome = welcome.map(|w| wire(&w)).transpose()?;
        let group_info = self.pending_group_info(group_id)?;
        Ok(CommitOut {
            commit,
            welcome,
            group_info,
            epoch,
        })
    }

    /// The GroupInfo of the epoch a pending commit creates: the group as it will be after the merge.
    /// OpenMLS signs a GroupInfo only for the merged epoch, so the pending state is merged on a copy.
    fn pending_group_info(&mut self, group_id: &[u8]) -> Result<Vec<u8>, EngineError> {
        // A copy of the storage holds the copy's merge, so the real group stays pending.
        let copy = OpenMlsRustCrypto::default();
        {
            let values = self.provider.storage().values.read().expect("storage lock");
            *copy.storage().values.write().expect("storage lock") = values.clone();
        }
        let mut group = MlsGroup::load(copy.storage(), &GroupId::from_slice(group_id))
            .map_err(invalid("load group"))?
            .ok_or(EngineError::UnknownGroup)?;
        group.merge_pending_commit(&copy).map_err(invalid("merge copy"))?;
        let me = self.me()?;
        let info = group
            .export_group_info(copy.crypto(), &me.signer, true)
            .map_err(invalid("group info"))?;
        wire(&info)
    }

    /// The server accepted the pending commit (or external join): it becomes the group's state.
    pub fn merge_pending(&mut self, group_id: &[u8]) -> Result<u64, EngineError> {
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !self.pending_joins.remove(group_id) {
            group.merge_pending_commit(provider).map_err(invalid("merge"))?;
        }
        Ok(group.epoch().as_u64())
    }

    /// Whether the group is an external join this engine made and never merged (its post failed, or the app stopped
    /// before the server's answer).
    pub fn has_pending_join(&self, group_id: &[u8]) -> bool {
        self.pending_joins.contains(group_id)
    }

    /// The server refused the pending commit (an epoch conflict): drop it. A refused external join
    /// drops its group; join again from a fresh GroupInfo.
    pub fn clear_pending(&mut self, group_id: &[u8]) -> Result<(), EngineError> {
        if self.pending_joins.remove(group_id) {
            return self.delete_group(group_id);
        }
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        group
            .clear_pending_commit(provider.storage())
            .map_err(invalid("clear"))?;
        Ok(())
    }

    /// The GroupInfo of the group's current epoch, with `external_pub` and the ratchet tree.
    pub fn group_info(&self, group_id: &[u8]) -> Result<Vec<u8>, EngineError> {
        let me = self.me()?;
        let group = self.group(group_id)?;
        let info = group
            .export_group_info(self.provider.crypto(), &me.signer, true)
            .map_err(invalid("group info"))?;
        wire(&info)
    }

    /// The KeyPackageRefs a Welcome is addressed to.
    pub fn welcome_refs(&self, welcome: &[u8]) -> Result<Vec<Vec<u8>>, EngineError> {
        let MlsMessageBodyIn::Welcome(welcome) = unwire(welcome)? else {
            return Err(EngineError::InvalidState("expected an mls_welcome".into()));
        };
        Ok(welcome
            .secrets()
            .iter()
            .map(|s| s.new_member().as_slice().to_vec())
            .collect())
    }

    /// Joins from a Welcome addressed to one of this engine's key packages. Returns the group id.
    pub fn join_welcome(&mut self, welcome: &[u8]) -> Result<Vec<u8>, EngineError> {
        self.me()?;
        let MlsMessageBodyIn::Welcome(welcome) = unwire(welcome)? else {
            return Err(EngineError::InvalidState("expected an mls_welcome".into()));
        };
        let staged = StagedWelcome::new_from_welcome(&self.provider, &join_config(), welcome, None)
            .map_err(decrypt("welcome could not be joined"))?;
        let group = staged
            .into_group(&self.provider)
            .map_err(decrypt("welcome could not be joined"))?;
        let id = group.group_id().as_slice().to_vec();
        // Rule 7: a Welcome into a tree holding an account the group does not admit, this one included, is refused.
        if let Some(accounts) = admitted_accounts(group.extensions()) {
            let me = self.me()?;
            let stranger = group
                .members()
                .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
                .map(|l| l.account_id)
                .chain(std::iter::once(me.account_id.clone()))
                .find(|a| !accounts.contains(a));
            if let Some(account) = stranger {
                let mut group = group;
                group.delete(self.provider.storage()).map_err(invalid("delete"))?;
                return Err(EngineError::JoinRefused(format!(
                    "the Welcome's group holds account {account}, which it does not admit"
                )));
            }
        }
        self.groups.insert(id.clone(), group);
        Ok(id)
    }

    /// The group id, epoch and leaves a GroupInfo describes (its ratchet tree, verified against it), before joining.
    pub fn group_info_leaves(&self, group_info: &[u8]) -> Result<(Vec<u8>, u64, Vec<Leaf>), EngineError> {
        let (group_id, epoch, leaves, _) = self.group_info_view(group_info)?;
        Ok((group_id, epoch, leaves))
    }

    /// [`Engine::group_info_leaves`] and the accounts the group admits (rule 7).
    #[allow(clippy::type_complexity)]
    fn group_info_view(
        &self,
        group_info: &[u8],
    ) -> Result<(Vec<u8>, u64, Vec<Leaf>, Option<Vec<String>>), EngineError> {
        let MlsMessageBodyIn::GroupInfo(info) = unwire(group_info)? else {
            return Err(EngineError::InvalidState("expected an mls_group_info".into()));
        };
        let scratch = OpenMlsRustCrypto::default();
        let tree = info
            .extensions()
            .ratchet_tree()
            .ok_or_else(|| EngineError::Decrypt("the GroupInfo carries no ratchet tree".into()))?
            .ratchet_tree()
            .clone();
        let group_id = info.group_id().as_slice().to_vec();
        let epoch = info.epoch().as_u64();
        let (public, _) =
            PublicGroup::from_external(scratch.crypto(), scratch.storage(), tree, info, ProposalStore::new())
                .map_err(decrypt("the GroupInfo could not be joined"))?;
        let leaves = public
            .members()
            .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
            .collect();
        let admitted = admitted_accounts(public.group_context().extensions());
        Ok((group_id, epoch, leaves, admitted))
    }

    /// The account and instance a key package names, its Ed25519 key, after validating it.
    pub fn key_package_identity(&self, wire_bytes: &[u8]) -> Result<Leaf, EngineError> {
        let MlsMessageBodyIn::KeyPackage(kp) = unwire(wire_bytes)? else {
            return Err(EngineError::InvalidState("expected an mls_key_package".into()));
        };
        let kp = kp
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(decrypt("key package refused"))?;
        if !kp
            .leaf_node()
            .capabilities()
            .extensions()
            .contains(&ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE))
        {
            return Err(EngineError::InvalidState(
                "key package does not support Allo's group extension".into(),
            ));
        }
        leaf_of(
            u32::MAX,
            kp.leaf_node().credential(),
            kp.leaf_node().signature_key().as_slice(),
        )
        .ok_or_else(|| EngineError::InvalidState("key package credential is not an Allo identity".into()))
    }

    /// Joins the group a stored GroupInfo describes by external commit (RFC 9420 section 12.4.3.2).
    /// `resync` is for an instance that lost its group state but kept its signing key: the commit
    /// removes the former leaf carrying that key. A plain join is refused when such a leaf exists, and a
    /// resync when none does, because every member would refuse the commit (rule 4). The join stays
    /// pending until [`Engine::merge_pending`]. Returns the group id and the commit.
    pub fn join_external(&mut self, group_info: &[u8], resync: bool) -> Result<(Vec<u8>, CommitOut), EngineError> {
        let me = self.identity.as_ref().ok_or(EngineError::NoIdentity)?;
        let MlsMessageBodyIn::GroupInfo(info) = unwire(group_info)? else {
            return Err(EngineError::InvalidState("expected an mls_group_info".into()));
        };
        let group_id = info.group_id().as_slice().to_vec();
        if self.groups.contains_key(&group_id) {
            return Err(EngineError::InvalidState("this engine already holds the group".into()));
        }
        let epoch = info.epoch().as_u64();
        // The tree as it is, verified against the GroupInfo, on a scratch storage. OpenMLS removes a
        // leaf carrying our signature key by itself (a resync); a leaf of our instance id under another
        // key is one no member would let us replace (rule 4).
        let before: Vec<Leaf> = {
            let scratch = OpenMlsRustCrypto::default();
            let tree = info
                .extensions()
                .ratchet_tree()
                .ok_or_else(|| EngineError::Decrypt("the GroupInfo carries no ratchet tree".into()))?
                .ratchet_tree()
                .clone();
            let (public, _) = PublicGroup::from_external(
                scratch.crypto(),
                scratch.storage(),
                tree,
                info.clone(),
                ProposalStore::new(),
            )
            .map_err(decrypt("the GroupInfo could not be joined"))?;
            public
                .members()
                .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
                .collect()
        };
        let my_key = me.signer.public();
        let same_key = before.iter().any(|l| l.signature_public_key == my_key);
        let other_key = before
            .iter()
            .any(|l| l.instance_id == me.instance_id && l.signature_public_key != my_key);
        if other_key {
            return Err(EngineError::InvalidState(
                "the tree holds a leaf of this instance under another key".into(),
            ));
        }
        if resync && !same_key {
            return Err(EngineError::InvalidState(
                "resync: the tree holds no leaf of this instance".into(),
            ));
        }
        if !resync && same_key {
            return Err(EngineError::InvalidState(
                "this instance already holds a leaf in the tree; resync instead".into(),
            ));
        }
        let (group, bundle) = MlsGroup::external_commit_builder()
            .with_config(join_config())
            .build_group(&self.provider, info, me.credential_with_key())
            .map_err(decrypt("the GroupInfo could not be joined"))?
            .leaf_node_parameters(
                LeafNodeParameters::builder()
                    .with_capabilities(leaf_capabilities())
                    .build(),
            )
            .load_psks(self.provider.storage())
            .map_err(invalid("psks"))?
            .build(self.provider.rand(), self.provider.crypto(), &me.signer, |_| true)
            .map_err(decrypt("the GroupInfo could not be joined"))?
            .finalize(&self.provider)
            .map_err(decrypt("the GroupInfo could not be joined"))?;
        let (commit, _, _) = bundle.into_messages();
        let commit = wire(&commit)?;
        let group_info = wire(
            &group
                .export_group_info(self.provider.crypto(), &me.signer, true)
                .map_err(invalid("group info"))?,
        )?;
        self.groups.insert(group_id.clone(), group);
        self.pending_joins.insert(group_id.clone());
        Ok((
            group_id,
            CommitOut {
                commit,
                welcome: None,
                group_info,
                epoch,
            },
        ))
    }

    /// Encrypts an application message.
    pub fn encrypt(&mut self, group_id: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, EngineError> {
        let signer = &self.identity.as_ref().ok_or(EngineError::NoIdentity)?.signer;
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        if !group.is_active() {
            return Err(EngineError::InvalidState("this leaf is no longer in the group".into()));
        }
        let message = group
            .create_message(provider, signer, plaintext)
            .map_err(invalid("encrypt"))?;
        wire(&message)
    }

    /// The epoch and content type a group message claims, read off the wire.
    fn peek(message: &ProtocolMessage) -> (u64, ContentType) {
        (message.epoch().as_u64(), message.content_type())
    }

    /// Processes one handshake or application message of a group (rules 1, 4 and 5).
    pub fn process(
        &mut self,
        group_id: &[u8],
        message: &[u8],
        admission: Option<&Admission>,
    ) -> Result<Processed, EngineError> {
        let protocol: ProtocolMessage = match unwire(message)? {
            MlsMessageBodyIn::PrivateMessage(m) => m.into(),
            MlsMessageBodyIn::PublicMessage(m) => m.into(),
            _ => return Err(EngineError::Decrypt("not a group message".into())),
        };
        let provider = &self.provider;
        let group = self.groups.get_mut(group_id).ok_or(EngineError::UnknownGroup)?;
        let state = group.epoch().as_u64();
        let (epoch, content_type) = Self::peek(&protocol);
        if epoch > state {
            return Err(EngineError::FutureEpoch { message: epoch, state });
        }
        if content_type != ContentType::Application && epoch < state {
            return Err(EngineError::StaleEpoch { message: epoch, state });
        }
        if !group.is_active() {
            return Err(EngineError::Decrypt("this leaf is no longer in the group".into()));
        }
        let own_leaf = group.own_leaf_index();
        let channel = channel_of(group.extensions());
        let processed = group
            .process_message(provider, protocol)
            .map_err(|e| EngineError::Decrypt(format!("mls message rejected: {e:?}")))?;
        let sender = processed.sender().clone();
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => {
                let sender = match sender {
                    Sender::Member(index) => group
                        .member_at(index)
                        .and_then(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key)),
                    _ => None,
                };
                let plaintext = app.into_bytes();
                if let Some(channel) = &channel {
                    let admin = sender.as_ref().is_some_and(|l| channel.is_admin(&l.account_id));
                    if !admin && !is_reaction(&plaintext) {
                        *self.dropped.entry(group_id.to_vec()).or_default() += 1;
                        return Ok(Processed::Dropped { epoch, sender });
                    }
                }
                Ok(Processed::Application {
                    plaintext,
                    epoch,
                    sender,
                })
            }
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                if let Some(channel) = &channel {
                    // Rule 6: a member's commit only from an admin; an external one (a follower's own join or resync) is
                    // admitted below; and in every case the channel and its id stay.
                    if let Sender::Member(index) = sender {
                        let committer = group
                            .member_at(index)
                            .and_then(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key));
                        if !committer.is_some_and(|l| channel.is_admin(&l.account_id)) {
                            return Err(EngineError::Forbidden(
                                "a commit from a device that is not an admin's".into(),
                            ));
                        }
                    } else if !matches!(sender, Sender::NewMemberCommit) {
                        return Err(EngineError::Forbidden("a commit from outside the group".into()));
                    }
                    match channel_of(staged.group_context().extensions()) {
                        Some(next) if next.channel_id == channel.channel_id => {
                            if next != *channel && !matches!(sender, Sender::Member(_)) {
                                return Err(EngineError::Forbidden("an external commit changes the admins".into()));
                            }
                        }
                        _ => return Err(EngineError::Forbidden("a commit drops or replaces the channel".into())),
                    }
                }
                let external = matches!(sender, Sender::NewMemberCommit);
                let before: Vec<Leaf> = group
                    .members()
                    .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
                    .collect();
                // Rule 7: the context's roster and member list change only by a member's commit, a direct conversation's
                // never; a list once there is never dropped.
                let next_extensions = staged.group_context().extensions();
                if external && next_extensions != group.extensions() {
                    return Err(EngineError::JoinRefused(
                        "an external commit changes the group's context".into(),
                    ));
                }
                if let Some(roster) = roster_of(group.extensions()) {
                    let next = roster_of(next_extensions);
                    if next.as_ref() != Some(&roster) {
                        // Rule 8: a group's roster changes only by its admin's commit, and it stays a group.
                        let by_admin = match sender {
                            Sender::Member(index) => group
                                .member_at(index)
                                .and_then(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
                                .is_some_and(|l| roster.is_admin(&l.account_id)),
                            _ => false,
                        };
                        if !roster.is_group() {
                            return Err(EngineError::Forbidden(
                                "a commit changes a direct conversation's accounts".into(),
                            ));
                        }
                        if !by_admin || !next.as_ref().is_some_and(Roster::is_group) {
                            return Err(EngineError::Forbidden(
                                "a commit changes a group's members and is not an admin's".into(),
                            ));
                        }
                    }
                }
                let admitted = admitted_accounts(next_extensions);
                if admitted_accounts(group.extensions()).is_some() && admitted.is_none() {
                    return Err(EngineError::Forbidden(
                        "a commit drops the accounts the group admits".into(),
                    ));
                }
                let removed_indexes: Vec<u32> = staged
                    .remove_proposals()
                    .map(|p| p.remove_proposal().removed().u32())
                    .collect();
                let removed: Vec<Leaf> = before
                    .iter()
                    .filter(|l| removed_indexes.contains(&l.leaf_index))
                    .cloned()
                    .collect();
                let mut added = vec![];
                for proposal in staged.add_proposals() {
                    let node = proposal.add_proposal().key_package().leaf_node();
                    added.push(
                        leaf_of(u32::MAX, node.credential(), node.signature_key().as_slice())
                            .ok_or_else(|| EngineError::Forbidden("an added leaf is not an Allo identity".into()))?,
                    );
                }
                let mut replaces_us = false;
                if external {
                    let joiner = staged
                        .update_path_leaf_node()
                        .ok_or_else(|| EngineError::JoinRefused("an external commit carries no path".into()))?;
                    let leaf =
                        leaf_of(u32::MAX, joiner.credential(), joiner.signature_key().as_slice()).ok_or_else(|| {
                            EngineError::JoinRefused("the joiner's credential is not an Allo identity".into())
                        })?;
                    admit(group, &leaf, &removed_indexes, admission)?;
                    if admitted.is_none() && !legacy_admits(&before, &leaf.account_id) {
                        return Err(EngineError::JoinRefused(format!(
                            "account {} is not in this conversation",
                            leaf.account_id
                        )));
                    }
                    replaces_us = removed_indexes.contains(&own_leaf.u32());
                    added.push(leaf);
                }
                if let Some(accounts) = &admitted {
                    let staying = before
                        .iter()
                        .filter(|l| !removed_indexes.contains(&l.leaf_index))
                        .chain(added.iter());
                    for leaf in staying {
                        if !accounts.contains(&leaf.account_id) {
                            let why = format!("account {} is not admitted to this group", leaf.account_id);
                            return Err(if external {
                                EngineError::JoinRefused(why)
                            } else {
                                EngineError::Forbidden(why)
                            });
                        }
                    }
                }
                let removed_self = staged.self_removed() || replaces_us;
                group.merge_staged_commit(provider, *staged).map_err(invalid("merge"))?;
                let after: Vec<Leaf> = group
                    .members()
                    .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
                    .collect();
                for leaf in &mut added {
                    if let Some(now) = after.iter().find(|l| {
                        l.instance_id == leaf.instance_id && l.signature_public_key == leaf.signature_public_key
                    }) {
                        leaf.leaf_index = now.leaf_index;
                    }
                }
                let accounts =
                    |leaves: &[Leaf]| -> HashSet<String> { leaves.iter().map(|l| l.account_id.clone()).collect() };
                let (had, has) = (accounts(&before), accounts(&after));
                let mut accounts_added: Vec<String> = has.difference(&had).cloned().collect();
                let mut accounts_removed: Vec<String> = had.difference(&has).cloned().collect();
                accounts_added.sort();
                accounts_removed.sort();
                Ok(Processed::Commit {
                    epoch,
                    removed_self,
                    added,
                    removed,
                    accounts_added,
                    accounts_removed,
                })
            }
            ProcessedMessageContent::ProposalMessage(proposal) => {
                if let Some(channel) = &channel {
                    let proposer = match sender {
                        Sender::Member(index) => group
                            .member_at(index)
                            .and_then(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key)),
                        _ => None,
                    };
                    if !proposer.is_some_and(|l| channel.is_admin(&l.account_id)) {
                        return Err(EngineError::Forbidden(
                            "a proposal from a device that is not an admin's".into(),
                        ));
                    }
                }
                group
                    .store_pending_proposal(provider.storage(), *proposal)
                    .map_err(invalid("proposal"))?;
                Ok(Processed::Proposal { epoch })
            }
            ProcessedMessageContent::OwnPrivateMessage => Ok(Processed::Own { epoch }),
            other => Err(EngineError::Decrypt(format!("unexpected message: {other:?}"))),
        }
    }

    /// Forgets a group: its state and secrets leave the engine (a left or corrupt group; a resync
    /// starts from here).
    pub fn delete_group(&mut self, group_id: &[u8]) -> Result<(), EngineError> {
        let mut group = self.groups.remove(group_id).ok_or(EngineError::UnknownGroup)?;
        group.delete(self.provider.storage()).map_err(invalid("delete"))?;
        Ok(())
    }

    pub fn members(&self, group_id: &[u8]) -> Result<Vec<Leaf>, EngineError> {
        let group = self.group(group_id)?;
        Ok(group
            .members()
            .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
            .collect())
    }

    pub fn epoch(&self, group_id: &[u8]) -> Result<u64, EngineError> {
        Ok(self.group(group_id)?.epoch().as_u64())
    }

    pub fn own_leaf_index(&self, group_id: &[u8]) -> Result<u32, EngineError> {
        Ok(self.group(group_id)?.own_leaf_index().u32())
    }

    pub fn is_active(&self, group_id: &[u8]) -> Result<bool, EngineError> {
        Ok(self.group(group_id)?.is_active())
    }

    pub fn group_ids(&self) -> Vec<Vec<u8>> {
        let mut ids: Vec<Vec<u8>> = self.groups.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// The whole state: the identity and OpenMLS's storage (every group, key package and secret), in
    /// the clear. The host encrypts it at rest (`crypto.md` section 8).
    pub fn export_state(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(STATE_MAGIC_V2);
        match &self.identity {
            None => out.push(0),
            Some(i) => {
                out.push(1);
                put(&mut out, i.account_id.as_bytes());
                put(&mut out, i.instance_id.as_bytes());
                put(&mut out, &i.signer.tls_serialize_detached().expect("signer encodes"));
            }
        }
        let ids = self.group_ids();
        out.extend_from_slice(&(ids.len() as u32).to_be_bytes());
        for id in &ids {
            put(&mut out, id);
            out.push(u8::from(self.pending_joins.contains(id)));
        }
        let values = self.provider.storage().values.read().expect("storage lock");
        let mut entries: Vec<(&Vec<u8>, &Vec<u8>)> = values.iter().collect();
        entries.sort();
        out.extend_from_slice(&(entries.len() as u32).to_be_bytes());
        for (k, v) in entries {
            put(&mut out, k);
            put(&mut out, v);
        }
        // v2: the transfer key's seed, a prepared device's keys, the verified directory.
        put(&mut out, self.transfer_seed.as_deref().unwrap_or(&[]));
        match &self.prepared {
            None => out.push(0),
            Some((signer, seed)) => {
                out.push(1);
                put(&mut out, &signer.tls_serialize_detached().expect("signer encodes"));
                put(&mut out, seed);
            }
        }
        put(&mut out, &self.directory.to_bytes());
        put(&mut out, &self.app_data);
        out
    }

    /// The whole state sealed for rest under `storage_key` (32 bytes, kept by the host in a `SecretVault`): AES-256-GCM,
    /// a fresh 12-byte nonce in front, the format's name bound as additional data. What reaches a disk is only this.
    pub fn export_sealed(&self, storage_key: &[u8]) -> Result<Vec<u8>, EngineError> {
        if storage_key.len() != 32 {
            return Err(EngineError::InvalidState("a storage key is 32 bytes".into()));
        }
        let nonce = self.random(12)?;
        let sealed = self
            .provider
            .crypto()
            .aead_encrypt(
                AeadType::Aes256Gcm,
                storage_key,
                &self.export_state(),
                &nonce,
                SEALED_STATE_AAD,
            )
            .map_err(invalid("seal state"))?;
        Ok([nonce, sealed].concat())
    }

    /// An engine from [`Engine::export_sealed`]: `unreadable` when the key is not the one it was sealed under or the bytes
    /// were altered.
    pub fn import_sealed(storage_key: &[u8], sealed: &[u8]) -> Result<Engine, EngineError> {
        if storage_key.len() != 32 || sealed.len() < 12 + 16 {
            return Err(EngineError::InvalidState("a sealed state and its 32-byte key".into()));
        }
        let crypto = OpenMlsRustCrypto::default();
        let state = crypto
            .crypto()
            .aead_decrypt(
                AeadType::Aes256Gcm,
                storage_key,
                &sealed[12..],
                &sealed[..12],
                SEALED_STATE_AAD,
            )
            .map_err(|_| EngineError::Decrypt("the sealed state does not open under this key".into()))?;
        Engine::import_state(&state)
    }

    /// An engine from [`Engine::export_state`].
    pub fn import_state(bytes: &[u8]) -> Result<Engine, EngineError> {
        let bad = || EngineError::InvalidState("the state bytes do not decode".into());
        let mut r = Reader { bytes, at: 0 };
        let magic = r.take(STATE_MAGIC.len()).ok_or_else(bad)?;
        let v2 = magic == STATE_MAGIC_V2;
        if magic != STATE_MAGIC && !v2 {
            return Err(bad());
        }
        let mut engine = Engine::new();
        let has_identity = r.take(1).ok_or_else(bad)?[0];
        let identity = if has_identity == 1 {
            let account_id = String::from_utf8(r.field().ok_or_else(bad)?.to_vec()).map_err(|_| bad())?;
            let instance_id = String::from_utf8(r.field().ok_or_else(bad)?.to_vec()).map_err(|_| bad())?;
            let mut signer_bytes = r.field().ok_or_else(bad)?;
            let signer = SignatureKeyPair::tls_deserialize(&mut signer_bytes).map_err(|_| bad())?;
            Some(Identity {
                account_id,
                instance_id,
                signer,
            })
        } else {
            None
        };
        let group_count = r.u32().ok_or_else(bad)?;
        let mut ids = Vec::new();
        for _ in 0..group_count {
            let id = r.field().ok_or_else(bad)?.to_vec();
            if r.take(1).ok_or_else(bad)?[0] == 1 {
                engine.pending_joins.insert(id.clone());
            }
            ids.push(id);
        }
        let entries = r.u32().ok_or_else(bad)?;
        {
            let mut values = engine.provider.storage().values.write().expect("storage lock");
            for _ in 0..entries {
                let k = r.field().ok_or_else(bad)?.to_vec();
                let v = r.field().ok_or_else(bad)?.to_vec();
                values.insert(k, v);
            }
        }
        if v2 {
            let seed = r.field().ok_or_else(bad)?;
            if !seed.is_empty() {
                engine.transfer_seed = Some(seed.to_vec());
            }
            if r.take(1).ok_or_else(bad)?[0] == 1 {
                let mut signer_bytes = r.field().ok_or_else(bad)?;
                let signer = SignatureKeyPair::tls_deserialize(&mut signer_bytes).map_err(|_| bad())?;
                let seed = r.field().ok_or_else(bad)?.to_vec();
                engine.prepared = Some((signer, seed));
            }
            engine.directory = Directory::from_bytes(r.field().ok_or_else(bad)?).ok_or_else(bad)?;
            // The host's record, added after the first v2 states: absent in those.
            if r.at < bytes.len() {
                engine.app_data = r.field().ok_or_else(bad)?.to_vec();
            }
        }
        if r.at != bytes.len() {
            return Err(bad());
        }
        for id in ids {
            let group = MlsGroup::load(engine.provider.storage(), &GroupId::from_slice(&id))
                .map_err(invalid("load group"))?
                .ok_or_else(bad)?;
            engine.groups.insert(id, group);
        }
        engine.identity = identity;
        Ok(engine)
    }
}

const STATE_MAGIC: &[u8] = b"allo-engine-state-v1";
const SEALED_STATE_AAD: &[u8] = b"allo-engine-sealed-state-v1";
/// The same length as v1, so the reader takes either: v2 adds the transfer key, a prepared device and the directory.
const STATE_MAGIC_V2: &[u8] = b"allo-engine-state-v2";

fn put(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u32).to_be_bytes());
    out.extend_from_slice(field);
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(n)?;
        let slice = self.bytes.get(self.at..end)?;
        self.at = end;
        Some(slice)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_be_bytes(self.take(4)?.try_into().ok()?))
    }
    fn field(&mut self) -> Option<&'a [u8]> {
        let n = self.u32()? as usize;
        self.take(n)
    }
}

fn leaf_of(leaf_index: u32, credential: &Credential, signature_key: &[u8]) -> Option<Leaf> {
    let (account_id, instance_id) = allo_identity(credential)?;
    Some(Leaf {
        leaf_index,
        account_id,
        instance_id,
        signature_public_key: signature_key.to_vec(),
    })
}

/// Rule 4: an external joiner must be an instance of its account's verified chain carrying the
/// enrolled key, hold no other active leaf, and remove nothing but its own former leaf.
fn admit(group: &MlsGroup, joiner: &Leaf, removed: &[u32], admission: Option<&Admission>) -> Result<(), EngineError> {
    let admission =
        admission.ok_or_else(|| EngineError::JoinRefused("no admission policy for an external joiner".into()))?;
    let members: Vec<Leaf> = group
        .members()
        .filter_map(|m| leaf_of(m.index.u32(), &m.credential, &m.signature_key))
        .collect();
    for idx in removed {
        let leaf = members.iter().find(|m| m.leaf_index == *idx);
        let own = leaf.is_some_and(|l| {
            l.instance_id == joiner.instance_id || l.signature_public_key == joiner.signature_public_key
        });
        if !own {
            return Err(EngineError::JoinRefused(format!(
                "an external commit may only remove the joiner's own former leaf (leaf {idx})"
            )));
        }
    }
    for m in &members {
        if removed.contains(&m.leaf_index) {
            continue;
        }
        if m.instance_id == joiner.instance_id {
            return Err(EngineError::JoinRefused(format!(
                "instance {} already holds an active leaf",
                joiner.instance_id
            )));
        }
        if m.signature_public_key == joiner.signature_public_key {
            return Err(EngineError::JoinRefused(
                "the joiner's signing key is already active in the tree".into(),
            ));
        }
    }
    let trusted = admission
        .trusted
        .get(&joiner.account_id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some((_, key)) = trusted.iter().find(|(id, _)| *id == joiner.instance_id) else {
        return Err(EngineError::JoinRefused(format!(
            "instance {} is not in the verified chain of {}",
            joiner.instance_id, joiner.account_id
        )));
    };
    if *key != joiner.signature_public_key {
        return Err(EngineError::JoinRefused(format!(
            "the joiner's signing key is not the one enrolled for instance {}",
            joiner.instance_id
        )));
    }
    Ok(())
}

/// Rule 6 against devices that go around the engine's own refusals: a follower's or a forged commit built directly on
/// OpenMLS, as a modified client would, must be refused by every honest member with the group untouched.
#[cfg(test)]
mod channel_rules {
    use super::*;

    fn engine(account: &str, instance: &str) -> Engine {
        let mut e = Engine::new();
        e.create_identity(account, instance, None).unwrap();
        e
    }

    /// Alice (admin) and Carol (admin) and Bob (follower, added by Alice's commit) in one channel group.
    fn channel() -> (Engine, Engine, Engine, Vec<u8>) {
        let mut alice = engine("alice", "a1");
        let mut carol = engine("carol", "c1");
        let mut bob = engine("bob", "b1");
        let group = b"channel-group".to_vec();
        let info = ChannelInfo::new("ch-1", &["alice".into(), "carol".into()]).unwrap();
        alice.create_channel(&group, &info).unwrap();
        let kps = vec![
            carol.key_packages(1).unwrap()[0].wire.clone(),
            bob.key_packages(1).unwrap()[0].wire.clone(),
        ];
        let out = alice.commit(&group, &kps, &[]).unwrap();
        alice.merge_pending(&group).unwrap();
        let welcome = out.welcome.unwrap();
        carol.join_welcome(&welcome).unwrap();
        bob.join_welcome(&welcome).unwrap();
        (alice, carol, bob, group)
    }

    /// A commit built straight on OpenMLS by `$e`, its proposals added by the method calls that follow: what a
    /// modified client could send. A macro because OpenMLS does not export the builder's stage type.
    macro_rules! forge {
        ($e:expr, $group:expr, $($chain:tt)*) => {{
            let e: &mut Engine = $e;
            let signer = &e.identity.as_ref().unwrap().signer;
            let provider = &e.provider;
            let g = e.groups.get_mut($group).unwrap();
            let bundle = g
                .commit_builder()
                $($chain)*
                .load_psks(provider.storage())
                .unwrap()
                .build(provider.rand(), provider.crypto(), signer, |_| true)
                .unwrap()
                .stage_commit(provider)
                .unwrap();
            let (commit, _, _) = bundle.into_messages();
            let bytes = wire(&commit).unwrap();
            g.clear_pending_commit(provider.storage()).unwrap();
            bytes
        }};
    }

    #[test]
    fn a_followers_commit_is_refused_by_every_member() {
        let (mut alice, mut carol, mut bob, group) = channel();
        // Bob's engine refuses to make one.
        assert_eq!(bob.commit(&group, &[], &[0]).unwrap_err().code(), "forbidden");
        // A modified client makes it anyway: removing Alice.
        let forged = forge!(&mut bob, &group, .propose_removals([LeafNodeIndex::new(0)]));
        let epoch = carol.epoch(&group).unwrap();
        assert_eq!(carol.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert_eq!(carol.epoch(&group).unwrap(), epoch);
        assert_eq!(alice.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert!(alice.is_active(&group).unwrap());
    }

    #[test]
    fn a_follower_cannot_make_itself_an_admin() {
        let (_alice, mut carol, mut bob, group) = channel();
        let mine = ChannelInfo::new("ch-1", &["bob".into()]).unwrap();
        let forged = forge!(&mut bob, &group, .propose_group_context_extensions(mine.extensions().unwrap()).unwrap());
        assert_eq!(carol.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert_eq!(carol.channel(&group).unwrap().unwrap().admins, vec!["alice", "carol"]);
    }

    #[test]
    fn not_even_an_admin_drops_or_swaps_the_channel() {
        let (mut alice, mut carol, _bob, group) = channel();
        // The extension removed (only the required capabilities kept).
        let bare = Extensions::from_vec(vec![Extension::RequiredCapabilities(
            RequiredCapabilitiesExtension::new(&[ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE)], &[], &[]),
        )])
        .unwrap();
        let forged = forge!(&mut alice, &group, .propose_group_context_extensions(bare).unwrap());
        assert_eq!(carol.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        // Another channel's id.
        let other = ChannelInfo::new("ch-2", &["alice".into()]).unwrap();
        let forged =
            forge!(&mut alice, &group, .propose_group_context_extensions(other.extensions().unwrap()).unwrap());
        assert_eq!(carol.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert_eq!(carol.channel(&group).unwrap().unwrap().channel_id, "ch-1");
    }

    #[test]
    fn a_followers_proposal_is_refused() {
        let (_alice, mut carol, mut bob, group) = channel();
        let signer = &bob.identity.as_ref().unwrap().signer;
        let provider = &bob.provider;
        let g = bob.groups.get_mut(&group).unwrap();
        let (proposal, _) = g
            .propose_remove_member(provider, signer, LeafNodeIndex::new(0))
            .unwrap();
        let bytes = wire(&proposal).unwrap();
        assert_eq!(carol.process(&group, &bytes, None).unwrap_err().code(), "forbidden");
    }

    #[test]
    fn an_admins_commit_is_processed_and_a_follower_seals_only_reactions() {
        let (mut alice, mut carol, mut bob, group) = channel();
        let out = alice.set_channel_admins(&group, &["alice".into()]).unwrap();
        alice.merge_pending(&group).unwrap();
        assert!(matches!(
            carol.process(&group, &out.commit, None).unwrap(),
            Processed::Commit { .. }
        ));
        assert!(matches!(
            bob.process(&group, &out.commit, None).unwrap(),
            Processed::Commit { .. }
        ));
        assert_eq!(bob.channel(&group).unwrap().unwrap().admins, vec!["alice"]);
        // Carol is no admin any more: her post is dropped, her reaction opens.
        let post = carol.encrypt(&group, br#"{"v":1,"t":"text","body":"x"}"#).unwrap();
        assert!(matches!(
            bob.process(&group, &post, None).unwrap(),
            Processed::Dropped { .. }
        ));
        assert_eq!(bob.channel_dropped(&group), 1);
        let reaction = carol
            .encrypt(
                &group,
                br#"{"v":1,"t":"reaction","target":{"kind":"event","id":"e"},"key":"x","op":"add"}"#,
            )
            .unwrap();
        assert!(matches!(
            bob.process(&group, &reaction, None).unwrap(),
            Processed::Application { .. }
        ));
        assert!(is_reaction(br#"{"t":"reaction"}"#));
        assert!(!is_reaction(b"not json"));
    }

    /// Alice and Bob's direct conversation (with its roster), and Carol, a third account with a device of her own.
    fn direct() -> (Engine, Engine, Engine, Vec<u8>) {
        let mut alice = engine("alice", "a1");
        let mut bob = engine("bob", "b1");
        let carol = engine("carol", "c1");
        let group = b"direct-group".to_vec();
        alice
            .create_direct(&group, &Roster::direct("alice", "bob").unwrap())
            .unwrap();
        let kp = bob.key_packages(1).unwrap()[0].wire.clone();
        let out = alice.commit(&group, &[kp], &[]).unwrap();
        alice.merge_pending(&group).unwrap();
        bob.join_welcome(&out.welcome.unwrap()).unwrap();
        (alice, bob, carol, group)
    }

    /// A group of Alice (its admin), Bob and Carol, each with one device in it.
    fn team() -> (Engine, Engine, Engine, Vec<u8>) {
        let mut alice = engine("alice", "a1");
        let mut bob = engine("bob", "b1");
        let mut carol = engine("carol", "c1");
        let group = b"team-group".to_vec();
        let roster = Roster::group(&["alice".into(), "bob".into(), "carol".into()], &["alice".into()]).unwrap();
        alice.create_team(&group, &roster).unwrap();
        let kps = vec![
            bob.key_packages(1).unwrap()[0].wire.clone(),
            carol.key_packages(1).unwrap()[0].wire.clone(),
        ];
        let out = alice.commit(&group, &kps, &[]).unwrap();
        alice.merge_pending(&group).unwrap();
        bob.join_welcome(out.welcome.as_ref().unwrap()).unwrap();
        carol.join_welcome(out.welcome.as_ref().unwrap()).unwrap();
        (alice, bob, carol, group)
    }

    #[test]
    fn a_groups_accounts_change_only_by_an_admins_commit_and_it_stays_a_group() {
        let (mut alice, mut bob, mut carol, group) = team();
        // Bob's engine refuses to build one.
        let fewer = Roster::group(&["alice".into(), "bob".into()], &["alice".into()]).unwrap();
        assert_eq!(
            bob.set_group_roster(&group, &fewer, &[]).unwrap_err().code(),
            "forbidden"
        );
        // A modified client builds it anyway (Carol's leaf removed, the roster without her): Alice and Carol refuse it.
        let forged = forge!(
            &mut bob,
            &group,
            .propose_group_context_extensions(fewer.extensions().unwrap()).unwrap()
            .propose_removals([LeafNodeIndex::new(2)])
        );
        for e in [&mut alice, &mut carol] {
            let epoch = e.epoch(&group).unwrap();
            assert_eq!(e.process(&group, &forged, None).unwrap_err().code(), "forbidden");
            assert_eq!(e.epoch(&group).unwrap(), epoch);
        }
        // Nor may a member make itself an admin.
        let promoted = Roster::group(
            &["alice".into(), "bob".into(), "carol".into()],
            &["alice".into(), "bob".into()],
        )
        .unwrap();
        let forged =
            forge!(&mut bob, &group, .propose_group_context_extensions(promoted.extensions().unwrap()).unwrap());
        assert_eq!(carol.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        // Even the admin cannot turn the group into a direct conversation, or keep a dropped account's leaf.
        let direct = Roster::direct("alice", "bob").unwrap();
        let forged =
            forge!(&mut alice, &group, .propose_group_context_extensions(direct.extensions().unwrap()).unwrap());
        assert_eq!(bob.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        let forged =
            forge!(&mut alice, &group, .propose_group_context_extensions(fewer.extensions().unwrap()).unwrap());
        assert_eq!(bob.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        // The admin's own commit is processed: Carol is out, with her leaf.
        let (out, dropped) = alice.set_group_roster(&group, &fewer, &[]).unwrap();
        assert_eq!(
            dropped.iter().map(|l| l.instance_id.as_str()).collect::<Vec<_>>(),
            ["c1"]
        );
        alice.merge_pending(&group).unwrap();
        assert!(matches!(
            bob.process(&group, &out.commit, None).unwrap(),
            Processed::Commit { .. }
        ));
        assert_eq!(bob.roster(&group).unwrap(), Some(fewer));
        assert_eq!(bob.admitted(&group).unwrap(), Some(vec!["alice".into(), "bob".into()]));
    }

    #[test]
    fn a_rosters_bytes_are_canonical_and_a_direct_conversations_are_as_before() {
        let direct = Roster::direct("bob", "alice").unwrap();
        assert_eq!(direct.to_bytes(), br#"{"accounts":["alice","bob"],"kind":"dm"}"#);
        let group = Roster::group(&["carol".into(), "alice".into()], &["alice".into()]).unwrap();
        assert_eq!(
            group.to_bytes(),
            br#"{"accounts":["alice","carol"],"admins":["alice"],"kind":"group"}"#
        );
        assert_eq!(Roster::from_bytes(&group.to_bytes()), Some(group.clone()));
        let named = group.named(" Viaje ").unwrap();
        assert_eq!(
            named.to_bytes(),
            br#"{"accounts":["alice","carol"],"admins":["alice"],"kind":"group","name":"Viaje"}"#
        );
        assert_eq!(Roster::from_bytes(&named.to_bytes()), Some(named));
        assert!(Roster::group(&["alice".into()], &["alice".into()])
            .unwrap()
            .named(&"x".repeat(101))
            .is_err());
        // An admin outside the accounts, no admin, or another order is no roster.
        assert!(Roster::group(&["alice".into()], &["bob".into()]).is_err());
        assert!(Roster::group(&["alice".into()], &[]).is_err());
        assert_eq!(
            Roster::from_bytes(br#"{"kind":"group","accounts":["alice"],"admins":["alice"]}"#),
            None
        );
    }

    #[test]
    fn a_member_cannot_bring_a_third_account_into_a_direct_conversation() {
        let (mut alice, mut bob, mut carol, group) = direct();
        let kp = carol.key_packages(1).unwrap()[0].wire.clone();
        // Alice's engine refuses to build it.
        assert_eq!(
            alice.commit(&group, std::slice::from_ref(&kp), &[]).unwrap_err().code(),
            "forbidden"
        );
        // A modified client builds it anyway: Bob refuses it, his group untouched.
        let MlsMessageBodyIn::KeyPackage(kp) = unwire(&kp).unwrap() else {
            panic!("a key package")
        };
        let kp = kp.validate(alice.provider.crypto(), ProtocolVersion::Mls10).unwrap();
        let forged = forge!(&mut alice, &group, .propose_adds([kp]));
        let epoch = bob.epoch(&group).unwrap();
        assert_eq!(bob.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert_eq!(bob.epoch(&group).unwrap(), epoch);
        // Nor may a commit rewrite or drop the two accounts.
        let swapped = Roster::direct("alice", "carol").unwrap().extensions().unwrap();
        let forged = forge!(&mut alice, &group, .propose_group_context_extensions(swapped).unwrap());
        assert_eq!(bob.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        let bare = Extensions::from_vec(vec![Extension::RequiredCapabilities(
            RequiredCapabilitiesExtension::new(&[ExtensionType::Unknown(CHANNEL_EXTENSION_TYPE)], &[], &[]),
        )])
        .unwrap();
        let forged = forge!(&mut alice, &group, .propose_group_context_extensions(bare).unwrap());
        assert_eq!(bob.process(&group, &forged, None).unwrap_err().code(), "forbidden");
        assert_eq!(bob.admitted(&group).unwrap(), Some(vec!["alice".into(), "bob".into()]));
    }

    #[test]
    fn a_welcome_into_a_direct_conversation_of_other_accounts_is_refused() {
        // A tree built straight on OpenMLS naming Alice and Bob, that welcomes Carol's device.
        let (mut alice, _bob, mut carol, group) = direct();
        let kp = carol.key_packages(1).unwrap()[0].wire.clone();
        let MlsMessageBodyIn::KeyPackage(kp) = unwire(&kp).unwrap() else {
            panic!("a key package")
        };
        let kp = kp.validate(alice.provider.crypto(), ProtocolVersion::Mls10).unwrap();
        let signer = &alice.identity.as_ref().unwrap().signer;
        let provider = &alice.provider;
        let g = alice.groups.get_mut(&group).unwrap();
        let bundle = g
            .commit_builder()
            .propose_adds([kp])
            .load_psks(provider.storage())
            .unwrap()
            .build(provider.rand(), provider.crypto(), signer, |_| true)
            .unwrap()
            .stage_commit(provider)
            .unwrap();
        let (_, welcome, _) = bundle.into_messages();
        let welcome = wire(&welcome.unwrap()).unwrap();
        assert_eq!(carol.join_welcome(&welcome).unwrap_err().code(), "join_refused");
        assert!(carol.group_ids().is_empty());
    }

    #[test]
    fn a_channel_keeps_its_members_through_an_admin_change() {
        let (mut alice, mut carol, mut bob, group) = channel();
        let out = alice.set_channel_members(&group, &["bob".into()]);
        // A channel from before the list: Bob's leaf is there already, so writing him in is accepted.
        let (out, dropped) = out.unwrap();
        assert!(dropped.is_empty());
        alice.merge_pending(&group).unwrap();
        carol.process(&group, &out.commit, None).unwrap();
        bob.process(&group, &out.commit, None).unwrap();
        // Carol stops being an admin: she stays, as a member, and Bob stays.
        let out = alice.set_channel_admins(&group, &["alice".into()]).unwrap();
        alice.merge_pending(&group).unwrap();
        assert!(matches!(
            bob.process(&group, &out.commit, None).unwrap(),
            Processed::Commit { .. }
        ));
        let info = bob.channel(&group).unwrap().unwrap();
        assert_eq!(info.admins, vec!["alice"]);
        assert_eq!(info.members, Some(vec!["bob".into(), "carol".into()]));
    }

    #[test]
    fn a_channel_survives_the_state_round_trip() {
        let (alice, _carol, _bob, group) = channel();
        let restored = Engine::import_state(&alice.export_state()).unwrap();
        assert_eq!(restored.channel(&group).unwrap(), alice.channel(&group).unwrap());
    }
}
