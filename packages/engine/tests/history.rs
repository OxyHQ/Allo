//! History for a new device (ADR 0003, 4): sealed to the transfer key this account's verified list holds for it, opened by
//! that device alone; never to another account's device, to this device, or to one the log does not list.
mod common;

use allo_kt::Kt;
use common::*;
use serde_json::json;

#[tokio::test]
async fn history_opens_only_on_the_new_device_of_the_same_account() {
    let kt = Kt::new(&[71; 32], &[72; 32]).await.unwrap();
    let mut old = device("alice", "a-allo", "app-allo");
    let mut new = device("alice", "a-new", "app-allo");
    let mut bob = device("bob", "b-allo", "app-allo");
    let mut unlisted = device("alice", "a-hidden", "app-allo");
    publish(&kt, "alice", &[&old, &new]).await;
    publish(&kt, "bob", &[&bob]).await;
    for d in [&mut old, &mut new, &mut bob] {
        trust(&kt, d).await;
        look_up(&kt, d, "alice").await;
        look_up(&kt, d, "bob").await;
    }

    let text = "[{\"id\":\"e1\",\"text\":\"hola\"}]";
    let sealed = ok(
        &mut old.session,
        json!({ "op": "historySeal", "instanceId": "a-new", "text": text }),
    );
    assert_eq!(
        ok(&mut new.session, json!({ "op": "historyOpen", "sealed": sealed })),
        text
    );
    // Nobody else opens it: not Bob, not the device that sealed it.
    for d in [&mut bob, &mut old] {
        assert_eq!(
            call(&mut d.session, json!({ "op": "historyOpen", "sealed": sealed }))["error"]["code"],
            "decrypt"
        );
    }
    // A flipped byte does not open.
    let mut bytes = base64_decode(sealed.as_str().unwrap());
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    let tampered = base64_encode(&bytes);
    assert_eq!(
        call(&mut new.session, json!({ "op": "historyOpen", "sealed": tampered }))["error"]["code"],
        "decrypt"
    );

    // Never to another account's device or to itself; a device the log does not list is unverified.
    let to = |instance: &str| json!({ "op": "historySeal", "instanceId": instance, "text": text });
    assert_eq!(call(&mut old.session, to("b-allo"))["error"]["code"], "unverified");
    assert_eq!(call(&mut old.session, to("a-allo"))["error"]["code"], "forbidden");
    assert_eq!(call(&mut old.session, to("a-hidden"))["error"]["code"], "unverified");
    let _ = &mut unlisted;
}

fn base64_decode(s: &str) -> Vec<u8> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    B64.decode(s).unwrap()
}

fn base64_encode(b: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    B64.encode(b)
}
