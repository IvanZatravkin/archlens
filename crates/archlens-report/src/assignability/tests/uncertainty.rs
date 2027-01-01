use super::super::assignment::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
};
use super::super::scoped::{run_scoped_ts_assignability, run_scoped_ts_return_receipts};
use super::{make_snapshot, target};

#[test]
fn unresolved_inherited_base_blocks_port_and_receipt_proofs() {
    let snapshot = make_snapshot(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"target":"ES2022"}}"#,
        ),
        (
            "src/base.ts",
            &[
                "import type { Missing } from 'uncaptured-pkg';",
                "export interface Target extends Missing { id: string }",
            ]
            .join("\n"),
        ),
        (
            "src/use.ts",
            &[
                "import type { Target } from './base';",
                "export interface Source { id: string }",
                "export interface Derived extends Target {}",
                "declare function make(): Target;",
                "const made = make();",
            ]
            .join("\n"),
        ),
    ]);

    let source = target("src/use.ts", 2, 2, "Source");
    let outcomes = run_scoped_ts_assignability(
        &snapshot,
        "head",
        None,
        &[
            TsAssignabilityCheck {
                key: "direct".to_string(),
                source: source.clone(),
                target: target("src/base.ts", 2, 2, "Target"),
            },
            TsAssignabilityCheck {
                key: "inherited".to_string(),
                source,
                target: target("src/use.ts", 3, 3, "Derived"),
            },
        ],
    );
    let receipts = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        None,
        &[TsReturnReceiptTarget {
            file: "src/use.ts".to_string(),
            line: 5,
            column: 14,
            end_line: None,
            end_column: None,
            kind: None,
        }],
    );
    for outcome in &outcomes {
        match outcome {
            TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
                assert_eq!(reason, "unresolved-import");
                assert!(detail.contains("uncaptured-pkg"), "got {detail}");
            }
            other => panic!("expected unresolved-import, got {other:?}"),
        }
    }
    match &receipts[0] {
        TsReturnReceiptOutcome::NotChecked { reason, detail } => {
            assert_eq!(reason, "unresolved-import");
            assert!(detail.contains("uncaptured-pkg"), "got {detail}");
        }
        other => panic!("expected unresolved-import, got {other:?}"),
    }
}

#[test]
fn unresolved_nested_property_and_keyof_block_proofs() {
    let snapshot = make_snapshot(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"target":"ES2022"}}"#,
        ),
        (
            "src/base.ts",
            &[
                "import type { Missing } from './unavailable';",
                "export interface Target extends Missing { id: string }",
            ]
            .join("\n"),
        ),
        (
            "src/ports.ts",
            &[
                "import type { Target } from './base';",
                "export interface Source { value: { id: string } }",
                "export interface Sink { value: Target }",
                "declare function make(): Sink;",
                "const made = make();",
            ]
            .join("\n"),
        ),
        (
            "src/direct.ts",
            &[
                "import type { Missing } from './unavailable';",
                "export interface KeySource { value: string }",
                "export interface KeySink { value: keyof Missing }",
                "export type KeyOf = keyof Missing;",
                "declare function makeKey(): KeySink;",
                "const madeKey = makeKey();",
            ]
            .join("\n"),
        ),
    ]);

    let outcomes = run_scoped_ts_assignability(
        &snapshot,
        "head",
        None,
        &[
            TsAssignabilityCheck {
                key: "nested-inherited".to_string(),
                source: target("src/ports.ts", 2, 2, "Source"),
                target: target("src/ports.ts", 3, 3, "Sink"),
            },
            TsAssignabilityCheck {
                key: "keyof-property".to_string(),
                source: target("src/direct.ts", 2, 2, "KeySource"),
                target: target("src/direct.ts", 3, 3, "KeySink"),
            },
            TsAssignabilityCheck {
                key: "keyof-alias".to_string(),
                source: target("src/direct.ts", 2, 2, "KeySource"),
                target: target("src/direct.ts", 4, 4, "KeyOf"),
            },
        ],
    );
    let receipts = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        None,
        &[
            TsReturnReceiptTarget {
                file: "src/ports.ts".to_string(),
                line: 5,
                column: 14,
                end_line: None,
                end_column: None,
                kind: None,
            },
            TsReturnReceiptTarget {
                file: "src/direct.ts".to_string(),
                line: 6,
                column: 17,
                end_line: None,
                end_column: None,
                kind: None,
            },
        ],
    );
    assert_eq!(outcomes.len(), 3);
    for outcome in &outcomes {
        match outcome {
            TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
                assert_eq!(reason, "unresolved-import");
                assert!(detail.contains("./unavailable"), "got {detail}");
            }
            other => panic!("expected unresolved-import, got {other:?}"),
        }
    }
    for r in &receipts {
        match r {
            TsReturnReceiptOutcome::NotChecked { reason, detail } => {
                assert_eq!(reason, "unresolved-import");
                assert!(detail.contains("./unavailable"), "got {detail}");
            }
            other => panic!("expected unresolved-import, got {other:?}"),
        }
    }
}

