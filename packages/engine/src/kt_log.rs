//! Allo's Key Transparency log (ADR 0003, 3.2): the two public keys every engine trusts, compiled in from
//! `kt-log.json`. They were derived from the log's seeds out of band (the `kt-public-keys` workflow runs `allo-kt keys`
//! inside the production task), never taken from the server that serves the log, so no server can hand a device another
//! log at its first start. The same workflow checks that production serves these keys.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

const KT_LOG: &str = include_str!("../kt-log.json");

/// (VRF public key, log signing public key) of Allo's production log.
pub fn allo_log() -> (Vec<u8>, Vec<u8>) {
    let v: serde_json::Value = serde_json::from_str(KT_LOG).expect("kt-log.json is JSON");
    let key = |name: &str| {
        let bytes = B64
            .decode(v[name].as_str().expect("kt-log.json names both keys"))
            .expect("kt-log.json's keys are base64");
        assert_eq!(bytes.len(), 32, "kt-log.json's keys are 32 bytes");
        bytes
    };
    (key("vrfPublicKey"), key("signingPublicKey"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_compiled_log_is_productions() {
        use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
        let (vrf, sign) = super::allo_log();
        // The keys the kt-public-keys workflow derived from production's seeds (run 49878732519) and saw it serve.
        assert_eq!(B64.encode(vrf), "GTTtIlxOfcnX9Gtqv29peSVioPtUqf/Fe036pYk+NPw=");
        assert_eq!(B64.encode(sign), "xmpbFXKwvNUUvPeHU6ISFdxGSSK2ANsooX/h+k+D6PI=");
    }
}
