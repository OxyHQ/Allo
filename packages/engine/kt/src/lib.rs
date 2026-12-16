//! `allo-kt`: Allo's Key Transparency directory (ADR 0003, 3.2).
//!
//! Each Oxy account is a label of an auditable key directory (Meta's `akd`, WhatsApp's design, `WhatsAppV1Configuration`);
//! its value is the account's current device list (canonical JSON, see [`device_list_value`]). The backend publishes
//! the queued changes of `device_directory_updates` in epochs; each epoch's root hash is signed by Allo's log key
//! (Ed25519 over [`epoch_message`]). Lookup and history proofs go to clients, which verify them in `allo-engine`
//! with `akd_core`; append-only (audit) proofs go to anyone auditing the log.
//!
//! The directory lives in memory. It is a pure function of the VRF key and the ordered epochs, so the backend rebuilds
//! it at start by publishing again every stored epoch and checking each root hash against the one it stored: Allo's
//! Postgres stays the only store.

use akd::append_only_zks::AzksParallelismConfig;
use akd::directory::Directory;
use akd::ecvrf::{VRFKeyStorage, VrfError};
use akd::storage::memory::AsyncInMemoryDatabase;
use akd::storage::StorageManager;
use akd::{AkdLabel, AkdValue, EpochHash, HistoryParams};
use ed25519_dalek::{Signer, SigningKey};
use protobuf::Message;

pub type Config = akd::WhatsAppV1Configuration;

/// The message an epoch signature covers: the format, the epoch and the root hash.
pub fn epoch_message(epoch: u64, root_hash: &[u8]) -> Vec<u8> {
    let mut m = b"allo-kt-epoch-v1\n".to_vec();
    m.extend_from_slice(epoch.to_string().as_bytes());
    m.push(b'\n');
    m.extend_from_slice(root_hash);
    m
}

/// One device of an account as the directory states it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct DeviceEntry {
    pub instance_id: String,
    pub application_id: String,
    pub platform: String,
    pub signing_public_key: String,
    pub transfer_public_key: String,
}

/// An account's device list as the directory's value: a JSON array sorted by instance id, keys in a fixed order, no
/// spaces, so the same list is always the same bytes.
pub fn device_list_value(devices: &[DeviceEntry]) -> Vec<u8> {
    let mut sorted = devices.to_vec();
    sorted.sort();
    let items: Vec<String> = sorted
        .iter()
        .map(|d| {
            format!(
                "{{\"id\":{},\"app\":{},\"platform\":{},\"sign\":{},\"transfer\":{}}}",
                serde_json::Value::String(d.instance_id.clone()),
                serde_json::Value::String(d.application_id.clone()),
                serde_json::Value::String(d.platform.clone()),
                serde_json::Value::String(d.signing_public_key.clone()),
                serde_json::Value::String(d.transfer_public_key.clone()),
            )
        })
        .collect();
    format!("[{}]", items.join(",")).into_bytes()
}

#[derive(Clone)]
struct VrfKey(Vec<u8>);

#[async_trait::async_trait]
impl VRFKeyStorage for VrfKey {
    async fn retrieve(&self) -> Result<Vec<u8>, VrfError> {
        Ok(self.0.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedEpoch {
    pub epoch: u64,
    pub root_hash: Vec<u8>,
    pub signature: Vec<u8>,
}

pub struct Kt {
    dir: Directory<Config, AsyncInMemoryDatabase, VrfKey>,
    signer: SigningKey,
    /// Every epoch's signed root, from 0: what an audit proof chains (the backend keeps them in `kt_epochs` too).
    roots: std::sync::Mutex<Vec<SignedEpoch>>,
}

fn err<E: std::fmt::Debug>(what: &str) -> impl FnOnce(E) -> String + '_ {
    move |e| format!("{what}: {e:?}")
}

/// The reply for an account the log has never published (no device list yet): `not_found`, which the backend answers
/// as a 404 and a client reads as "no device yet". Any other failure keeps what it was.
pub const NOT_FOUND: &str = "not_found";

fn absent_or(what: &str) -> impl FnOnce(akd::errors::AkdError) -> String + '_ {
    move |e| match e {
        akd::errors::AkdError::Storage(akd::errors::StorageError::NotFound(_)) => NOT_FOUND.to_string(),
        other => format!("{what}: {other:?}"),
    }
}

impl Kt {
    /// A directory over the VRF key (32-byte Ed25519 seed) and the log's signing key (32-byte Ed25519 seed).
    pub async fn new(vrf_key: &[u8], signing_key: &[u8]) -> Result<Kt, String> {
        let signing: [u8; 32] = signing_key
            .try_into()
            .map_err(|_| "the signing key is 32 bytes".to_string())?;
        if vrf_key.len() != 32 {
            return Err("the VRF key is 32 bytes".into());
        }
        let storage = StorageManager::new_no_cache(AsyncInMemoryDatabase::new());
        let dir = Directory::<Config, _, _>::new(storage, VrfKey(vrf_key.to_vec()), AzksParallelismConfig::default())
            .await
            .map_err(err("directory"))?;
        let kt = Kt {
            dir,
            signer: SigningKey::from_bytes(&signing),
            roots: std::sync::Mutex::new(vec![]),
        };
        let genesis = kt.head().await?;
        kt.roots.lock().expect("roots").push(genesis);
        Ok(kt)
    }

