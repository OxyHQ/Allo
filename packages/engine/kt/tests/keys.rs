//! `allo-kt keys`: the public keys of the seeds in the environment, the same ones `init` answers, and never a seed.

use std::io::Write;
use std::process::{Command, Stdio};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_allo-kt");

fn seeds() -> (String, String) {
    (B64.encode([7u8; 32]), B64.encode([9u8; 32]))
}

#[test]
fn keys_prints_the_public_keys_init_answers_and_no_seed() {
    let (vrf, sign) = seeds();
    let out = Command::new(BIN)
        .arg("keys")
        .env("ALLO_KT_VRF_KEY", &vrf)
        .env("ALLO_KT_SIGNING_KEY", &sign)
        .output()
        .unwrap();
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(!text.contains(&vrf) && !text.contains(&sign), "a seed was printed");
    let keys: Value = serde_json::from_str(text.trim()).unwrap();
    assert_eq!(keys["msg"], "allo-kt public keys");

    let mut child = Command::new(BIN)
        .arg("serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        r#"{{"op":"init","vrfKey":"{vrf}","signingKey":"{sign}"}}"#
    )
    .unwrap();
    let served = child.wait_with_output().unwrap();
    let init: Value = serde_json::from_str(String::from_utf8(served.stdout).unwrap().trim()).unwrap();
    assert_eq!(keys["vrfPublicKey"], init["ok"]["vrfPublicKey"]);
    assert_eq!(keys["signingPublicKey"], init["ok"]["signingPublicKey"]);
}

#[test]
fn keys_without_the_seeds_fails() {
    let out = Command::new(BIN)
        .arg("keys")
        .env_remove("ALLO_KT_VRF_KEY")
        .env_remove("ALLO_KT_SIGNING_KEY")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
}
