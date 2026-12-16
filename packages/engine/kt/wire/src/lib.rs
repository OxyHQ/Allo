//! The bytes Allo's Key Transparency log (`allo-kt`, run by the backend) and its clients (`allo-engine`) must agree on,
//! written once: the message each epoch's signature covers, and an account's device list as the directory's value.
//! `allo-kt` signs and publishes these bytes; the engine verifies the signature and reads the list back. Two copies drifting
//! apart would make every device refuse every epoch (or read a list the log never published), so neither side writes its own.

use serde_json::Value;

/// The message an epoch signature covers: the format, the epoch and the root hash.
pub fn epoch_message(epoch: u64, root_hash: &[u8]) -> Vec<u8> {
    let mut m = b"allo-kt-epoch-v1\n".to_vec();
    m.extend_from_slice(epoch.to_string().as_bytes());
    m.push(b'\n');
    m.extend_from_slice(root_hash);
    m
}

/// One device of an account as the directory states it. Its JSON keys are `id`, `app`, `platform`, `sign` (the device's
/// Ed25519 key, base64) and `transfer` (its X25519 transfer key, base64).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct DeviceEntry {
    pub instance_id: String,
    pub application_id: String,
    pub platform: String,
    pub signing_public_key: String,
    pub transfer_public_key: String,
}

impl DeviceEntry {
    /// One entry of a device list (or none when a key is missing or not a string).
    pub fn from_json(v: &Value) -> Option<DeviceEntry> {
        let o = v.as_object()?;
        let s = |k: &str| o.get(k).and_then(Value::as_str).map(str::to_string);
        Some(DeviceEntry {
            instance_id: s("id")?,
            application_id: s("app")?,
            platform: s("platform")?,
            signing_public_key: s("sign")?,
            transfer_public_key: s("transfer")?,
        })
    }

    /// The entry with its fixed keys in their fixed order, no spaces.
    fn canonical(&self) -> String {
        format!(
            "{{\"id\":{},\"app\":{},\"platform\":{},\"sign\":{},\"transfer\":{}}}",
            Value::String(self.instance_id.clone()),
            Value::String(self.application_id.clone()),
            Value::String(self.platform.clone()),
            Value::String(self.signing_public_key.clone()),
            Value::String(self.transfer_public_key.clone()),
        )
    }
}

/// An account's device list as the directory's value: a JSON array sorted by instance id, keys in a fixed order, no
/// spaces, so the same list is always the same bytes.
pub fn device_list_value(devices: &[DeviceEntry]) -> Vec<u8> {
    let mut sorted = devices.to_vec();
    sorted.sort();
    let items: Vec<String> = sorted.iter().map(DeviceEntry::canonical).collect();
    format!("[{}]", items.join(",")).into_bytes()
}

/// A device list as the directory publishes it, or none when it is not a JSON array of entries.
pub fn parse_device_list(value: &[u8]) -> Option<Vec<DeviceEntry>> {
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(value) else {
        return None;
    };
    items.iter().map(DeviceEntry::from_json).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> DeviceEntry {
        DeviceEntry {
            instance_id: id.into(),
            application_id: "app".into(),
            platform: "web".into(),
            signing_public_key: "c2lnbg==".into(),
            transfer_public_key: "dHJhbnNmZXI=".into(),
        }
    }

    #[test]
    fn the_epoch_message_is_the_format_the_epoch_and_the_root() {
        assert_eq!(epoch_message(7, b"\x01\x02"), b"allo-kt-epoch-v1\n7\n\x01\x02".to_vec());
    }

    #[test]
    fn a_list_is_sorted_canonical_and_reads_back() {
        let value = device_list_value(&[entry("b"), entry("a")]);
        assert_eq!(
            String::from_utf8(value.clone()).unwrap(),
            r#"[{"id":"a","app":"app","platform":"web","sign":"c2lnbg==","transfer":"dHJhbnNmZXI="},{"id":"b","app":"app","platform":"web","sign":"c2lnbg==","transfer":"dHJhbnNmZXI="}]"#
        );
        assert_eq!(parse_device_list(&value), Some(vec![entry("a"), entry("b")]));
    }

    #[test]
    fn what_is_not_a_list_of_entries_reads_as_none() {
        assert_eq!(parse_device_list(b"{}"), None);
        assert_eq!(parse_device_list(br#"[{"id":"a"}]"#), None);
        assert_eq!(parse_device_list(b"[]"), Some(vec![]));
    }
}
