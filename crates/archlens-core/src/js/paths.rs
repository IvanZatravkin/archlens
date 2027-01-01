use archlens_engine::posix_path::normalize_segments;
use std::io::ErrorKind;

// ---- Paths, as `node:path`.posix ----

// @topic path-safety-normalization
/// `path.posix.normalize(path)`.
pub fn path_normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let absolute = path.starts_with('/');
    let mut out = normalize_segments(path, !absolute);
    if out.is_empty() && !absolute {
        out.push('.');
    }
    if !out.is_empty() && path.ends_with('/') {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

// @topic path-safety-normalization
/// `path.posix.join(...parts)`.
pub fn path_join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    path_normalize(&joined.join("/"))
}

// @topic path-safety-normalization
/// `path.posix.resolve(...parts)` in a process whose working directory is the absolute `cwd`.
pub fn path_resolve(cwd: &str, parts: &[&str]) -> String {
    let mut resolved = String::new();
    for part in parts.iter().rev().copied().chain([cwd]) {
        if part.is_empty() {
            continue;
        }
        resolved = format!("{part}/{resolved}");
        if part.starts_with('/') {
            break;
        }
    }
    let absolute = resolved.starts_with('/');
    let out = normalize_segments(&resolved, !absolute);
    match (absolute, out.is_empty()) {
        (true, _) => format!("/{out}"),
        (false, true) => ".".to_string(),
        (false, false) => out,
    }
}

// @topic path-safety-normalization
/// `path.posix.basename(path)`.
pub fn path_basename(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    trimmed
        .rsplit_once('/')
        .map_or(trimmed, |(_, base)| base)
        .to_string()
}

// @topic path-safety-normalization
/// `path.posix.dirname(path)`.
pub fn path_dirname(path: &str) -> String {
    let absolute = path.starts_with('/');
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(1) if absolute => "//".to_string(),
        Some(0) => "/".to_string(),
        Some(i) => trimmed[..i].to_string(),
        None if absolute => "/".to_string(),
        None => ".".to_string(),
    }
}

// ---- Node file system errors ----

/// The message of the error Node throws when `syscall` (`stat`, `open`, `read`, ...) fails on `path`.
/// `None` for a kind other than ENOENT, ENOTDIR, EACCES and EISDIR. `read` works on a descriptor,
/// so its message names no path.
pub fn node_fs_error(kind: ErrorKind, syscall: &str, path: &str) -> Option<String> {
    let text = match kind {
        ErrorKind::NotFound => "ENOENT: no such file or directory",
        ErrorKind::NotADirectory => "ENOTDIR: not a directory",
        ErrorKind::PermissionDenied => "EACCES: permission denied",
        ErrorKind::IsADirectory => "EISDIR: illegal operation on a directory",
        _ => return None,
    };
    Some(if syscall == "read" {
        format!("{text}, {syscall}")
    } else {
        format!("{text}, {syscall} '{path}'")
    })
}

/// Uses Node's file system wording when it is defined, otherwise the platform error display.
pub fn node_fs_error_or_display(error: &std::io::Error, syscall: &str, path: &str) -> String {
    node_fs_error(error.kind(), syscall, path).unwrap_or_else(|| error.to_string())
}
