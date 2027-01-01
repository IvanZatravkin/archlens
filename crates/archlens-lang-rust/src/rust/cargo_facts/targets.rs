use crate::rust::cargo::{Manifest, TomlVal, posix_join};
use archlens_types::EngineSnapshot;

use super::string;

const TARGET_KINDS: [(&str, &str); 5] = [
    ("lib", ""),
    ("bin", "src/bin"),
    ("test", "tests"),
    ("example", "examples"),
    ("bench", "benches"),
];

pub(super) fn crate_targets(
    manifest: &Manifest,
    directory: &str,
    package: &str,
    lib_root: Option<&str>,
    snapshot: &EngineSnapshot,
) -> (Vec<String>, Vec<(&'static str, String)>) {
    let mut roots = Vec::new();
    let mut targets: Vec<(&'static str, String)> = lib_root
        .map(|root| ("lib", root.to_string()))
        .into_iter()
        .collect();
    for (kind, folder) in TARGET_KINDS {
        let raw = manifest.doc.get(kind);
        let entries = match raw {
            Some(TomlVal::Array(entries)) => entries.iter().collect(),
            other => other.into_iter().collect::<Vec<_>>(),
        };
        for entry in entries.into_iter().filter_map(TomlVal::as_table) {
            let path = if let Some(path) = string(Some(entry), "path") {
                let path = posix_join(directory, path);
                roots.push(path.clone());
                Some(path)
            } else {
                string(Some(entry), "name")
                    .filter(|_| kind != "lib")
                    .map(|name| {
                        let direct = posix_join(directory, &format!("{folder}/{name}.rs"));
                        let nested = posix_join(directory, &format!("{folder}/{name}/main.rs"));
                        let main = posix_join(directory, "src/main.rs");
                        let present = |path: &String| snapshot.files.contains_key(path);
                        if present(&direct) {
                            direct
                        } else if present(&nested) {
                            nested
                        } else if kind == "bin" && name == package && present(&main) {
                            main
                        } else {
                            direct
                        }
                    })
            };
            if let Some(path) = path
                && !targets.iter().any(|(k, p)| *k == kind && *p == path)
            {
                targets.push((kind, path));
            }
        }
    }
    (roots, targets)
}
