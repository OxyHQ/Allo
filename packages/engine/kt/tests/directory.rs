//! The directory: epochs publish device lists, the proofs verify with `akd_core` (as the engine does), a rebuilt
//! directory reaches the same roots, and the audit proof holds between epochs.
use allo_kt::{device_list_value, epoch_message, verify_audit, DeviceEntry, Kt};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use protobuf::Message;

const VRF: [u8; 32] = [7; 32];
const SIGN: [u8; 32] = [9; 32];

fn device(id: &str, app: &str) -> DeviceEntry {
    DeviceEntry {
        instance_id: id.into(),
        application_id: app.into(),
        platform: "android".into(),
        signing_public_key: format!("sign-{id}"),
        transfer_public_key: format!("transfer-{id}"),
    }
}

#[tokio::test]
async fn publish_lookup_history_audit_and_rebuild() {
    let kt = Kt::new(&VRF, &SIGN).await.unwrap();
    let one = device_list_value(&[device("d1", "allo")]);
    let two = device_list_value(&[device("d2", "mention"), device("d1", "allo")]);
    let e1 = kt
        .publish(vec![("alice".into(), one.clone()), ("bob".into(), one.clone())])
        .await
        .unwrap();
    let e2 = kt.publish(vec![("alice".into(), two.clone())]).await.unwrap();
    assert_eq!((e1.epoch, e2.epoch), (1, 2));

    // The epoch signature verifies with the log's key.
    let key = VerifyingKey::from_bytes(&kt.signing_public_key().try_into().unwrap()).unwrap();
    let sig = Signature::from_slice(&e2.signature).unwrap();
    key.verify(&epoch_message(e2.epoch, &e2.root_hash), &sig).unwrap();

    // Lookup: alice's current list, verified as the engine does.
    let vrf = kt.vrf_public_key().await.unwrap();
    let (proof, at) = kt.lookup("alice").await.unwrap();
    let proof = akd_core::proto::specs::types::LookupProof::parse_from_bytes(&proof).unwrap();
    let proof = akd_core::LookupProof::try_from(&proof).unwrap();
    let root: [u8; 32] = at.root_hash.clone().try_into().unwrap();
    let result = akd_core::verify::lookup_verify::<allo_kt::Config>(
        &vrf,
        root,
        at.epoch,
        akd_core::AkdLabel::from("alice"),
        proof,
    )
    .unwrap();
    assert_eq!(result.value.0, two);
    assert_eq!(result.version, 2);

    // History: both versions, so a device cannot be added and quietly taken back.
    let (proof, at) = kt.history("alice").await.unwrap();
    let proof = akd_core::proto::specs::types::HistoryProof::parse_from_bytes(&proof).unwrap();
    let proof = akd_core::HistoryProof::try_from(&proof).unwrap();
    let versions = akd_core::verify::key_history_verify::<allo_kt::Config>(
        &vrf,
        at.root_hash.clone().try_into().unwrap(),
        at.epoch,
        akd_core::AkdLabel::from("alice"),
        proof,
        akd_core::verify::HistoryVerificationParams::default(),
    )
    .unwrap();
    let values: Vec<Vec<u8>> = versions.iter().map(|v| v.value.0.clone()).collect();
    assert!(values.contains(&one) && values.contains(&two));

    // Audit: epoch 1 → 2 only appended.
    let proof = kt.audit(1, 2).await.unwrap();
    verify_audit(vec![e1.root_hash.clone(), e2.root_hash.clone()], &proof)
        .await
        .unwrap();
    assert!(verify_audit(vec![e2.root_hash.clone(), e1.root_hash.clone()], &proof)
        .await
        .is_err());

    // A rebuilt directory (same keys, same epochs) reaches the same roots.
    let again = Kt::new(&VRF, &SIGN).await.unwrap();
    let r1 = again
        .publish(vec![("alice".into(), one.clone()), ("bob".into(), one)])
        .await
        .unwrap();
    let r2 = again.publish(vec![("alice".into(), two)]).await.unwrap();
    assert_eq!((r1.root_hash, r2.root_hash), (e1.root_hash, e2.root_hash));
}

#[test]
fn the_value_is_canonical() {
    let a = device_list_value(&[device("b", "x"), device("a", "y")]);
    let b = device_list_value(&[device("a", "y"), device("b", "x")]);
    assert_eq!(a, b);
    assert_eq!(
        String::from_utf8(device_list_value(&[device("a", "y")])).unwrap(),
        r#"[{"id":"a","app":"y","platform":"android","sign":"sign-a","transfer":"transfer-a"}]"#
    );
}

#[tokio::test]
async fn an_account_the_log_never_published_is_not_found() {
    let kt = Kt::new(&VRF, &SIGN).await.unwrap();
    // Before any epoch, and after one that does not name the account.
    assert_eq!(kt.lookup("carol").await.unwrap_err(), allo_kt::NOT_FOUND);
    kt.publish(vec![("alice".into(), device_list_value(&[device("d1", "allo")]))])
        .await
        .unwrap();
    assert_eq!(kt.lookup("carol").await.unwrap_err(), allo_kt::NOT_FOUND);
    assert_eq!(kt.history("carol").await.unwrap_err(), allo_kt::NOT_FOUND);
    assert!(kt.lookup("alice").await.is_ok());
}
