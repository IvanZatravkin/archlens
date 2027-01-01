pub(super) fn is_html_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

pub(super) fn is_url_scheme_or_protocol_rel(src: &str) -> bool {
    if src.starts_with("//") {
        return true;
    }
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    i > 0 && i < bytes.len() && bytes[i] == b':'
}

pub(super) fn strip_worker_ext(base_name: &str) -> &str {
    for suffix in [
        ".worker.mts",
        ".worker.cts",
        ".worker.mtsx",
        ".worker.ctsx",
        ".worker.tsx",
        ".worker.ts",
        ".worker.mjs",
        ".worker.cjs",
        ".worker.mjsx",
        ".worker.cjsx",
        ".worker.jsx",
        ".worker.js",
        ".mts",
        ".cts",
        ".mtsx",
        ".ctsx",
        ".tsx",
        ".ts",
        ".mjs",
        ".cjs",
        ".mjsx",
        ".cjsx",
        ".jsx",
        ".js",
    ] {
        if let Some(stem) = base_name.strip_suffix(suffix) {
            return stem;
        }
    }
    base_name
}

pub(super) fn replace_js_ext(path: &str) -> Option<String> {
    if let Some(stem) = path.strip_suffix(".mjs") {
        Some(format!("{stem}.mts"))
    } else {
        path.strip_suffix(".js").map(|stem| format!("{stem}.ts"))
    }
}
