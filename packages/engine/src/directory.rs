//! The verified device lists (ADR 0003, 3.2): what this engine has checked against Key Transparency, kept in its state.
//!
//! The first epoch it trusts pins the log's two keys (the log key that signs each epoch, the VRF key that hides labels);
//! a later answer under other keys is refused, so a server cannot swap the log. Each account's device list is stored
//! only from a lookup proof that verifies against a signed epoch, and never rolls back to an older epoch or version.
//! Every rule that admits, encrypts to or alerts about a device reads these lists, never the server's word.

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

    fn from_json(v: &Value) -> Option<Device> {
        let o = v.as_object()?;
        let s = |k: &str| o.get(k).and_then(Value::as_str).map(str::to_string);
        Some(Device {
            id: s("id")?,
            app: s("app")?,
            platform: s("platform")?,
            sign: s("sign")?,
            transfer: s("transfer")?,
        })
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

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Directory {
    /// (VRF public key, log signing public key), pinned by the first trusted epoch.
    pins: Option<(Vec<u8>, Vec<u8>)>,
    /// The newest epoch trusted.
    head: u64,
    lists: BTreeMap<String, VerifiedList>,
}

fn bad(what: &str) -> EngineError {
    EngineError::Decrypt(format!("key transparency: {what}"))
}

/// A device list as `allo-kt` publishes it (a JSON array of entries).
pub fn parse_devices(value: &[u8]) -> Result<Vec<Device>, EngineError> {
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(value) else {
        return Err(bad("the device list is not a JSON array"));
    };
    items
        .iter()
        .map(|v| Device::from_json(v).ok_or_else(|| bad("a device entry is malformed")))
        .collect()
}

impl Directory {
    /// Trusts a signed epoch from `GET /v1/kt/epoch`: pins the log's keys the first time, refuses others after.
    pub fn trust_epoch(
        &mut self,
        vrf: &[u8],
        log: &[u8],
        epoch: u64,
        root_hash: &[u8],
        signature: &[u8],
    ) -> Result<u64, EngineError> {
        if let Some((pinned_vrf, pinned_log)) = &self.pins {
            if pinned_vrf != vrf || pinned_log != log {
                return Err(bad("the log's keys are not the ones this device pinned"));
            }
        }
        kt::verify_epoch(log, epoch, root_hash, signature)?;
        if self.pins.is_none() {
            self.pins = Some((vrf.to_vec(), log.to_vec()));
        }
        self.head = self.head.max(epoch);
        Ok(self.head)
    }

    pub fn has_pins(&self) -> bool {
        self.pins.is_some()
    }

    pub fn head(&self) -> u64 {
        self.head
    }

    /// Verifies a lookup proof of `account` at a signed epoch and stores its device list. An answer older than the list
    /// held (by epoch or version) is refused: the server cannot roll a list back.
    pub fn accept_lookup(
        &mut self,
        account: &str,
        epoch: u64,
        root_hash: &[u8],
        signature: &[u8],
        proof: &[u8],
    ) -> Result<(VerifiedList, ListChange), EngineError> {
        let (vrf, log) = self
            .pins
            .clone()
            .ok_or_else(|| bad("no epoch trusted yet: trust one first"))?;
        kt::verify_epoch(&log, epoch, root_hash, signature)?;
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
        self.head = self.head.max(epoch);
        self.lists.insert(account.to_string(), list.clone());
        Ok((list, change))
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
            "pins": self.pins.as_ref().map(|(v, l)| json!([B64.encode(v), B64.encode(l)])),
            "head": self.head,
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
        Some(Directory { pins, head, lists })
    }
}
