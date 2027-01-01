// @topic path-safety-normalization
/// Collapse slash-separated path segments, preserving unresolved `..` when requested.
pub fn normalize_segments(path: &str, preserve_above_root: bool) -> String {
    let mut out: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." if out.last().is_some_and(|&last| last != "..") => {
                out.pop();
            }
            ".." if !preserve_above_root => {}
            other => out.push(other),
        }
    }
    out.join("/")
}

// @topic path-safety-normalization
/// Returns the final slash-separated component without trimming trailing slashes.
pub fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

// @topic path-safety-normalization
/// Returns the parent component without trimming trailing slashes.
pub fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(index) => &path[..index],
        None => ".",
    }
}

// @topic path-safety-normalization
/// Joins a directory and relative path, rejecting a path that escapes above its root.
pub fn join_normalize(dir: &str, rel: &str) -> Option<String> {
    let combined = if dir.is_empty() || dir == "." {
        rel.to_string()
    } else {
        format!("{dir}/{rel}")
    };
    let mut joined = normalize_segments(&combined, true);
    if joined == ".." || joined.starts_with("../") {
        return None;
    }
    if rel.ends_with('/') && !joined.is_empty() {
        joined.push('/');
    }
    Some(joined)
}

#[cfg(test)]
mod tests {
    use super::{basename, dirname, join_normalize, normalize_segments};

    #[test]
    fn borrowed_components_keep_slash_only_edge_cases() {
        for (path, base, dir) in [
            ("", "", "."),
            ("a/", "", "a"),
            ("//a", "a", "/"),
            ("/a", "a", "/"),
        ] {
            assert_eq!(basename(path), base, "{path:?}");
            assert_eq!(dirname(path), dir, "{path:?}");
        }
    }

    #[test]
    fn segment_collapse_keeps_rootless_and_parent_policies() {
        assert_eq!(normalize_segments("/a/../../b", false), "b");
        assert_eq!(normalize_segments("../../a", true), "../../a");
        assert_eq!(normalize_segments("../../a", false), "a");
        assert_eq!(join_normalize("src", "../../a"), None);
    }
}
