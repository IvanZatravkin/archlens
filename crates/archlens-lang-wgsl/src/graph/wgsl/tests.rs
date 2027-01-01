use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;

use super::collect::collect_wgsl;
use super::ir::{ParsedShader, parse_ir};

fn snapshot(files: &[(&str, &str)], uncaptured: &[(&str, &str)]) -> EngineSnapshot {
    EngineSnapshot {
        label: "test".to_owned(),
        revision: None,
        files: files
            .iter()
            .map(|(path, text)| ((*path).to_owned(), (*text).to_owned()))
            .collect(),
        links: Default::default(),
        directories: Vec::new(),
        uncaptured: uncaptured
            .iter()
            .map(|(path, reason)| archlens_types::UncapturedEntry {
                path: (*path).to_owned(),
                kind: "file".to_owned(),
                reason: (*reason).to_owned(),
            })
            .collect(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    }
}

fn collect(snapshot: &EngineSnapshot) -> ProviderOutput {
    collect_wgsl(snapshot, |_, source| ParsedShader::Ir(parse_ir(source)))
}

fn entity_ids(output: &ProviderOutput) -> Vec<&str> {
    output
        .entities
        .iter()
        .map(|entity| entity.id.as_str())
        .collect()
}

// Expected values recorded from arch-engine 0.2.5 with the command's Naga-only parser; entry
// points have had positions since wgsl-parse supplies them.
#[test]
fn declarations_and_entry_points_are_located() {
    let source = "// Ω😀\nfn add(x: f32) -> f32 { return x + 1.0; }\n@compute @workgroup_size(1) fn main() { let v = add(1.0); }\n";
    let output = collect(&snapshot(
        &[("UP.WGSL", source), ("dist/skipped.wgsl", source)],
        &[("shaders/hidden.wgsl", "too-large")],
    ));
    assert_eq!(output.universe, ["UP.WGSL", "shaders/hidden.wgsl"]);
    assert_eq!(
        entity_ids(&output),
        [
            "wgsl:module:UP.WGSL#module@1:1",
            "wgsl:declaration:UP.WGSL#add@2:1",
            "wgsl:declaration:UP.WGSL#main@3:29"
        ]
    );
    let details: Vec<&str> = output
        .limits
        .iter()
        .map(|limit| limit.detail.as_str())
        .collect();
    assert_eq!(
        details,
        [
            "wgsl-parse 0.6.0 is unavailable; authored declarations and calls were not collected",
            "WGSL source was selected but not captured, so its facts are unknown",
            "WGSL syntax canonical forms are not collected",
        ]
    );
}

#[test]
fn wesl_imports_resolve_and_fail_as_in_arch_engine() {
    let source = "import package::lib::helper;\nimport super::lib::{helper as h, *};\nimport other::thing;\nimport package::hidden::x;\nimport broken::;\nfn f() { helper(); }\n";
    let output = collect(&snapshot(
        &[
            ("wesl.toml", "root = \"shaders\"\n"),
            ("shaders/imports.wgsl", source),
            ("shaders/lib.wgsl", "fn helper() {}\n"),
        ],
        &[("shaders/hidden.wgsl", "too-large")],
    ));
    let sites: Vec<&str> = entity_ids(&output)
        .into_iter()
        .filter_map(|id| id.strip_prefix("wgsl:site.import:shaders/imports.wgsl#"))
        .collect();
    assert_eq!(
        sites,
        [
            "1:8:1:28",
            "2:21:2:32",
            "2:34:2:35",
            "3:8:3:20",
            "4:8:4:26",
            "5:1:5:17"
        ]
    );
    let limits: Vec<(&str, u32)> = output
        .limits
        .iter()
        .filter_map(|limit| {
            let at = limit.location.as_ref()?;
            (at.file == "shaders/imports.wgsl" && at.line > 1)
                .then_some((limit.kind.as_str(), at.line))
        })
        .collect();
    assert_eq!(
        limits,
        [
            ("unresolved-import", 3),
            ("not-collected", 3),
            ("uncaptured", 4),
            ("parse-error", 5),
        ]
    );
}

#[test]
fn naga_errors_keep_arch_engine_wording_and_position() {
    let output = collect(&snapshot(
        &[(
            "bad.wgsl",
            "// Ω\nfn broken() -> u32 { return no_such_symbol; }\n",
        )],
        &[],
    ));
    let limit = &output.limits[1];
    assert_eq!(limit.kind, "parse-error");
    assert_eq!(
        limit.detail,
        "Naga IR 30.0.2 could not parse source: error: no definition in scope for identifier: `no_such_symbol`\n  ┌─ wgsl:2:29\n  │\n2 │ fn broken() -> u32 { return no_such_symbol; }\n  │                             ^^^^^^^^^^^^^^ unknown identifier\n\n"
    );
    let at = limit.location.as_ref().map(|at| (at.line, at.column));
    assert_eq!(at, Some((2, 29)));
}
