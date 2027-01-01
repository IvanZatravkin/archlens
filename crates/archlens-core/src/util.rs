//! Mirrors `src/core/util.ts`. The path-glob dialect and the path selection built on it live in
//! `archlens-engine` and are re-exported, so capture and checks cannot disagree.

use serde_json::Value;

use crate::js::{json_stringify, locale_compare};

pub use archlens_engine::snapshot::{
    DEFAULT_EXCLUDE, DEFAULT_GENERATED, DEFAULT_TESTS, glob_match as glob, matches_any as matches,
};
pub use archlens_engine::{path_excluded, path_selected, sha256_hex as hash};

// @topic path-safety-normalization
pub fn slash(s: &str) -> String {
    s.replace('\\', "/")
}

// @topic source-classification
/// `.js`, `.jsx`, `.ts`, `.tsx` and their `c` and `m` forms, in any letter case.
pub fn is_source(path: &str) -> bool {
    let Some((_, extension)) = path.rsplit_once('.') else {
        return false;
    };
    let extension = extension.to_ascii_lowercase();
    let base = extension
        .strip_prefix(['c', 'm'])
        .unwrap_or(extension.as_str());
    matches!(base, "ts" | "tsx" | "js" | "jsx")
}

// @topic source-classification
pub fn is_declaration(path: &str) -> bool {
    [".d.ts", ".d.cts", ".d.mts"]
        .iter()
        .any(|end| path.ends_with(end))
}

// @topic source-classification
/// Unlike the engine's `is_config_file`, this leaves `Cargo.toml` out.
pub fn is_config(path: &str) -> bool {
    path != "Cargo.toml"
        && !path.ends_with("/Cargo.toml")
        && archlens_engine::snapshot::is_config_file(path)
}

// @topic path-safety-normalization
pub fn assert_path(p: &str) -> Result<(), String> {
    let drive = matches!(p.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    if p.is_empty()
        || p.starts_with('/')
        || drive
        || p.split('/').any(|segment| segment == "..")
        || p.contains('\0')
        || p.contains('\\')
    {
        return Err(format!(
            "Unsafe repository path: {}",
            json_stringify(&Value::from(p))
        ));
    }
    Ok(())
}

/// Sorts by `key(a).localeCompare(key(b), 'en')`, keeping the order of equal keys.
pub fn stable<T>(mut items: Vec<T>, key: impl Fn(&T) -> String) -> Vec<T> {
    items.sort_by(|a, b| locale_compare(&key(a), &key(b)));
    items
}

#[cfg(test)]
mod tests {
    //! Expected values are what `dist` of `src/core/util.ts` gives for the same inputs.
    use super::*;

    #[test]
    fn file_kinds_and_safe_paths_match_the_typescript_patterns() {
        let paths = ["a.MTSX", "a.cjs", "a.d.mts", "a.xjs", "ts"];
        assert_eq!(paths.map(is_source), [true, true, true, false, false]);
        assert_eq!(
            paths.map(is_declaration),
            [false, false, true, false, false]
        );
        assert!(is_config("x/tsconfig.build.json"));
        assert!(!is_config("x/Cargo.toml"));
        assert_eq!(
            assert_path("C:a"),
            Err("Unsafe repository path: \"C:a\"".to_string())
        );
        assert_eq!(assert_path("a/..b/c"), Ok(()));
    }
}
