//! The verified device lists (ADR 0003, 3.2): what this engine has checked against Key Transparency, kept in its state.
//!
//! The log's two keys (the log key that signs each epoch, the VRF key that hides labels) are Allo's, compiled into the
//! engine (`kt_log`): an answer under any other keys is refused, from the very first, so no server can hand a device
//! another log. The engine keeps the newest epoch it trusts with its root hash; a newer epoch is trusted only through an
//! append-only (audit) proof from that root (`audit`), and the same epoch with another root is a split view, refused.
//! Each account's device list is stored only from a lookup proof that verifies against a signed epoch it trusts, and
//! never rolls back to an older epoch or version. Every rule that admits, encrypts to or alerts about a device reads
//! these lists, never the server's word.

use std::collections::BTreeMap;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

use crate::engine::{EngineError, Leaf};
use crate::kt;

/// One device of an account as the directory states it (`allo-kt`'s `DeviceEntry`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    pub id: String,
    pub app: String,
    pub platform: String,
    /// The device's Ed25519 key (base64): its MLS signature key and request-signing key.
    pub sign: String,
    /// Its X25519 transfer key (base64), for history.
    pub transfer: String,
}

impl Device {
    fn json(&self) -> Value {
        json!({ "id": self.id, "app": self.app, "platform": self.platform, "sign": self.sign, "transfer": self.transfer })
    }

    /// An entry in `allo-kt-wire`'s keys, as the log publishes it and this engine keeps it.
    fn from_json(v: &Value) -> Option<Device> {
        allo_kt_wire::DeviceEntry::from_json(v).map(Device::from)
    }
}

impl From<allo_kt_wire::DeviceEntry> for Device {
    fn from(e: allo_kt_wire::DeviceEntry) -> Device {
        Device {
            id: e.instance_id,
            app: e.application_id,
            platform: e.platform,
            sign: e.signing_public_key,
            transfer: e.transfer_public_key,
        }
    }
}

/// An account's device list, as verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedList {
    pub epoch: u64,
    pub version: u64,
    pub devices: Vec<Device>,
}

/// What a newly verified list changed against the one held before.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ListChange {
    /// No list was held for the account before.
    pub first: bool,
    pub added: Vec<Device>,
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Directory {
    /// (VRF public key, log signing public key): Allo's log (`kt_log`), or a test's (`use_log`, test builds only).
    pins: (Vec<u8>, Vec<u8>),
    /// The newest epoch trusted, and its root hash (`None` before the first, and in a state saved before roots were
    /// kept: its next signed epoch starts the chain again).
    head: u64,
    head_root: Option<Vec<u8>>,
    lists: BTreeMap<String, VerifiedList>,
}

impl Default for Directory {
    fn default() -> Self {
        Directory {
            pins: crate::kt_log::allo_log(),
            head: 0,
            head_root: None,
            lists: BTreeMap::new(),
        }
    }
}

fn bad(what: &str) -> EngineError {
    EngineError::Decrypt(format!("key transparency: {what}"))
}

/// A device list as `allo-kt` publishes it (`allo-kt-wire`'s format, the one definition).
pub fn parse_devices(value: &[u8]) -> Result<Vec<Device>, EngineError> {
    let entries =
        allo_kt_wire::parse_device_list(value).ok_or_else(|| bad("the device list is not a JSON array of entries"))?;
    Ok(entries.into_iter().map(Device::from).collect())
}

impl Directory {
    /// Tests only (`test-log`): run against another log, before this engine trusted anything.
    #[cfg(feature = "test-log")]
    pub fn use_log(&mut self, vrf: &[u8], log: &[u8]) -> Result<(), EngineError> {
        let same = self.pins.0 == vrf && self.pins.1 == log;
        if !same && (self.head_root.is_some() || !self.lists.is_empty()) {
            return Err(bad("this engine already trusts another log"));
        }
        self.pins = (vrf.to_vec(), log.to_vec());
        Ok(())
    }

    fn is_the_log(&self, vrf: &[u8], log: &[u8]) -> Result<(), EngineError> {
        if self.pins.0 != vrf || self.pins.1 != log {
            return Err(bad("the log's keys are not Allo's"));
        }
        Ok(())
    }

    /// An answer at `epoch` under `root_hash`, already signed: past the head it needs an audit first (`KtBehind`); at
    /// the head it must be the head's root (anything else is a split view); before the head it is an older answer.
    fn at_trusted(&self, epoch: u64, root_hash: &[u8]) -> Result<(), EngineError> {
        let Some(root) = &self.head_root else {
            return Err(bad("no epoch trusted yet: trust one first"));
        };
        if epoch > self.head {
            return Err(EngineError::KtBehind {
                head: self.head,
                wanted: epoch,
            });
        }
        if epoch == self.head && root.as_slice() != root_hash {
            return Err(bad(&format!("split view: two roots for epoch {epoch}")));
        }
        Ok(())
    }

