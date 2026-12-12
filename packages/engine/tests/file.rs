//! An attachment's chunked AEAD (ADR 0005) over the JSON boundary the hosts call: a file sealed a chunk at a time opens
//! back to the same bytes, and a wrong key, a flipped bit, a swapped or dropped chunk, a file cut short and a chunk
//! claimed last when it was not are all refused.
use allo_engine::api::Session;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

fn call(s: &mut Session, req: Value) -> Value {
    serde_json::from_str(&s.handle(&req.to_string())).unwrap()
}

fn ok(s: &mut Session, req: Value) -> Value {
    let reply = call(s, req.clone());
    assert!(reply.get("error").is_none(), "{req} -> {reply}");
    reply["ok"].clone()
}

fn code(reply: &Value) -> &str {
    reply["error"]["code"].as_str().unwrap_or("")
}

fn key(s: &mut Session) -> String {
    let k = ok(s, json!({ "op": "fileKey" }));
    let k = k.as_str().unwrap().to_string();
    assert_eq!(B64.decode(&k).unwrap().len(), 32);
    k
}

/// The file cut into `chunk`-byte pieces and sealed one by one, as a host does.
fn seal(s: &mut Session, key: &str, file: &[u8], chunk: usize) -> Vec<Vec<u8>> {
    let pieces: Vec<&[u8]> = if file.is_empty() {
        vec![&[]]
    } else {
        file.chunks(chunk).collect()
    };
    let n = pieces.len();
    pieces
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let sealed = ok(
                s,
                json!({ "op": "fileSeal", "key": key, "index": i, "last": i + 1 == n, "plaintext": B64.encode(p) }),
            );
            let sealed = B64.decode(sealed.as_str().unwrap()).unwrap();
            assert_eq!(sealed.len(), p.len() + 16);
            sealed
        })
        .collect()
}

fn open(s: &mut Session, key: &str, index: usize, last: bool, sealed: &[u8]) -> Value {
    call(
        s,
        json!({ "op": "fileOpen", "key": key, "index": index, "last": last, "ciphertext": B64.encode(sealed) }),
    )
}

fn open_all(s: &mut Session, key: &str, chunks: &[Vec<u8>]) -> Result<Vec<u8>, String> {
    let mut out = vec![];
    for (i, c) in chunks.iter().enumerate() {
        let reply = open(s, key, i, i + 1 == chunks.len(), c);
        match reply.get("ok") {
            Some(Value::String(p)) => out.extend(B64.decode(p).unwrap()),
            _ => return Err(code(&reply).to_string()),
        }
    }
    Ok(out)
}

fn file(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 31 % 251) as u8).collect()
}

#[test]
fn a_file_opens_back_to_its_bytes() {
    let mut s = Session::new();
    for len in [0, 1, 999, 1000, 1001, 5000] {
        let k = key(&mut s);
        let f = file(len);
        let chunks = seal(&mut s, &k, &f, 1000);
        assert_eq!(open_all(&mut s, &k, &chunks).unwrap(), f, "length {len}");
    }
}

#[test]
fn every_file_gets_its_own_key() {
    let mut s = Session::new();
    assert_ne!(key(&mut s), key(&mut s));
}

#[test]
fn a_wrong_key_opens_nothing() {
    let mut s = Session::new();
    let k = key(&mut s);
    let other = key(&mut s);
    let chunks = seal(&mut s, &k, &file(2500), 1000);
    assert_eq!(open_all(&mut s, &other, &chunks), Err("decrypt".into()));
}

#[test]
fn a_flipped_bit_is_refused() {
    let mut s = Session::new();
    let k = key(&mut s);
    let mut chunks = seal(&mut s, &k, &file(2500), 1000);
    chunks[1][7] ^= 1;
    assert_eq!(open_all(&mut s, &k, &chunks), Err("decrypt".into()));
    // The tag too.
    let mut chunks = seal(&mut s, &k, &file(2500), 1000);
    let end = chunks[2].len() - 1;
    chunks[2][end] ^= 0x80;
    assert_eq!(open_all(&mut s, &k, &chunks), Err("decrypt".into()));
}

#[test]
fn chunks_out_of_place_are_refused() {
    let mut s = Session::new();
    let k = key(&mut s);
    let mut chunks = seal(&mut s, &k, &file(3000), 1000);
    chunks.swap(0, 1);
    assert_eq!(open_all(&mut s, &k, &chunks), Err("decrypt".into()));
    // A chunk dropped from the middle.
    let mut chunks = seal(&mut s, &k, &file(3000), 1000);
    chunks.remove(1);
    assert_eq!(open_all(&mut s, &k, &chunks), Err("decrypt".into()));
}

#[test]
fn a_file_cut_short_is_refused() {
    let mut s = Session::new();
    let k = key(&mut s);
    let mut chunks = seal(&mut s, &k, &file(3000), 1000);
    chunks.pop();
    assert_eq!(open_all(&mut s, &k, &chunks), Err("decrypt".into()));
    // And a last chunk is not a middle one.
    let chunks = seal(&mut s, &k, &file(3000), 1000);
    assert_eq!(code(&open(&mut s, &k, 2, false, &chunks[2])), "decrypt");
}

#[test]
fn bad_requests_answer_errors_not_panics() {
    let mut s = Session::new();
    let short = B64.encode([1u8; 16]);
    let reply = call(
        &mut s,
        json!({ "op": "fileSeal", "key": short, "index": 0, "last": true, "plaintext": "" }),
    );
    assert_eq!(code(&reply), "invalid_state");
    let k = key(&mut s);
    let reply = call(
        &mut s,
        json!({ "op": "fileOpen", "key": k, "index": 0, "last": true, "ciphertext": "AAAA" }),
    );
    assert_eq!(code(&reply), "decrypt");
    let reply = call(
        &mut s,
        json!({ "op": "fileSeal", "key": k, "index": 0, "plaintext": "" }),
    );
    assert_eq!(code(&reply), "invalid_state");
}