#[test]
fn reduced_keyof_inline_imports_block_only_affected_checks() {
    let file = "src/inline.ts";
    let snapshot = make_snapshot(&[
        ("tsconfig.json", "{}"),
        (
            "src/available.ts",
            "export interface Available { id: string }",
        ),
        (
            file,
            &[
                "import type { Noise } from './unrelated';",
                "export type Key = 'id';",
                "export type Broken = keyof import('./unavailable').Missing;",
                "export type Valid = keyof import('./available').Available;",
                "declare function bad(): keyof import('./unavailable').Missing;",
                "declare function good(): keyof import('./available').Available;",
                "const x = bad();",
                "const y = good();",
            ]
            .join("\n"),
        ),
    ]);
    let key = target(file, 2, 2, "Key");
    let broken = target(file, 3, 3, "Broken");
    let valid_t = target(file, 4, 4, "Valid");
    let outcomes = run_scoped_ts_assignability(
        &snapshot,
        "head",
        None,
        &[
            TsAssignabilityCheck {
                key: "forward".to_string(),
                source: key.clone(),
                target: broken.clone(),
            },
            TsAssignabilityCheck {
                key: "reverse".to_string(),
                source: broken,
                target: key.clone(),
            },
            TsAssignabilityCheck {
                key: "valid".to_string(),
                source: key,
                target: valid_t,
            },
        ],
    );
    let receipts = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        None,
        &[
            TsReturnReceiptTarget {
                file: file.to_string(),
                line: 7,
                column: 11,
                end_line: None,
                end_column: None,
                kind: None,
            },
            TsReturnReceiptTarget {
                file: file.to_string(),
                line: 8,
                column: 11,
                end_line: None,
                end_column: None,
                kind: None,
            },
        ],
    );
    for outcome in [&outcomes[0], &outcomes[1]] {
        match outcome {
            TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
                assert_eq!(reason, "unresolved-import");
                assert!(detail.contains("./unavailable"), "got {detail}");
                assert!(!detail.contains("unrelated"), "got {detail}");
            }
            other => panic!("expected unresolved-import, got {other:?}"),
        }
    }
    match &receipts[0] {
        TsReturnReceiptOutcome::NotChecked { reason, detail } => {
            assert_eq!(reason, "unresolved-import");
            assert!(detail.contains("./unavailable"), "got {detail}");
            assert!(!detail.contains("unrelated"), "got {detail}");
        }
        other => panic!("expected unresolved-import, got {other:?}"),
    }
    assert!(matches!(
        outcomes[2],
        TsAssignabilityOutcome::Assignable { .. }
    ));
    assert!(matches!(
        receipts[1],
        TsReturnReceiptOutcome::Received { .. }
    ));
}