    /// Trusts a signed epoch from `GET /v1/kt/epoch` (its keys must be Allo's). The first one starts the chain; a later
    /// one must be the head itself (same root) or older; a newer one needs `audit` first (`KtBehind`).
    pub fn trust_epoch(
        &mut self,
        vrf: &[u8],
        log: &[u8],
        epoch: u64,
        root_hash: &[u8],
        signature: &[u8],
    ) -> Result<u64, EngineError> {
        self.is_the_log(vrf, log)?;
        kt::verify_epoch(log, epoch, root_hash, signature)?;
        if self.head_root.is_none() {
            if epoch < self.head {
                return Err(bad("the answer is older than the epoch this device trusts"));
            }
            self.head = epoch;
            self.head_root = Some(root_hash.to_vec());
            return Ok(self.head);
        }
        self.at_trusted(epoch, root_hash)?;
        Ok(self.head)
    }

    /// Moves the head along an append-only proof (`GET /v1/kt/audit?from=<head>&to=…`): `epochs` are the signed roots
    /// from the head to the new one, consecutive, oldest first, the first exactly the head; `proof` shows each epoch only
    /// adds to the one before. Returns the new head.
    pub fn audit(&mut self, epochs: &[(u64, Vec<u8>, Vec<u8>)], proof: &[u8]) -> Result<u64, EngineError> {
        let Some(root) = self.head_root.clone() else {
            return Err(bad("no epoch trusted yet: trust one first"));
        };
        let Some((first, first_root, _)) = epochs.first() else {
            return Err(bad("an audit names its epochs"));
        };
        if *first != self.head || *first_root != root {
            return Err(bad("the audit does not start at the trusted epoch"));
        }
        if epochs.len() < 2 {
            return Ok(self.head);
        }
        for (i, (epoch, root_hash, signature)) in epochs.iter().enumerate() {
            if *epoch != self.head + i as u64 {
                return Err(bad("the audit's epochs are not consecutive"));
            }
            kt::verify_epoch(&self.pins.1, *epoch, root_hash, signature)?;
        }
        let hashes: Vec<Vec<u8>> = epochs.iter().map(|(_, r, _)| r.clone()).collect();
        kt::verify_audit(&hashes, proof)?;
        let (last, last_root, _) = epochs.last().expect("at least two");
        self.head = *last;
        self.head_root = Some(last_root.clone());
        Ok(self.head)
    }

    pub fn head(&self) -> u64 {
        self.head
    }

    /// Verifies a lookup proof of `account` at a signed epoch this engine trusts and stores its device list. An answer
    /// older than the list held (by epoch or version) is refused: the server cannot roll a list back.
    pub fn accept_lookup(
        &mut self,
        account: &str,
        epoch: u64,
        root_hash: &[u8],
        signature: &[u8],
        proof: &[u8],
    ) -> Result<(VerifiedList, ListChange), EngineError> {
        let (vrf, log) = self.pins.clone();
        kt::verify_epoch(&log, epoch, root_hash, signature)?;
        self.at_trusted(epoch, root_hash)?;
        let (value, version) = kt::verify_lookup(&vrf, epoch, root_hash, account, proof)?;
        let devices = parse_devices(&value)?;
        let held = self.lists.get(account).cloned();
        if let Some(h) = &held {
            if epoch < h.epoch || version < h.version {
                return Err(bad("the answer is older than the list this device holds"));
            }
        }
        let change = match &held {
            None => ListChange {
                first: true,
                added: devices.clone(),
                removed: vec![],
            },
            Some(h) => ListChange {
                first: false,
                added: devices
                    .iter()
                    .filter(|d| !h.devices.iter().any(|o| o.id == d.id && o.sign == d.sign))
                    .cloned()
                    .collect(),
                removed: h
                    .devices
                    .iter()
                    .filter(|o| !devices.iter().any(|d| d.id == o.id))
                    .map(|o| o.id.clone())
                    .collect(),
            },
        };
        let list = VerifiedList {
            epoch,
            version,
            devices,
        };
        self.lists.insert(account.to_string(), list.clone());
        Ok((list, change))
    }

    /// Verifies a history proof of `account` at a signed epoch this engine trusts (self-monitoring, ADR 0003, 3.2): every
    /// version of its device list, newest first. The newest must agree with the list held at the same version, and none
    /// may be older than it; a device added and removed between two checks still shows in it.
    pub fn accept_history(
        &self,
        account: &str,
        epoch: u64,
        root_hash: &[u8],
        signature: &[u8],
        proof: &[u8],
    ) -> Result<Vec<VerifiedList>, EngineError> {
        let (vrf, log) = self.pins.clone();
        kt::verify_epoch(&log, epoch, root_hash, signature)?;
        self.at_trusted(epoch, root_hash)?;
        let versions = kt::verify_history(&vrf, epoch, root_hash, account, proof)?
            .into_iter()
            .map(|(epoch, version, value)| {
                Ok(VerifiedList {
                    epoch,
                    version,
                    devices: parse_devices(&value)?,
                })
            })
            .collect::<Result<Vec<_>, EngineError>>()?;
        if let Some(held) = self.lists.get(account) {
            let newest = versions.iter().map(|v| v.version).max().unwrap_or(0);
            if newest < held.version {
                return Err(bad("the history is older than the list this device holds"));
            }
            if let Some(same) = versions.iter().find(|v| v.version == held.version) {
                if same.devices != held.devices {
                    return Err(bad("the history and the verified list disagree"));
                }
            }
        }
        Ok(versions)
    }