    /// The signed roots of epochs `from` to `to`, inclusive, oldest first (those this directory published).
    pub fn signed_epochs(&self, from: u64, to: u64) -> Vec<SignedEpoch> {
        self.roots
            .lock()
            .expect("roots")
            .iter()
            .filter(|e| e.epoch >= from && e.epoch <= to)
            .cloned()
            .collect()
    }

    pub async fn vrf_public_key(&self) -> Result<Vec<u8>, String> {
        Ok(self
            .dir
            .get_public_key()
            .await
            .map_err(err("vrf key"))?
            .as_bytes()
            .to_vec())
    }

    pub fn signing_public_key(&self) -> Vec<u8> {
        self.signer.verifying_key().to_bytes().to_vec()
    }

    fn sign(&self, epoch: u64, root_hash: &[u8]) -> SignedEpoch {
        SignedEpoch {
            epoch,
            root_hash: root_hash.to_vec(),
            signature: self.signer.sign(&epoch_message(epoch, root_hash)).to_bytes().to_vec(),
        }
    }

    /// The latest epoch, signed (epoch 0, the empty directory, before any publish).
    pub async fn head(&self) -> Result<SignedEpoch, String> {
        let EpochHash(epoch, root) = self.dir.get_epoch_hash().await.map_err(err("head"))?;
        Ok(self.sign(epoch, &root))
    }

    /// Publishes one epoch: each (account, device list value). An account appears once.
    pub async fn publish(&self, updates: Vec<(String, Vec<u8>)>) -> Result<SignedEpoch, String> {
        let entries = updates
            .into_iter()
            .map(|(l, v)| (AkdLabel::from(l.as_str()), AkdValue(v)))
            .collect();
        let EpochHash(epoch, root) = self.dir.publish(entries).await.map_err(err("publish"))?;
        let signed = self.sign(epoch, &root);
        self.roots.lock().expect("roots").push(signed.clone());
        Ok(signed)
    }

    /// The account's current device list with its lookup proof (protobuf), at the latest epoch.
    pub async fn lookup(&self, account: &str) -> Result<(Vec<u8>, SignedEpoch), String> {
        let (proof, EpochHash(epoch, root)) = self
            .dir
            .lookup(AkdLabel::from(account))
            .await
            .map_err(absent_or("lookup"))?;
        let bytes = akd_core::proto::specs::types::LookupProof::from(&proof)
            .write_to_bytes()
            .map_err(err("encode"))?;
        Ok((bytes, self.sign(epoch, &root)))
    }

    /// Every version of the account's device list with its history proof (protobuf), at the latest epoch.
    pub async fn history(&self, account: &str) -> Result<(Vec<u8>, SignedEpoch), String> {
        let (proof, EpochHash(epoch, root)) = self
            .dir
            .key_history(&AkdLabel::from(account), HistoryParams::default())
            .await
            .map_err(absent_or("history"))?;
        let bytes = akd_core::proto::specs::types::HistoryProof::from(&proof)
            .write_to_bytes()
            .map_err(err("encode"))?;
        Ok((bytes, self.sign(epoch, &root)))
    }

    /// The append-only proof from epoch `from` to `to` (protobuf), for auditors.
    pub async fn audit(&self, from: u64, to: u64) -> Result<Vec<u8>, String> {
        let proof = self.dir.audit(from, to).await.map_err(err("audit"))?;
        akd_core::proto::specs::types::AppendOnlyProof::from(&proof)
            .write_to_bytes()
            .map_err(err("encode"))
    }
}

/// Verifies an append-only proof over consecutive root hashes (`hashes[0]` at `from` … `hashes[n]` at `to`).
pub async fn verify_audit(hashes: Vec<Vec<u8>>, proof: &[u8]) -> Result<(), String> {
    let decoded = akd_core::proto::specs::types::AppendOnlyProof::parse_from_bytes(proof).map_err(err("decode"))?;
    let proof = akd::AppendOnlyProof::try_from(&decoded).map_err(err("decode"))?;
    let digests = hashes
        .into_iter()
        .map(|h| <[u8; 32]>::try_from(h.as_slice()).map_err(|_| "a root hash is 32 bytes".to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    akd::auditor::audit_verify::<Config>(digests, proof)
        .await
        .map_err(err("audit"))
}
