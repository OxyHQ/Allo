//! `allo-kt keys`: the log's public keys from the seeds in the environment (see [`print_public_keys`]).
//!
//! `allo-kt serve`: the directory as a child process of the backend. One JSON request per line on stdin, one JSON
//! reply per line on stdout (`{"ok": …}` or `{"error": "…"}`); bytes are standard base64. The first request is `init`.
//!
//! | op | request | `ok` |
//! | --- | --- | --- |
//! | `init` | `vrfKey`, `signingKey` (32-byte seeds) | `{vrfPublicKey, signingPublicKey}` |
//! | `head` | | `{epoch, rootHash, signature}` |
//! | `publish` | `updates: [{account, devices: [{id, app, platform, sign, transfer}]}]` | `{epoch, rootHash, signature}` |
//! | `lookup` / `history` | `account` | `{proof, epoch, rootHash, signature}` |
//! | `audit` | `from`, `to` | `{proof}` |

use allo_kt::{device_list_value, DeviceEntry, Kt, SignedEpoch};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn epoch_json(e: &SignedEpoch) -> Value {
    json!({ "epoch": e.epoch, "rootHash": B64.encode(&e.root_hash), "signature": B64.encode(&e.signature) })
}

fn bytes(req: &Value, name: &str) -> Result<Vec<u8>, String> {
    let text = req
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing `{name}`"))?;
    B64.decode(text).map_err(|_| format!("`{name}` is not base64"))
}

fn text<'a>(req: &'a Value, name: &str) -> Result<&'a str, String> {
    req.get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing `{name}`"))
}

async fn handle(kt: &mut Option<Kt>, req: Value) -> Result<Value, String> {
    let op = text(&req, "op")?;
    if op == "init" {
        let next = Kt::new(&bytes(&req, "vrfKey")?, &bytes(&req, "signingKey")?).await?;
        let out = json!({
            "vrfPublicKey": B64.encode(next.vrf_public_key().await?),
            "signingPublicKey": B64.encode(next.signing_public_key()),
        });
        *kt = Some(next);
        return Ok(out);
    }
    let kt = kt.as_ref().ok_or("call init first")?;
    match op {
        "head" => Ok(epoch_json(&kt.head().await?)),
        "publish" => {
            let list = req
                .get("updates")
                .and_then(Value::as_array)
                .ok_or("missing `updates`")?;
            let mut updates = Vec::with_capacity(list.len());
            // Each account's list as the directory's value, in the one canonical form (`allo-kt-wire`): the backend hands the
            // entries, never bytes of its own.
            for u in list {
                let devices = u
                    .get("devices")
                    .and_then(Value::as_array)
                    .ok_or("missing `devices`")?
                    .iter()
                    .map(|d| DeviceEntry::from_json(d).ok_or_else(|| "a device entry is malformed".to_string()))
                    .collect::<Result<Vec<_>, _>>()?;
                updates.push((text(u, "account")?.to_string(), device_list_value(&devices)));
            }
            Ok(epoch_json(&kt.publish(updates).await?))
        }
        "lookup" | "history" => {
            let account = text(&req, "account")?;
            let (proof, epoch) = if op == "lookup" {
                kt.lookup(account).await?
            } else {
                kt.history(account).await?
            };
            let mut out = epoch_json(&epoch);
            out["proof"] = Value::String(B64.encode(proof));
            Ok(out)
        }
        "audit" => {
            let from = req.get("from").and_then(Value::as_u64).ok_or("missing `from`")?;
            let to = req.get("to").and_then(Value::as_u64).ok_or("missing `to`")?;
            Ok(json!({ "proof": B64.encode(kt.audit(from, to).await?) }))
        }
        other => Err(format!("unknown op `{other}`")),
    }
}

/// `allo-kt keys`: the log's two PUBLIC keys, derived from the seeds in `ALLO_KT_VRF_KEY` and `ALLO_KT_SIGNING_KEY` (the
/// backend task's own secrets), printed as one JSON line. The seeds never leave the process. The `kt-public-keys`
/// workflow runs it as a one-shot of the live task, so the keys compiled into the engine come from the seeds themselves,
/// never from the server they pin.
async fn print_public_keys() -> Result<Value, String> {
    let seed = |name: &str| -> Result<Vec<u8>, String> {
        let text = std::env::var(name).map_err(|_| format!("`{name}` is not set"))?;
        B64.decode(text.trim()).map_err(|_| format!("`{name}` is not base64"))
    };
    let kt = Kt::new(&seed("ALLO_KT_VRF_KEY")?, &seed("ALLO_KT_SIGNING_KEY")?).await?;
    Ok(json!({
        "msg": "allo-kt public keys",
        "vrfPublicKey": B64.encode(kt.vrf_public_key().await?),
        "signingPublicKey": B64.encode(kt.signing_public_key()),
    }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("serve") => {}
        Some("keys") => match print_public_keys().await {
            Ok(out) => {
                println!("{out}");
                return;
            }
            Err(e) => {
                eprintln!("allo-kt keys: {e}");
                std::process::exit(1);
            }
        },
        _ => {
            eprintln!("usage: allo-kt serve   (JSON requests on stdin, one per line)");
            eprintln!("       allo-kt keys    (the public keys of ALLO_KT_VRF_KEY and ALLO_KT_SIGNING_KEY)");
            std::process::exit(2);
        }
    }
    let mut kt: Option<Kt> = None;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(req) => match handle(&mut kt, req).await {
                Ok(ok) => json!({ "ok": ok }),
                Err(e) => json!({ "error": e }),
            },
            Err(_) => json!({ "error": "not JSON" }),
        };
        let mut text = reply.to_string();
        text.push('\n');
        if out.write_all(text.as_bytes()).await.is_err() || out.flush().await.is_err() {
            break;
        }
    }
}
