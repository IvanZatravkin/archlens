//! @feature rust-and-wgsl-analysis
//! Streaming Rust crate-tree extractor over immutable captured file contents.
//! Parses each `.rs` file on a worker thread, extracts a compact owned summary,
//! and drops the `tree_sitter::Tree` immediately before moving to the next file.

pub(crate) mod cargo;
pub(crate) mod cargo_facts;
mod cargo_tree;
mod discover;
mod modules;
pub(crate) mod syntax;
pub(crate) mod types;
mod uses;

pub(crate) use discover::{
    CrateSpec, DeclaredMod, DiscoveredGraph, DiscoveredModule, ModuleBlock, discover_modules,
};

use std::collections::BTreeMap;

use rustc_hash::FxHashSet;

use archlens_types::rust::{RustCrateTree, RustTreeLimit};
pub use syntax::{RawRustComment, RustSummaryCache, extract_rust_comments};

// @topic rust-cargo-analysis
/// An error is a Cargo member or exclude pattern that can't be read.
pub fn collect_rust_crate_tree(
    files: &BTreeMap<String, String>,
    inventory: &[String],
    cache: Option<&RustSummaryCache>,
) -> Result<RustCrateTree, String> {
    let cargo = cargo_tree::collect_cargo_tree(files, inventory)?;
    let mut modules =
        modules::collect_rust_modules(files, inventory, cache, &cargo.roots, &cargo.crate_inputs);
    let (uses, use_limits) = uses::collect_rust_uses(
        &mut modules.mod_nodes,
        &modules.module_id_by_node,
        &modules.use_cfg,
        &cargo.crate_inputs,
        &cargo.use_dependencies,
    );

    let mut limits = Vec::new();
    let mut seen: FxHashSet<RustTreeLimit> = FxHashSet::default();
    for limit in cargo
        .limits
        .into_iter()
        .chain(modules.limits)
        .chain(use_limits)
    {
        if seen.insert(limit.clone()) {
            limits.push(limit);
        }
    }

    Ok(RustCrateTree {
        workspaces: cargo.workspaces,
        crates: cargo.crates,
        dependencies: cargo.dependencies,
        modules: modules.modules,
        uses,
        limits,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use archlens_types::rust::RustTreeAnchor;

    /// Names that byte order, `.sort()` and `localeCompare` disagree on. The expected orders are
    /// what `collectRustCrateTree` of arch-engine 0.2.5 returns for the same files.
    #[test]
    fn crates_uses_and_limits_come_in_the_order_of_arch_engine() {
        let files: BTreeMap<String, String> = [
            ("a/Cargo.toml", "[workspace]\n[package]\nname = \"lower\"\n"),
            ("a/src/lib.rs", "mod a;\nmod a_test;\nmod B;\n"),
            (
                "a/src/a.rs",
                "pub struct One;\nuse crate::B::Two;\nuse crate::no_a;\n",
            ),
            (
                "a/src/a_test.rs",
                "use crate::a::One;\nuse crate::no_a_test;\n",
            ),
            (
                "a/src/B.rs",
                "pub struct Two;\nuse crate::a::One;\nuse crate::no_B;\n",
            ),
            ("B/Cargo.toml", "[workspace]\n[package]\nname = \"upper\"\n"),
            ("B/src/lib.rs", "use crate::no_upper;\n"),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_string(), text.to_string()))
        .collect();
        let inventory: Vec<String> = files.keys().cloned().collect();
        let tree = collect_rust_crate_tree(&files, &inventory, None).unwrap();

        let crates: Vec<&str> = tree.crates.iter().map(|krate| krate.id.as_str()).collect();
        assert_eq!(crates, ["lower", "upper"]);
        let uses: Vec<&str> = tree.uses.iter().map(|u| u.anchor.file.as_str()).collect();
        assert_eq!(uses, ["a/src/a_test.rs", "a/src/a.rs", "a/src/B.rs"]);
        let limits: Vec<&str> = tree
            .limits
            .iter()
            .map(|limit| limit.file.as_str())
            .collect();
        assert_eq!(
            limits,
            [
                "a/src/a_test.rs",
                "a/src/a.rs",
                "a/src/B.rs",
                "B/src/lib.rs"
            ]
        );
    }

    /// A `mod` declared inside a function body is ignored, while a direct `use` in that function
    /// still belongs to the enclosing module (matching `collectRustCrateTree` of arch-engine 0.2.5).
    #[test]
    fn a_mod_inside_a_function_is_skipped_without_hiding_direct_uses() {
        let lib = "\
pub mod types { pub struct S; }
pub fn f() {
    mod local { pub use crate::types::S; }
    use crate::types::S;
    let _ = local::S;
}
";
        let files: BTreeMap<String, String> = [
            (
                "Cargo.toml",
                "[workspace]\n[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
            ),
            ("src/lib.rs", lib),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_string(), text.to_string()))
        .collect();
        let inventory: Vec<String> = files.keys().cloned().collect();
        let tree = collect_rust_crate_tree(&files, &inventory, None).unwrap();

        let uses: Vec<(&str, &str, &str, Option<bool>, u32)> = tree
            .uses
            .iter()
            .map(|u| {
                (
                    u.from.as_str(),
                    u.to.as_str(),
                    u.path.as_str(),
                    u.is_pub,
                    u.anchor.line,
                )
            })
            .collect();
        assert_eq!(uses, [("demo", "demo::types", "crate::types::S", None, 4)]);
    }

    /// The patterns arch-engine's `globRegex` throws on, in both places it reads them.
    #[test]
    fn a_member_pattern_that_cannot_be_read_stops_the_collection() {
        let cases = [
            ("members", "{a", "{a/Cargo.toml"),
            ("members", "{*,b}", "{*,b}/Cargo.toml"),
            ("exclude", "{a", "{a"),
        ];
        for (key, pattern, named) in cases {
            let manifest = format!("[workspace]\n{key} = [\"{pattern}\"]\n");
            let files = BTreeMap::from([("Cargo.toml".to_string(), manifest)]);
            let inventory = vec!["Cargo.toml".to_string()];
            let error = collect_rust_crate_tree(&files, &inventory, None).err();
            assert_eq!(error, Some(format!("Invalid source glob: {named}")));
        }
    }

    #[derive(serde::Deserialize)]
    struct RecordedCase {
        name: String,
        files: BTreeMap<String, String>,
        inventory: Vec<String>,
        expected: RustCrateTree,
    }

    fn recorded_cases() -> Vec<RecordedCase> {
        serde_json::from_str(include_str!("testdata/crate_tree_cases.json"))
            .expect("crate_tree_cases.json")
    }

    fn recorded_case(name: &str) -> RecordedCase {
        recorded_cases()
            .into_iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("missing recorded case {name}"))
    }

    /// Recorded with arch-engine 0.2.5's `collectRustCrateTree`. For `misc` only the reference
    /// collector needs `#[path = "async.rs"]` before `pub mod r#async;` on the same line.
    /// `misc` also guards `#[macro_export]` inside a function, `altpath` and `order` guard
    /// source-order limits, and `lint2`/`lints` guard `[lints]` validation and inheritance limits.
    #[test]
    fn recorded_crate_trees_match_typescript() {
        for name in [
            "mixed",
            "altpath",
            "manifests3",
            "misc",
            "lint2",
            "lints",
            "order",
        ] {
            let case = recorded_case(name);
            let actual = collect_rust_crate_tree(&case.files, &case.inventory, None).unwrap();
            assert_eq!(actual, case.expected, "case {name}");
        }
    }

    /// Accepted difference: Rust keeps `use` edges from every `#[cfg]` inline `mod` alternative
    /// sharing a name instead of letting the last block overwrite earlier ones.
    #[test]
    fn platform_alternative_inline_modules_keep_earlier_uses() {
        let case = recorded_case("inline");
        let actual = collect_rust_crate_tree(&case.files, &case.inventory, None).unwrap();
        assert_eq!(actual.workspaces, case.expected.workspaces);
        assert_eq!(actual.crates, case.expected.crates);
        assert_eq!(actual.dependencies, case.expected.dependencies);
        assert_eq!(actual.modules, case.expected.modules);
        assert_eq!(actual.limits, case.expected.limits);
        assert_eq!(case.expected.uses.len(), 2);
        assert_eq!(actual.uses.len(), 3);
        assert!(actual.uses.iter().any(|u| {
            u.from == "clock::imp"
                && u.to == "clock::ticks"
                && u.path == "crate::ticks::Ticks"
                && u.anchor.line == 5
        }));
    }

    /// Accepted difference: Rust reads a `Cargo.toml` starting with a UTF-8 byte-order mark,
    /// where arch-engine 0.2.5 reports `manifest-unparsed` and zero crates.
    #[test]
    fn manifest_with_byte_order_mark_is_parsed() {
        let case = recorded_case("bom");
        assert!(case.expected.crates.is_empty());
        assert_eq!(case.expected.limits[0].kind, "manifest-unparsed");
        let actual = collect_rust_crate_tree(&case.files, &case.inventory, None).unwrap();
        assert_eq!(actual.crates.len(), 1);
        assert_eq!(actual.modules.len(), 2);
        assert_eq!(actual.uses.len(), 1);
        assert!(actual.limits.is_empty(), "{:?}", actual.limits);
    }

    #[test]
    fn broken_manifest_limit_is_one_line() {
        let files = BTreeMap::from([(
            "Cargo.toml".to_string(),
            "[package]\nname = \"three\"\nname = \"three\"\n".to_string(),
        )]);
        let inventory = vec!["Cargo.toml".to_string()];
        let tree = collect_rust_crate_tree(&files, &inventory, None).unwrap();
        assert_eq!(tree.limits.len(), 1);
        assert_eq!(tree.limits[0].kind, "manifest-unparsed");
        assert_eq!(tree.limits[0].line, Some(3));
        assert!(
            !tree.limits[0].detail.contains('\n'),
            "expected single-line detail, got {:?}",
            tree.limits[0].detail
        );
    }

    #[test]
    fn cyclic_path_inserts_before_return_and_non_rs_path_is_uncaptured() {
        let files: BTreeMap<String, String> = [
            ("Cargo.toml", "[package]\nname = \"demo\"\n"),
            ("src/lib.rs", "mod a;\n#[path = \"extra.inc\"]\nmod ext;\n"),
            ("src/a.rs", "#[path = \"lib.rs\"]\nmod back;\n"),
            ("src/extra.inc", "pub fn x() {}\n"),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_string(), text.to_string()))
        .collect();
        let inventory: Vec<String> = files.keys().cloned().collect();
        let tree = collect_rust_crate_tree(&files, &inventory, None).unwrap();

        let ids: Vec<&str> = tree.modules.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["demo", "demo::a", "demo::a::back"]);
        let back = &tree.modules[2];
        assert_eq!(back.kind, "file");
        assert_eq!(back.parent.as_deref(), Some("demo::a"));
        assert_eq!(back.file, "src/lib.rs");
        assert_eq!(
            back.anchor,
            RustTreeAnchor {
                file: "src/a.rs".to_string(),
                line: 2,
            }
        );
        assert_eq!(
            tree.limits,
            [RustTreeLimit {
                kind: "rust-uncaptured".to_string(),
                file: "src/extra.inc".to_string(),
                line: Some(3),
                detail: "Rust module source text was not captured".to_string(),
            }]
        );
    }

    #[test]
    fn stage_two_limits_precede_unreachable_and_parse_errors() {
        let files: BTreeMap<String, String> = [
            (
                "Cargo.toml",
                "[package]\nname = \"demo\"\n[[bin]]\nname = \"gone\"\npath = \"src/bin/gone.rs\"\n",
            ),
            ("src/lib.rs", "fn (( {\n"),
            ("src/orphan.rs", "pub fn o() {}\n"),
        ]
        .into_iter()
        .map(|(path, text)| (path.to_string(), text.to_string()))
        .collect();
        let inventory: Vec<String> = [
            "Cargo.toml",
            "src/lib.rs",
            "src/orphan.rs",
            "src/bin/gone.rs",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        let tree = collect_rust_crate_tree(&files, &inventory, None).unwrap();

        assert_eq!(tree.limits.len(), 3, "{:?}", tree.limits);
        assert_eq!(
            tree.limits[0],
            RustTreeLimit {
                kind: "rust-uncaptured".to_string(),
                file: "src/bin/gone.rs".to_string(),
                line: None,
                detail: "Rust target source text was not captured".to_string(),
            }
        );
        assert_eq!(tree.limits[1].kind, "unreachable-file");
        assert_eq!(tree.limits[1].file, "src/orphan.rs");
        assert_eq!(tree.limits[1].line, None);
        assert_eq!(
            tree.limits[2],
            RustTreeLimit {
                kind: "rust-parse-error".to_string(),
                file: "src/lib.rs".to_string(),
                line: Some(1),
                detail:
                    "tree-sitter-rust reported parse errors; some facts in this file may be missing"
                        .to_string(),
            }
        );
    }
}
