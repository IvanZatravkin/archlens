use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

fn base64(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let digit = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        buffer = (buffer << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buffer >> bits) as u8);
        }
    }
    bytes
}

pub(super) struct Resolver {
    blobs: PathBuf,
    cache: HashMap<String, Value>,
    /// Bytes of JSON behind `cache`, which is emptied before it outgrows the memory a process may take.
    cached: usize,
    /// Parsed once: thousands of lookups share a map of many megabytes.
    #[cfg(feature = "connectors-runtime")]
    maps: HashMap<String, archlens_core::connectors::runtime::ParsedSourceMap>,
}

const CACHE_BYTES: usize = 300 * 1024 * 1024;

impl Resolver {
    pub(super) fn new(blobs: &Path) -> Self {
        Self {
            blobs: blobs.to_path_buf(),
            cache: HashMap::new(),
            cached: 0,
            #[cfg(feature = "connectors-runtime")]
            maps: HashMap::new(),
        }
    }

    pub(super) fn resolve(&mut self, value: Value) -> Result<Value, String> {
        Ok(match value {
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(|v| self.resolve(v))
                    .collect::<Result<_, _>>()?,
            ),
            Value::Object(object) => {
                if object.len() == 1
                    && let Some((key, Value::String(text))) = object.iter().next()
                {
                    match key.as_str() {
                        "$blob" => return self.blob(text),
                        "$bytes" => return Ok(json!(base64(text))),
                        "$review" => return review(Path::new(text)),
                        _ => {}
                    }
                }
                let mut out = Map::new();
                for (key, child) in object {
                    out.insert(key, self.resolve(child)?);
                }
                Value::Object(out)
            }
            other => other,
        })
    }

    fn blob(&mut self, name: &str) -> Result<Value, String> {
        if let Some(found) = self.cache.get(name) {
            return Ok(found.clone());
        }
        let path = self.blobs.join(format!("{name}.json"));
        let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let resolved = self.resolve(parsed)?;
        if self.cached + text.len() > CACHE_BYTES {
            self.cache.clear();
            self.cached = 0;
        }
        self.cached += text.len();
        self.cache.insert(name.to_string(), resolved.clone());
        Ok(resolved)
    }
}

#[cfg(feature = "store")]
fn review(dir: &Path) -> Result<Value, String> {
    archlens_store::review_store::read_review_value(dir)
        .map(|(value, _, _)| value)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "store"))]
fn review(dir: &Path) -> Result<Value, String> {
    Err(format!("built without the reader for {}", dir.display()))
}
/// A lookup in a source map that is already parsed, without copying the map for each case.
#[cfg(feature = "connectors-runtime")]
pub(super) fn located(resolver: &mut Resolver, seam: &str, args: &[Value]) -> Option<Value> {
    use archlens_core::connectors::runtime::resolve_source_map_location;
    if seam != "connectors/runtime.resolveSourceMapLocation" {
        return None;
    }
    let name = args.first()?.get("$blob")?.as_str()?;
    if !resolver.maps.contains_key(name) {
        let map = serde_json::from_value(resolver.blob(name).ok()?).ok()?;
        resolver.maps.insert(name.to_string(), map);
    }
    let (line, column) = (args.get(1)?.as_i64()?, args.get(2)?.as_i64()?);
    let found = resolve_source_map_location(resolver.maps.get(name)?, line, column);
    serde_json::to_value(found).ok()
}
