use archlens_tsrs::{TsProgram, utf16::slice_utf16};

use super::collect_typescript_evidence;
use crate::to_ts_program_input;
use archlens_engine::to_engine_snapshot;
use archlens_types::{Config, Snapshot};

/// Expected values from arch-engine on the same files: sources by `localeCompare`, written
/// CommonJS names in statement order, undeclared packages before unresolved paths.
#[test]
fn modules_exports_and_import_limits_come_in_the_order_of_arch_engine() {
    let files = [
        ("B.ts", "export const big = 1;\n"),
        ("a.ts", "import './missing';\nimport 'nope';\n"),
        ("d.js", "module.exports = { zeta: 1, Alpha: 2, beta: 3 };\n"),
    ];
    let snapshot = Snapshot {
        files: files.map(|(k, v)| (k.into(), v.into())).into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let output = program.with_session(|session| {
        collect_typescript_evidence(session, &engine, Vec::new(), None, Vec::new()).unwrap()
    });
    let modules: Vec<(&str, Vec<&str>)> = output
        .evidence
        .modules
        .iter()
        .map(|m| {
            let exports = m.exports.iter().map(|e| e.name.as_str()).collect();
            (m.file.as_str(), exports)
        })
        .collect();
    assert_eq!(
        modules,
        [
            ("a.ts", vec![]),
            ("B.ts", vec!["big"]),
            ("d.js", vec!["zeta", "Alpha", "beta"]),
        ]
    );
    let imports: Vec<&str> = output
        .limits
        .iter()
        .filter(|l| l.kind == "unresolved-import")
        .map(|l| l.detail.as_str())
        .collect();
    assert_eq!(
        imports,
        [
            "Import 'nope' is undeclared or could not be resolved in installed dependencies",
            "import './missing' did not resolve",
        ]
    );
}

#[test]
fn before_m7_slice_utf16_discriminators_keep_current_results() {
    let text = "a😀b";
    assert_eq!(
        [
            slice_utf16(text, 1, 2),
            slice_utf16(text, 2, 3),
            slice_utf16(text, 3, 2),
            slice_utf16(text, 4, 5),
        ],
        ["😀", "", "", ""]
    );
}
