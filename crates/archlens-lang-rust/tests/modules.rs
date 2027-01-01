use std::collections::BTreeMap;

use archlens_lang_rust::graph::rust::RustProvider;
use archlens_lang_rust::rust::{RustSummaryCache, collect_rust_crate_tree};
use archlens_types::EngineSnapshot;
use archlens_types::graph::Provider;

fn modules() -> EngineSnapshot {
    let files: BTreeMap<_, _> = [
        ("Cargo.toml", "[package]\nname = \"demo\"\n"),
        ("src/lib.rs", "mod steps;"),
        (
            "src/steps/mod.rs",
            r#"/*🦀*/ mod r#where;
#[cfg(test)] mod r#type { mod r#match; }
#[path = "r#literal.rs"] mod r#move;
#[path = "move.rs"] mod other;
mod r#loop;"#,
        ),
        ("src/steps/where.rs", ""),
        ("src/steps/type/match/mod.rs", ""),
        ("src/steps/r#literal.rs", ""),
        ("src/steps/move.rs", ""),
    ]
    .into_iter()
    .map(|(path, text)| (path.to_string(), text.to_string()))
    .collect();
    EngineSnapshot {
        label: "demo".into(),
        revision: None,
        inventory: files.keys().cloned().collect(),
        files,
        links: BTreeMap::new(),
        directories: vec![],
        uncaptured: vec![],
        fingerprint: String::new(),
    }
}

#[test]
fn crate_tree_keeps_raw_module_names_and_cfg_on_resolved_files() {
    let snapshot = modules();
    let cache = RustSummaryCache::new();
    let tree = collect_rust_crate_tree(&snapshot.files, &snapshot.inventory, Some(&cache)).unwrap();
    let files: Vec<_> = tree
        .modules
        .iter()
        .filter(|module| module.kind == "file")
        .map(|module| {
            (
                module.path.join("::"),
                module.file.as_str(),
                module.cfg.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        files,
        [
            ("steps".into(), "src/steps/mod.rs", None),
            ("steps::r#where".into(), "src/steps/where.rs", None),
            (
                "steps::r#type::r#match".into(),
                "src/steps/type/match/mod.rs",
                Some("cfg(test)")
            ),
            ("steps::r#move".into(), "src/steps/r#literal.rs", None),
            ("steps::other".into(), "src/steps/move.rs", None),
        ]
    );
    let missing: Vec<_> = tree
        .limits
        .iter()
        .filter(|limit| limit.kind == "module-missing")
        .map(|limit| (limit.line, limit.detail.as_str()))
        .collect();
    assert_eq!(
        missing,
        [(
            Some(5),
            "mod r#loop in src/steps/mod.rs has no source file (src/steps/loop.rs or src/steps/loop/mod.rs)",
        )]
    );
}

#[test]
fn crate_tree_reports_self_mounts_without_recursing_into_the_declaring_file() {
    let file = "src/steps/mod.rs";
    let files = BTreeMap::from([
        ("Cargo.toml".into(), "[package]\nname = \"demo\"\n".into()),
        ("src/lib.rs".into(), "mod steps;".into()),
        (
            file.into(),
            r#"#[cfg(any())] mod r#mod;
#[path = "."] mod nested { #[cfg(any())] mod r#mod; }"#
                .into(),
        ),
    ]);
    let inventory: Vec<_> = files.keys().cloned().collect();
    let cache = RustSummaryCache::new();
    let tree = collect_rust_crate_tree(&files, &inventory, Some(&cache)).unwrap();
    let mounts: Vec<_> = tree
        .modules
        .iter()
        .filter(|module| module.file == file)
        .map(|module| (module.path.join("::"), module.kind.as_str()))
        .collect();
    assert_eq!(
        mounts,
        [
            ("steps".into(), "file"),
            ("steps::r#mod".into(), "file"),
            ("steps::nested".into(), "inline"),
            ("steps::nested::r#mod".into(), "file"),
        ]
    );
    let diagnostics: Vec<_> = tree
        .limits
        .iter()
        .map(|limit| (limit.kind.as_str(), limit.line, limit.detail.as_str()))
        .collect();
    let detail = "#[cfg(any())] on mod r#mod; cfg conditions are not evaluated";
    assert_eq!(
        diagnostics,
        [
            ("cfg-module", Some(1), detail),
            ("cfg-module", Some(2), detail)
        ]
    );
}

#[test]
fn provider_links_raw_module_declarations_at_source_positions() {
    let output = RustProvider::new().collect(&modules()).unwrap();
    let targets: Vec<_> = output
        .entities
        .iter()
        .filter(|entity| entity.subkind.as_deref() == Some("namespace"))
        .filter_map(|entity| {
            let target = entity.attrs.as_ref()?["targetFile"].as_str()?;
            Some((entity.name.as_deref()?, entity.location.column, target))
        })
        .collect();
    assert_eq!(
        targets,
        [
            ("steps", 1, "src/steps/mod.rs"),
            ("r#where", 8, "src/steps/where.rs"),
            ("r#match", 27, "src/steps/type/match/mod.rs"),
            ("r#move", 26, "src/steps/r#literal.rs"),
            ("other", 21, "src/steps/move.rs"),
        ]
    );
    let nested = output
        .entities
        .iter()
        .find(|entity| entity.qualified_name.as_deref() == Some("src/steps/type/match/mod.rs"))
        .unwrap();
    let attrs = nested.attrs.as_ref().unwrap();
    assert_eq!(attrs["modulePath"], "crate::steps::r#type::r#match");
    assert_eq!(attrs["allReachableViaCfgTest"], true);
    let missing: Vec<_> = output
        .limits
        .iter()
        .filter_map(|limit| limit.target_file.as_deref())
        .collect();
    assert_eq!(missing, ["src/steps/loop.rs"]);
}
