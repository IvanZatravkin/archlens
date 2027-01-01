//! Embedded unmodified TypeScript 7.1.2 `lib.*.d.ts` definitions.
//!
//! See `../libs/LICENSE` (Apache-2.0) and `../libs/NOTICE.txt` for attribution notices.
//! Each is stored as `<name>.txt`, so that no source reader takes it for this repository's own code.
//! Served directly via [`Ts7LibFs`] at [`TS7_LIB_VIRTUAL_DIR`] (bypassing `tsrs_vfs`'s
//! `bundled:///` path, which `tsrs_compiler::host` intercepts with `tsrs_vfs`'s own libs).

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::SystemTime;

use regex::Regex;
use tsrs_core::{CompilerOptions, ScriptTarget};
use tsrs_vfs::{Entries, FS, FileInfo, FileMode};

mod files;
pub use files::TS7_LIB_FILES;

pub const TS7_LIB_VERSION: &str = "7.1.2";
pub const TS7_LIB_VIRTUAL_DIR: &str = "/__arch_engine_ts7__/lib";
pub const TS7_LIB_VIRTUAL_PREFIX: &str = "/__arch_engine_ts7__/lib/";

fn lib_map() -> &'static HashMap<&'static str, &'static str> {
    static MAP: OnceLock<HashMap<&'static str, &'static str>> = OnceLock::new();
    MAP.get_or_init(|| TS7_LIB_FILES.iter().copied().collect())
}

// @topic ts-compiler-adapter
pub fn is_ts7_lib_path(path: &str) -> bool {
    path == TS7_LIB_VIRTUAL_DIR || path.starts_with(TS7_LIB_VIRTUAL_PREFIX)
}

// @topic ts-compiler-adapter
pub fn ts7_lib_content(path: &str) -> Option<&'static str> {
    let name = path.strip_prefix(TS7_LIB_VIRTUAL_PREFIX)?;
    lib_map().get(name).copied()
}

/// arch-engine's `targetLibrary`: the library a target takes when no `lib` is named.
fn default_library(target: ScriptTarget) -> String {
    if target == ScriptTarget::ES2015 {
        "lib.es6.d.ts".to_string()
    } else if target == ScriptTarget::NONE || target == ScriptTarget::ES_NEXT {
        "lib.esnext.full.d.ts".to_string()
    } else if (ScriptTarget::ES2016.0..=ScriptTarget::ES2026.0).contains(&target.0) {
        format!(
            "lib.es{}.full.d.ts",
            2016 + target.0 - ScriptTarget::ES2016.0
        )
    } else {
        "lib.d.ts".to_string()
    }
}

/// arch-engine's `libraryRoots`: the libraries of `lib`, or of the target, each followed by those
/// it references. A name with no embedded library adds nothing.
pub(crate) fn library_roots(options: &CompilerOptions) -> Vec<String> {
    let named = (options.lib.clone()).unwrap_or_else(|| vec![default_library(options.target)]);
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    for name in &named {
        append_library(name, &mut seen, &mut selected);
    }
    selected
}

