//! A chat attachment's bytes, sealed for the server that stores them (ADR 0005).
//!
//! Every file gets a fresh random 32-byte key that travels only inside the MLS application message that names the
//! file. The file is cut into chunks of a size the message also carries; each chunk is sealed on its own with
//! AES-256-GCM under that key, so a host reads, seals, uploads and later opens a large file a chunk at a time and never
//! holds it whole. The construction is the STREAM of Hoang, Reyhanitabar, Rogaway and Vizár: chunk `i`'s nonce is
//! `0x000000 || be64(i) || last`, where `last` is 1 on the final chunk and 0 on every other. A chunk moved to another
//! position does not open (its index is in the nonce), and a file cut short at a chunk boundary does not either (the
//! chunk that would now be the last was sealed as not last). The key is never reused, so a fixed nonce prefix is safe.
//! The format's name is bound as additional data.
//!
//! The ciphertext of a file is its chunks' ciphertexts back to back, each `plaintext + 16` bytes long; an empty file is
//! one empty chunk (16 bytes). Nothing here keeps state: these are functions of the key and the chunk.

use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::crypto::OpenMlsCrypto;
use openmls_traits::random::OpenMlsRand;
use openmls_traits::types::AeadType;
use openmls_traits::OpenMlsProvider;

use crate::engine::EngineError;

/// The additional data every chunk is sealed with: the format and its version.
pub const FILE_AAD: &[u8] = b"allo-file-v1";
/// A file key's length (AES-256).
pub const KEY_LEN: usize = 32;
/// The tag each sealed chunk carries after its ciphertext.
pub const TAG_LEN: usize = 16;
/// The largest chunk a host may seal or open in one call (8 MiB): bounds the memory a call takes.
pub const MAX_CHUNK: usize = 8 * 1024 * 1024;

/// A fresh file key.
pub fn new_key() -> Result<Vec<u8>, EngineError> {
    OpenMlsRustCrypto::default()
        .rand()
        .random_vec(KEY_LEN)
        .map_err(|e| EngineError::InvalidState(format!("random: {e:?}")))
}

fn nonce(index: u64, last: bool) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[3..11].copy_from_slice(&index.to_be_bytes());
    n[11] = u8::from(last);
    n
}

fn check_key(key: &[u8]) -> Result<(), EngineError> {
    if key.len() == KEY_LEN {
        Ok(())
    } else {
        Err(EngineError::InvalidState("a file key is 32 bytes".into()))
    }
}

/// Chunk `index` of a file sealed under `key`; `last` on the final chunk only.
pub fn seal_chunk(key: &[u8], index: u64, last: bool, plaintext: &[u8]) -> Result<Vec<u8>, EngineError> {
    check_key(key)?;
    if plaintext.len() > MAX_CHUNK {
        return Err(EngineError::InvalidState("a file chunk is at most 8 MiB".into()));
    }
    OpenMlsRustCrypto::default()
        .crypto()
        .aead_encrypt(AeadType::Aes256Gcm, key, plaintext, &nonce(index, last), FILE_AAD)
        .map_err(|e| EngineError::InvalidState(format!("seal file chunk: {e:?}")))
}

/// Chunk `index` of a file opened under `key`: `decrypt` when the key is not the file's, the bytes were altered, the
/// chunk is out of place, or `last` does not match how it was sealed.
pub fn open_chunk(key: &[u8], index: u64, last: bool, ciphertext: &[u8]) -> Result<Vec<u8>, EngineError> {
    check_key(key)?;
    if ciphertext.len() < TAG_LEN || ciphertext.len() > MAX_CHUNK + TAG_LEN {
        return Err(EngineError::Decrypt(
            "a sealed file chunk is 16 bytes to 8 MiB + 16".into(),
        ));
    }
    OpenMlsRustCrypto::default()
        .crypto()
        .aead_decrypt(AeadType::Aes256Gcm, key, ciphertext, &nonce(index, last), FILE_AAD)
        .map_err(|_| EngineError::Decrypt("the file chunk does not open under this key".into()))
}
