use serde_json::Value;

use crate::config::normalize_posix_path;

pub(crate) fn plain_specifier(name: &str) -> &str {
    if name.len() <= 1 {
        return name;
    }
    // from the second character, which need not start at the second byte
    match name
        .char_indices()
        .skip(1)
        .find(|&(_, c)| c == '?' || c == '#')
    {
        Some((at, _)) => &name[..at],
        None => name,
    }
}

pub(crate) fn is_bare_specifier(spec: &str) -> bool {
    !spec.starts_with('.') && !spec.starts_with('/')
}

pub(crate) fn package_name_of(spec: &str) -> String {
    let stripped = spec.strip_prefix("node:").unwrap_or(spec);
    let mut parts = stripped.split('/');
    let first = parts.next().unwrap_or(stripped);
    if first.starts_with('@')
        && let Some(second) = parts.next()
    {
        return format!("{first}/{second}");
    }
    first.to_string()
}

// @topic ts-compiler-adapter
/// Node's `module.isBuiltin`, from `module.builtinModules` of Node 24.24.
pub fn is_node_builtin(spec: &str) -> bool {
    // Known with the `node:` prefix only.
    const PREFIXED: [&str; 4] = [
        "node:sea",
        "node:sqlite",
        "node:test",
        "node:test/reporters",
    ];
    const PLAIN: &str = "_http_agent _http_client _http_common _http_incoming _http_outgoing \
        _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform \
        _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks \
        buffer child_process cluster console constants crypto dgram diagnostics_channel dns \
        dns/promises domain events fs fs/promises http http2 https inspector inspector/promises \
        module net os path path/posix path/win32 perf_hooks process punycode querystring \
        readline readline/promises repl stream stream/consumers stream/promises stream/web \
        string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm \
        wasi worker_threads zlib";
    let name = spec.strip_prefix("node:").unwrap_or(spec);
    PREFIXED.contains(&spec) || PLAIN.split_ascii_whitespace().any(|known| known == name)
}

pub(super) fn dependencies(manifest: &Value) -> impl Iterator<Item = (&String, &Value)> {
    [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ]
    .into_iter()
    .filter_map(move |field| manifest.get(field)?.as_object())
    .flatten()
}

pub(super) fn is_within(root: &str, target: &str) -> bool {
    let root_norm = normalize_posix_path(root);
    let target_norm = normalize_posix_path(target);
    if root_norm == "/" {
        return target_norm.starts_with('/');
    }
    target_norm == root_norm || target_norm.starts_with(&format!("{root_norm}/"))
}

pub(super) fn relative_from(from_dir: &str, to_path: &str) -> String {
    let from_norm = normalize_posix_path(from_dir);
    let to_norm = normalize_posix_path(to_path);
    if let Some(rest) = to_norm.strip_prefix(&format!("{from_norm}/")) {
        return rest.to_string();
    }
    if to_norm == from_norm {
        return ".".to_string();
    }
    let from_parts: Vec<&str> = from_norm.split('/').filter(|s| !s.is_empty()).collect();
    let to_parts: Vec<&str> = to_norm.split('/').filter(|s| !s.is_empty()).collect();
    let common = from_parts
        .iter()
        .zip(to_parts.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let mut rel = vec![".."; from_parts.len() - common];
    for seg in &to_parts[common..] {
        rel.push(seg);
    }
    if rel.is_empty() {
        ".".to_string()
    } else {
        rel.join("/")
    }
}
