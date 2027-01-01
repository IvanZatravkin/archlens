use serde::{Deserialize, Serialize};

use super::layout::{ALST_MAGIC, CacheError, MAX_STORE_UNCOMPRESSED_BYTES, ProducerIdentity};

#[derive(Serialize, Deserialize)]
pub(super) struct AlstEnvelope<T> {
    pub(super) version: u8,
    pub(super) payload: T,
}

// @topic disk-cache-envelope
/// Encode a `Serialize` value into the framed `al-store/1` `.alst.zst` byte representation.
/// Uses a `postcard`-framed `AlstEnvelope` around canonical JSON bytes so structs using
/// `#[serde(skip_serializing_if)]` or `#[serde(flatten)]` round-trip safely.
pub fn encode_alst<T: Serialize>(
    value: &T,
    producer: &ProducerIdentity,
) -> Result<Vec<u8>, CacheError> {
    let (buffer, start) = envelope(value)?;
    let raw = &buffer[start..];
    if raw.len() > MAX_STORE_UNCOMPRESSED_BYTES {
        return Err(CacheError::Invalid(format!(
            "Store payload ({} bytes) exceeds uncompressed cap ({MAX_STORE_UNCOMPRESSED_BYTES})",
            raw.len()
        )));
    }
    let compressed = zstd::bulk::compress(raw, 3)
        .map_err(|e| CacheError::Invalid(format!("zstd compress failed: {e}")))?;
    let mut out = Vec::with_capacity(6 + 32 + 8 + compressed.len());
    out.extend_from_slice(ALST_MAGIC);
    out.extend_from_slice(&producer.full_sha256);
    out.extend_from_slice(&(raw.len() as u64).to_le_bytes());
    out.extend_from_slice(&compressed);
    Ok(out)
}

/// The postcard bytes of the envelope around `value`, from the returned position on. The JSON is
/// written once, behind room for what precedes it: a second copy of a review costs gigabytes.
pub(super) fn envelope<T: Serialize>(value: &T) -> Result<(Vec<u8>, usize), CacheError> {
    /// The version byte and the longest varint.
    const ROOM: usize = 11;
    let mut buffer = vec![0; ROOM];
    serde_json::to_writer(&mut buffer, value)
        .map_err(|e| CacheError::Invalid(format!("json encode failed: {e}")))?;
    // a sequence is its length and then its items, and the payload's items are its bytes
    let head = postcard::to_stdvec(&(1u8, (buffer.len() - ROOM) as u64))
        .map_err(|e| CacheError::Invalid(format!("postcard serialize failed: {e}")))?;
    let start = ROOM - head.len();
    buffer[start..ROOM].copy_from_slice(&head);
    Ok((buffer, start))
}

// @topic disk-cache-envelope
/// Decode a framed `al-store/1` `.alst.zst` payload with producer check and zip-bomb cap.
pub fn decode_alst<T: for<'de> Deserialize<'de>>(
    bytes: &[u8],
    producer: &ProducerIdentity,
) -> Result<T, CacheError> {
    if bytes.len() < 6 + 32 + 8 {
        return Err(CacheError::Invalid("Truncated alst header".into()));
    }
    if &bytes[0..6] != ALST_MAGIC {
        return Err(CacheError::Invalid("Invalid alst magic".into()));
    }
    if &bytes[6..38] != producer.full_sha256.as_slice() {
        return Err(CacheError::Invalid("Producer identity mismatch".into()));
    }
    let expected_len = u64::from_le_bytes(bytes[38..46].try_into().unwrap()) as usize;
    if expected_len > MAX_STORE_UNCOMPRESSED_BYTES {
        return Err(CacheError::Invalid(format!(
            "Declared uncompressed size {expected_len} exceeds cap"
        )));
    }
    let decompressed = zstd::bulk::decompress(&bytes[46..], expected_len)
        .map_err(|e| CacheError::Invalid(format!("zstd decompress failed: {e}")))?;
    if decompressed.len() != expected_len {
        return Err(CacheError::Invalid("Decompressed length mismatch".into()));
    }
    // The JSON occupies a contiguous slice of the frame, even for large report bundles.
    let env: AlstEnvelope<&[u8]> = postcard::from_bytes(&decompressed)
        .map_err(|e| CacheError::Invalid(format!("postcard deserialize failed: {e}")))?;
    if env.version != 1 {
        return Err(CacheError::Invalid(format!(
            "Unsupported alst envelope version {}",
            env.version
        )));
    }
    serde_json::from_slice(env.payload)
        .map_err(|e| CacheError::Invalid(format!("json decode failed: {e}")))
}