    pub fn list(&self, account: &str) -> Option<&VerifiedList> {
        self.lists.get(account)
    }

    /// The device of `leaf`'s account with its instance id and signing key, when the verified list holds it.
    pub fn verifies(&self, leaf: &Leaf) -> bool {
        self.verifies_key(&leaf.account_id, &leaf.instance_id, &leaf.signature_public_key)
    }

    pub fn verifies_key(&self, account: &str, instance: &str, key: &[u8]) -> bool {
        let sign = B64.encode(key);
        self.lists
            .get(account)
            .is_some_and(|l| l.devices.iter().any(|d| d.id == instance && d.sign == sign))
    }

    /// The accounts of `leaves` this engine cannot vouch for: no list held, or a leaf the list does not hold. Sorted, once
    /// each. The host looks them up again; a leaf still absent after that is a device the log never published.
    pub fn unverified(&self, leaves: &[Leaf]) -> Vec<String> {
        let mut out: Vec<String> = leaves
            .iter()
            .filter(|l| !self.verifies(l))
            .map(|l| l.account_id.clone())
            .collect();
        out.sort();
        out.dedup();
        out
    }

    /// Every verified device as the admission rule reads it: account → (instance id, Ed25519 key).
    pub fn trusted(&self) -> BTreeMap<String, Vec<(String, Vec<u8>)>> {
        self.lists
            .iter()
            .map(|(account, list)| {
                let devices = list
                    .devices
                    .iter()
                    .filter_map(|d| B64.decode(&d.sign).ok().map(|k| (d.id.clone(), k)))
                    .collect();
                (account.clone(), devices)
            })
            .collect()
    }

    pub fn list_json(list: &VerifiedList) -> Value {
        json!({
            "epoch": list.epoch,
            "version": list.version,
            "devices": list.devices.iter().map(Device::json).collect::<Vec<_>>(),
        })
    }

    pub fn change_json(change: &ListChange) -> Value {
        json!({
            "first": change.first,
            "added": change.added.iter().map(Device::json).collect::<Vec<_>>(),
            "removed": change.removed,
        })
    }

    /// The directory in the engine's saved state (JSON: it is small and read once).
    pub fn to_bytes(&self) -> Vec<u8> {
        let lists: serde_json::Map<String, Value> = self
            .lists
            .iter()
            .map(|(a, l)| (a.clone(), Self::list_json(l)))
            .collect();
        json!({
            "pins": json!([B64.encode(&self.pins.0), B64.encode(&self.pins.1)]),
            "head": self.head,
            "headRoot": self.head_root.as_ref().map(|r| B64.encode(r)),
            "lists": lists,
        })
        .to_string()
        .into_bytes()
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Directory> {
        let v: Value = serde_json::from_slice(bytes).ok()?;
        let pins = match v.get("pins") {
            Some(Value::Array(p)) if p.len() == 2 => {
                Some((B64.decode(p[0].as_str()?).ok()?, B64.decode(p[1].as_str()?).ok()?))
            }
            _ => None,
        };
        let head = v.get("head")?.as_u64()?;
        let mut lists = BTreeMap::new();
        for (account, l) in v.get("lists")?.as_object()? {
            let devices = l
                .get("devices")?
                .as_array()?
                .iter()
                .map(Device::from_json)
                .collect::<Option<Vec<_>>>()?;
            lists.insert(
                account.clone(),
                VerifiedList {
                    epoch: l.get("epoch")?.as_u64()?,
                    version: l.get("version")?.as_u64()?,
                    devices,
                },
            );
        }
        let head_root = match v.get("headRoot") {
            Some(Value::String(r)) => Some(B64.decode(r).ok()?),
            _ => None,
        };
        let mut directory = Directory {
            pins: Directory::default().pins,
            head,
            head_root,
            lists,
        };
        match pins {
            // What this state verified, it verified under Allo's log: keep it.
            Some(p) if p == directory.pins => {}
            // A test's log, in a test build: keep running against it.
            #[cfg(feature = "test-log")]
            Some(p) => directory.pins = p,
            // Under another log (or none): forget what it verified; it is looked up again under Allo's.
            _ => {
                directory.head = 0;
                directory.head_root = None;
                directory.lists.clear();
            }
        }
        Some(directory)
    }
}
