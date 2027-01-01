use std::collections::BTreeMap;

use archlens_engine::sha256_hex;
use archlens_types::Snapshot;
use serde_json::{Map, Value, json};

use archlens_core::config::UserConfig;
use archlens_core::js::{json_stringify, object_entries};

pub(super) fn calculate(
    base_source: &Snapshot,
    head_source: &Snapshot,
    config: &UserConfig,
    renames: &BTreeMap<String, String>,
) -> String {
    let base_hashes = file_hashes(base_source);
    let head_hashes = file_hashes(head_source);
    let base_pnpm = base_source
        .inventory
        .as_deref()
        .is_some_and(|inv| inv.iter().any(|p| p == "pnpm-workspace.yaml"));
    let head_pnpm = head_source
        .inventory
        .as_deref()
        .is_some_and(|inv| inv.iter().any(|p| p == "pnpm-workspace.yaml"));
    // `JSON.stringify`, with the config in the key order of the user's file.
    let fp_payload = json_stringify(&json!([
        base_hashes,
        head_hashes,
        base_pnpm,
        head_pnpm,
        config.written(),
        renamed_object(renames)
    ]));
    sha256_hex(&fp_payload)[..24].to_string()
}

/// The renamed paths as the JavaScript object holding them lists them: a root file named like an array index
/// comes first, by number.
pub(super) fn renamed_object(renames: &BTreeMap<String, String>) -> Map<String, Value> {
    object_entries(renames)
        .into_iter()
        .map(|(from, to)| (from.clone(), Value::String(to.clone())))
        .collect()
}

/// `Object.entries(files).sort()`, which orders the strings "path,text" by UTF-16 units, then each
/// path with its text's hash.
fn file_hashes(source: &Snapshot) -> Vec<(&str, String)> {
    fn joined<'a>((path, text): &(&'a String, &'a String)) -> impl Iterator<Item = u16> + use<'a> {
        let comma = std::iter::once(u16::from(b','));
        path.encode_utf16().chain(comma).chain(text.encode_utf16())
    }
    let mut files: Vec<(&String, &String)> = source.files.iter().collect();
    files.sort_by(|a, b| joined(a).cmp(joined(b)));
    files
        .into_iter()
        .map(|(path, text)| (path.as_str(), sha256_hex(text)))
        .collect()
}