fn append_library(name: &str, seen: &mut HashSet<String>, selected: &mut Vec<String>) {
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    let reference = REFERENCE.get_or_init(|| {
        Regex::new(r#"(?m)^///\s*<reference\s+lib=["']([^"']+)["']"#).expect("a fixed pattern")
    });
    let mut name = name.to_lowercase();
    if !name.ends_with(".d.ts") {
        name = format!("lib.{name}.d.ts");
    }
    let file = format!("{TS7_LIB_VIRTUAL_PREFIX}{name}");
    let Some(text) = ts7_lib_content(&file) else {
        return;
    };
    if !seen.insert(name) {
        return;
    }
    selected.push(file);
    for found in reference.captures_iter(text) {
        append_library(&found[1], seen, selected);
    }
}

// @topic ts-compiler-adapter
/// Virtual FS overlay serving embedded TypeScript 7.1.2 `lib.*.d.ts` files without heap-copying
/// unreferenced libraries into the per-program in-memory snapshot map.
pub struct Ts7LibFs<T: FS> {
    inner: T,
}

impl<T: FS> Ts7LibFs<T> {
    pub fn new(inner: T) -> Self {
        Self { inner }
    }
}

impl<T: FS> FS for Ts7LibFs<T> {
    fn use_case_sensitive_file_names(&self) -> bool {
        self.inner.use_case_sensitive_file_names()
    }

    fn file_exists(&self, path: &str) -> bool {
        if is_ts7_lib_path(path) {
            return ts7_lib_content(path).is_some();
        }
        self.inner.file_exists(path)
    }

    fn read_file(&self, path: &str) -> Option<String> {
        if is_ts7_lib_path(path) {
            return ts7_lib_content(path).map(str::to_string);
        }
        self.inner.read_file(path)
    }

    fn directory_exists(&self, path: &str) -> bool {
        if path == TS7_LIB_VIRTUAL_DIR || path == "/__arch_engine_ts7__" {
            return true;
        }
        self.inner.directory_exists(path)
    }

    fn get_accessible_entries(&self, path: &str) -> Entries {
        if path == "/__arch_engine_ts7__" {
            return Entries {
                files: Vec::new(),
                directories: vec!["lib".to_string()],
                symlinks: None,
            };
        }
        if path == TS7_LIB_VIRTUAL_DIR {
            return Entries {
                files: TS7_LIB_FILES
                    .iter()
                    .map(|(n, _)| (*n).to_string())
                    .collect(),
                directories: Vec::new(),
                symlinks: None,
            };
        }
        self.inner.get_accessible_entries(path)
    }

    fn stat(&self, path: &str) -> Option<FileInfo> {
        if path == TS7_LIB_VIRTUAL_DIR || path == "/__arch_engine_ts7__" {
            return Some(FileInfo {
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                size: 0,
                mode: FileMode::Dir,
                mod_time: None,
            });
        }
        if let Some(text) = ts7_lib_content(path) {
            let name = path.strip_prefix(TS7_LIB_VIRTUAL_PREFIX).unwrap_or(path);
            return Some(FileInfo {
                name: name.to_string(),
                size: text.len() as i64,
                mode: FileMode::None,
                mod_time: None,
            });
        }
        self.inner.stat(path)
    }

    fn realpath(&self, path: &str) -> String {
        if is_ts7_lib_path(path) || path == "/__arch_engine_ts7__" {
            return path.to_string();
        }
        self.inner.realpath(path)
    }

    fn write_file(&self, path: &str, data: &str) -> Result<(), String> {
        assert!(
            !is_ts7_lib_path(path),
            "cannot write to embedded TS7 lib file system"
        );
        self.inner.write_file(path, data)
    }

    fn append_file(&self, path: &str, data: &str) -> Result<(), String> {
        assert!(
            !is_ts7_lib_path(path),
            "cannot write to embedded TS7 lib file system"
        );
        self.inner.append_file(path, data)
    }

    fn remove(&self, path: &str) -> Result<(), String> {
        assert!(
            !is_ts7_lib_path(path),
            "cannot remove from embedded TS7 lib file system"
        );
        self.inner.remove(path)
    }

    fn chtimes(&self, path: &str, a_time: SystemTime, m_time: SystemTime) -> Result<(), String> {
        assert!(
            !is_ts7_lib_path(path),
            "cannot change times on embedded TS7 lib file system"
        );
        self.inner.chtimes(path, a_time, m_time)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_default_library_is_embedded() {
        for value in ScriptTarget::NONE.0..=ScriptTarget::ES_NEXT.0 {
            let name = default_library(ScriptTarget(value));
            assert!(
                lib_map().contains_key(name.as_str()),
                "target {value}: {name}"
            );
        }
    }
}
