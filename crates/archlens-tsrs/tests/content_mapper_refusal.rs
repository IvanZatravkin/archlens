//! Integration test verifying captured content mappers are refused without running host code.
//! Kept in `tests/` so `crates/archlens-tsrs/src/` remains strictly pure (zero `std::fs` or
//! `std::process`).

use std::collections::BTreeMap;

use archlens_tsrs::open_from_files;

#[test]
fn a_captured_content_mapper_without_a_project_reports_refusal_without_running_it() {
    let marker = std::env::temp_dir().join(format!(
        "archlens-mapper-{}-{}.marker",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_file(&marker);
    let marker_json = serde_json::to_string(&marker.to_string_lossy().to_string()).unwrap();
    let exec = format!("require('node:fs').writeFileSync({marker_json}, 'executed')");
    let config = serde_json::json!({
        "files": ["a.ts", "custom.foo"],
        "contentMappers": [{ "package": "./mapper", "extensions": [".foo"] }]
    })
    .to_string();
    let manifest = serde_json::json!({
        "name": "archlens-test-content-mapper",
        "version": "1.0.0",
        "typescript": { "contentMapper": { "exec": ["node", "-e", exec] } }
    })
    .to_string();
    let program = open_from_files(
        BTreeMap::from([
            ("tsconfig.json".to_string(), config),
            (
                "a.ts".to_string(),
                "import './custom.foo'; export const a = 1;".to_string(),
            ),
            (
                "custom.foo".to_string(),
                "export const mapped = 1;".to_string(),
            ),
            ("mapper/package.json".to_string(), manifest),
        ]),
        Some("tsconfig.json".to_string()),
    )
    .unwrap();

    let diagnostics = program.all_diagnostics();
    assert!(
        diagnostics.iter().any(|diagnostic| {
            diagnostic.contains("Content mappers require the '--runExternalCode' command line flag")
        }),
        "expected TS18068 after resolving the captured mapper package: {diagnostics:?}"
    );
    assert!(!marker.exists(), "content mapper process unexpectedly ran");
    let _ = std::fs::remove_file(marker);
}
