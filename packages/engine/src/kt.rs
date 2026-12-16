//! Key Transparency verification (ADR 0003, 3.2): the client half of `allo-kt`. Before the host admits a joining
//! device, encrypts to a new device or shows "this is your device list", it checks what the server sent here:
//! the epoch's signature by Allo's log key, then the lookup proof (the account's current device list at that epoch)
//! or the history proof (every version of it, so a device added and later hidden still shows).

use akd_core::verify::{key_history_verify, lookup_verify, HistoryVerificationParams};
use akd_core::{AkdLabel, HistoryProof, LookupProof};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use protobuf::Message;

use crate::engine::EngineError;

type Config = akd_core::WhatsAppV1Configuration;

/// The message an epoch signature covers (`allo-kt`'s `epoch_message`).
pub fn epoch_message(epoch: u64, root_hash: &[u8]) -> Vec<u8> {
    let mut m = b"allo-kt-epoch-v1\n".to_vec();
    m.extend_from_slice(epoch.to_string().as_bytes());
    m.push(b'\n');
    m.extend_from_slice(root_hash);
    m
}

fn bad(what: &str) -> EngineError {
    EngineError::Decrypt(format!("key transparency: {what}"))
}

/// The epoch's root hash is the one Allo's log key signed.
pub fn verify_epoch(
    signing_public_key: &[u8],
    epoch: u64,
    root_hash: &[u8],
    signature: &[u8],
) -> Result<(), EngineError> {
    let key: [u8; 32] = signing_public_key
        .try_into()
        .map_err(|_| bad("the log key is 32 bytes"))?;
    let key = VerifyingKey::from_bytes(&key).map_err(|_| bad("the log key is not a key"))?;
    let signature = Signature::from_slice(signature).map_err(|_| bad("the signature is 64 bytes"))?;
    key.verify(&epoch_message(epoch, root_hash), &signature)
        .map_err(|_| bad("the epoch signature does not verify"))
}

fn root(root_hash: &[u8]) -> Result<[u8; 32], EngineError> {
    root_hash.try_into().map_err(|_| bad("a root hash is 32 bytes"))
}

/// The account's current device list (the directory's value) and its version, proved at the epoch.
pub fn verify_lookup(
    vrf_public_key: &[u8],
    epoch: u64,
    root_hash: &[u8],
    account: &str,
    proof: &[u8],
) -> Result<(Vec<u8>, u64), EngineError> {
    let decoded =
        akd_core::proto::specs::types::LookupProof::parse_from_bytes(proof).map_err(|_| bad("lookup proof"))?;
    let proof = LookupProof::try_from(&decoded).map_err(|_| bad("lookup proof"))?;
    let result = lookup_verify::<Config>(vrf_public_key, root(root_hash)?, epoch, AkdLabel::from(account), proof)
        .map_err(|e| bad(&format!("the lookup proof does not verify ({e:?})")))?;
    Ok((result.value.0, result.version))
}

/// Every version of the account's device list (epoch, version, value), newest first, proved at the epoch.
pub fn verify_history(
    vrf_public_key: &[u8],
    epoch: u64,
    root_hash: &[u8],
    account: &str,
    proof: &[u8],
) -> Result<Vec<(u64, u64, Vec<u8>)>, EngineError> {
    let decoded =
        akd_core::proto::specs::types::HistoryProof::parse_from_bytes(proof).map_err(|_| bad("history proof"))?;
    let proof = HistoryProof::try_from(&decoded).map_err(|_| bad("history proof"))?;
    let results = key_history_verify::<Config>(
        vrf_public_key,
        root(root_hash)?,
        epoch,
        AkdLabel::from(account),
        proof,
        HistoryVerificationParams::default(),
    )
    .map_err(|e| bad(&format!("the history proof does not verify ({e:?})")))?;
    Ok(results.into_iter().map(|r| (r.epoch, r.version, r.value.0)).collect())
}

/// Verifies the append-only (audit) proof over consecutive root hashes: `hashes[0]` at the proof's first epoch, each
/// next one the epoch after, the last at its last. Every epoch in between only adds to the one before (`akd`'s auditor,
/// run here with no parallelism and no runtime: the in-memory tree never waits).
pub fn verify_audit(hashes: &[Vec<u8>], proof: &[u8]) -> Result<(), EngineError> {
    use akd::append_only_zks::{AzksParallelismConfig, InsertMode};
    use akd::storage::{manager::StorageManager, memory::AsyncInMemoryDatabase};
    use akd::{AppendOnlyProof, Azks, AzksValue, Digest};
    use akd_core::configuration::Configuration;

    let decoded =
        akd_core::proto::specs::types::AppendOnlyProof::parse_from_bytes(proof).map_err(|_| bad("audit proof"))?;
    let proof = AppendOnlyProof::try_from(&decoded).map_err(|_| bad("audit proof"))?;
    let digests = hashes.iter().map(|h| root(h)).collect::<Result<Vec<Digest>, _>>()?;
    if proof.epochs.len() + 1 != digests.len() || proof.epochs.len() != proof.proofs.len() {
        return Err(bad("the audit proof does not cover these epochs"));
    }
    async fn rebuilds(nodes: Vec<akd_core::AzksElement>, expected: Digest, latest: Option<u64>) -> Result<(), String> {
        let manager = StorageManager::new_no_cache(AsyncInMemoryDatabase::new_with_remove_child_nodes_on_insertion());
        let mut azks = Azks::new::<Config, _>(&manager).await.map_err(|e| format!("{e:?}"))?;
        if let Some(epoch) = latest {
            azks.latest_epoch = epoch;
        }
        azks.batch_insert_nodes::<Config, _>(&manager, nodes, InsertMode::Auditor, AzksParallelismConfig::disabled())
            .await
            .map_err(|e| format!("{e:?}"))?;
        let computed: Digest = azks
            .get_root_hash::<Config, _>(&manager)
            .await
            .map_err(|e| format!("{e:?}"))?;
        if computed == expected {
            Ok(())
        } else {
            Err("a root hash does not rebuild".into())
        }
    }
    for (i, single) in proof.proofs.iter().enumerate() {
        let end_epoch = proof.epochs[i] + 1;
        block_on(rebuilds(single.unchanged_nodes.clone(), digests[i], None))
            .map_err(|e| bad(&format!("the audit proof does not verify ({e})")))?;
        let mut with_inserted = single.unchanged_nodes.clone();
        with_inserted.extend(single.inserted.iter().map(|x| {
            let mut y = *x;
            y.value = AzksValue(Config::hash_leaf_with_commitment(x.value, end_epoch).0);
            y
        }));
        block_on(rebuilds(with_inserted, digests[i + 1], Some(end_epoch - 1)))
            .map_err(|e| bad(&format!("the audit proof does not verify ({e})")))?;
    }
    Ok(())
}

/// Runs a future that never waits on anything outside itself (the auditor's in-memory tree) to completion. It is never
/// woken, so a future that did wait would stall: after a bound it is given up as an error instead.
fn block_on<F: std::future::Future<Output = Result<(), String>>>(future: F) -> Result<(), String> {
    let mut future = std::pin::pin!(future);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    for _ in 0..1_000_000 {
        if let std::task::Poll::Ready(out) = future.as_mut().poll(&mut cx) {
            return out;
        }
        std::hint::spin_loop();
    }
    Err("the audit never finished".into())
}
