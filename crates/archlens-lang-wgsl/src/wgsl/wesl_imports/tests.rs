use super::*;
use archlens_engine::to_engine_snapshot;
use archlens_types::Snapshot;

fn resolve(manifest: &str) -> (Vec<String>, Vec<String>) {
    let files = [
        ("wesl.toml", manifest),
        (
            "shaders/main.wgsl",
            "import package::util::noise::snoise;\nimport package::flat;\nimport super::up;\n",
        ),
        ("shaders/flat.wgsl", "fn a() -> f32 { return 1.0; }\n"),
        (
            "shaders/util/noise.wgsl",
            "fn snoise() -> f32 { return 1.0; }\n",
        ),
    ]
    .into_iter()
    .map(|(p, t)| (p.to_owned(), t.to_owned()))
    .collect();
    let snap = to_engine_snapshot(
        &Snapshot {
            files,
            ..Snapshot::default()
        },
        &Default::default(),
    );
    let mut resolver = WeslContext::new(&snap);
    let (raw_imports, raw_limits) =
        resolver.resolve("shaders/main.wgsl", &snap.files["shaders/main.wgsl"]);
    let imports = raw_imports
        .into_iter()
        .map(|i| {
            format!(
                "{:?}:{}",
                i.resolution,
                i.target_file.as_deref().unwrap_or(&i.target_path)
            )
        })
        .collect();
    let limits = raw_limits
        .into_iter()
        .map(|l| format!("{}:{}", l.file_path, l.detail))
        .collect();
    (imports, limits)
}

/// Invalid root forms match `arch-engine` `createWeslResolver`; a UTF-8 BOM is an accepted
/// difference where Rust parses `wesl.toml` and resolves its imports.
#[test]
fn wesl_manifest_forms_and_byte_order_mark() {
    let (imports, limits) = resolve("\u{feff}root = \"shaders\"\n");
    assert_eq!(
        imports,
        [
            "Local:shaders/util/noise.wgsl",
            "Local:shaders/flat.wgsl",
            "Unresolved:super::up",
        ]
    );
    assert!(limits.iter().all(|l| !l.starts_with("wesl.toml:")));

    for (manifest, expected) in [
        (
            "root = 3\n",
            "wesl.toml:wesl.toml root must be a non-empty string",
        ),
        (
            "root = \"\"\n",
            "wesl.toml:wesl.toml root must be a non-empty string",
        ),
        (
            "root = \"../x\"\n",
            "wesl.toml:wesl.toml root \"../x\" escapes snapshot",
        ),
    ] {
        let (imports, limits) = resolve(manifest);
        assert!(
            imports.iter().all(|i| i.starts_with("Unresolved:")),
            "{manifest}: {imports:?}"
        );
        assert_eq!(limits[0], expected, "{manifest}");
    }
}
