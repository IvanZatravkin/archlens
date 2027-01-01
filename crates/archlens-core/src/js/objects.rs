use serde_json::{Map, Value};

pub(crate) fn array_index(key: &str) -> Option<u32> {
    let canonical =
        key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    if !canonical {
        return None;
    }
    key.parse().ok().filter(|&n| n != u32::MAX)
}

/// The order `Object.keys` and `Object.entries` give for properties added in the order of `entries`:
/// array indices ascending, then every other key as inserted.
pub fn object_entries<'a, V>(
    entries: impl IntoIterator<Item = (&'a String, V)>,
) -> Vec<(&'a String, V)> {
    let mut out: Vec<_> = entries.into_iter().collect();
    out.sort_by_key(|(key, _)| array_index(key).map_or((true, 0), |n| (false, n)));
    out
}

/// Puts integer-like keys first, ascending, as a JavaScript object lists them.
pub(super) fn js_key_order(map: &mut Map<String, Value>) {
    if !map.keys().any(|k| array_index(k).is_some()) {
        return;
    }
    let order: Vec<String> = object_entries(&*map)
        .into_iter()
        .map(|e| e.0.clone())
        .collect();
    let ordered = order
        .into_iter()
        .filter_map(|k| map.get_mut(&k).map(Value::take).map(|v| (k, v)))
        .collect();
    *map = ordered;
}
