pub(super) fn exec_key(parts: &[&str]) -> String {
    parts.join("|")
}

pub(super) fn exec_key_idx(parts: &[&str], index: usize) -> String {
    let idx = index.to_string();
    if parts.is_empty() {
        idx
    } else {
        format!("{}|{idx}", parts.join("|"))
    }
}
