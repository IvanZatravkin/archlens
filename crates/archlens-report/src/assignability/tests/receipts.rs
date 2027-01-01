use super::super::assignment::{
    TsAssignabilityCheck, TsAssignabilityOutcome, TsReturnReceiptOutcome, TsReturnReceiptTarget,
    TsTypeTarget,
};
use super::super::scoped::{run_scoped_ts_assignability, run_scoped_ts_return_receipts};
use super::make_snapshot;

#[test]
fn return_receipts_cover_received_not_received_void_unresolved_import_and_no_tsconfig() {
    let snapshot = make_snapshot(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"target":"ES2022"}}"#,
        ),
        (
            "src/import-noise.ts",
            &[
                "import type { ComponentType } from 'react';",
                "import { observer } from 'mobx-react-lite';",
                "export function getPlain(): { x: number } { return { x: 1 }; }",
                "export type PoisonedResult = { value: ComponentType };",
                "declare const component: ComponentType;",
                "export function getPoisoned(): PoisonedResult { return { value: component }; }",
                "export function doSideEffect(): void {}",
                "const p = getPlain();",
                "const q = getPoisoned();",
                "getPlain();",
                "const v = doSideEffect();",
            ]
            .join("\n"),
        ),
    ]);

    let targets = vec![
        TsReturnReceiptTarget {
            file: "src/import-noise.ts".to_string(),
            line: 8,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        },
        TsReturnReceiptTarget {
            file: "src/import-noise.ts".to_string(),
            line: 9,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        },
        TsReturnReceiptTarget {
            file: "src/import-noise.ts".to_string(),
            line: 10,
            column: 1,
            end_line: None,
            end_column: None,
            kind: None,
        },
        TsReturnReceiptTarget {
            file: "src/import-noise.ts".to_string(),
            line: 11,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        },
    ];

    let outcomes = run_scoped_ts_return_receipts(&snapshot, "head", None, &targets);
    assert!(matches!(
        outcomes[0],
        TsReturnReceiptOutcome::Received { .. }
    ));
    match &outcomes[1] {
        TsReturnReceiptOutcome::NotChecked { reason, detail } => {
            assert_eq!(reason, "unresolved-import");
            assert!(detail.contains("react"), "got {detail}");
        }
        other => panic!("expected unresolved-import, got {other:?}"),
    }
    assert!(matches!(
        outcomes[2],
        TsReturnReceiptOutcome::NotReceived { .. }
    ));
    assert!(matches!(
        outcomes[3],
        TsReturnReceiptOutcome::VoidReturn { .. }
    ));

    let no_cfg = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        Some("missing.tsconfig.json"),
        &targets[..1],
    );
    assert_eq!(no_cfg.len(), 1);
    match &no_cfg[0] {
        TsReturnReceiptOutcome::NotChecked { reason, .. } => assert_eq!(reason, "no-tsconfig"),
        other => panic!("expected no-tsconfig, got {other:?}"),
    }
}

#[test]
fn nested_error_type_counts_as_unresolved_never_verified() {
    let cfg = r#"{"compilerOptions":{"strict":true,"target":"ES2022"}}"#;
    let check = |key: &str, src: &str| -> TsAssignabilityOutcome {
        let snapshot = make_snapshot(&[("tsconfig.json", cfg), ("src/a.ts", src)]);
        run_scoped_ts_assignability(
            &snapshot,
            "head",
            None,
            &[TsAssignabilityCheck {
                key: key.to_string(),
                source: TsTypeTarget {
                    file: "src/a.ts".to_string(),
                    line: 1,
                    end_line: 1,
                    name: "Source".to_string(),
                },
                target: TsTypeTarget {
                    file: "src/a.ts".to_string(),
                    line: 2,
                    end_line: 2,
                    name: "Target".to_string(),
                },
            }],
        )
        .into_iter()
        .next()
        .expect("outcome")
    };

    for (key, src) in [
        (
            "direct-missing",
            "export interface Source { value: NonExistentType; }\nexport interface Target { value: number; }\n",
        ),
        (
            "inferred-source-typeof",
            "export interface Source { value: typeof made; }\nexport interface Target { value: number; }\nconst made = missingFunction();\n",
        ),
        (
            "inferred-source-return",
            "export interface Source { value: ReturnType<typeof make>; }\nexport interface Target { value: number; }\nfunction make() { return missingFunction(); }\n",
        ),
        (
            "inferred-target-typeof",
            "export interface Source { value: number; }\nexport interface Target { value: typeof made; }\nconst made = missingFunction();\n",
        ),
    ] {
        match check(key, src) {
            TsAssignabilityOutcome::NotChecked { reason, .. } => {
                assert_eq!(reason, "unresolved-type", "{key}");
            }
            other => panic!("{key}: expected unresolved-type, got {other:?}"),
        }
    }

    match check(
        "plain-any-counter",
        "export interface Source { value: any; }\nexport interface Target { value: number; }\n",
    ) {
        TsAssignabilityOutcome::Assignable { .. } => {}
        other => panic!("plain-any-counter: expected assignable, got {other:?}"),
    }

    let snapshot = make_snapshot(&[
        ("tsconfig.json", cfg),
        (
            "src/a.ts",
            "export interface Source { value: NonExistentType; }\nexport interface Target { value: number; }\nexport function make(): Source { return { value: 1 as any }; }\nconst v = make();\n",
        ),
    ]);
    let receipts = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        None,
        &[TsReturnReceiptTarget {
            file: "src/a.ts".to_string(),
            line: 4,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        }],
    );
    match &receipts[0] {
        TsReturnReceiptOutcome::NotChecked { reason, .. } => {
            assert_eq!(reason, "unresolved-type");
        }
        other => panic!("expected unresolved-type, got {other:?}"),
    }

    let inferred_snapshot = make_snapshot(&[
        ("tsconfig.json", cfg),
        (
            "src/a.ts",
            "export function make() { return { value: missingFunction() }; }\nconst v = make();\n",
        ),
    ]);
    let inferred_receipts = run_scoped_ts_return_receipts(
        &inferred_snapshot,
        "head",
        None,
        &[TsReturnReceiptTarget {
            file: "src/a.ts".to_string(),
            line: 2,
            column: 11,
            end_line: None,
            end_column: None,
            kind: None,
        }],
    );
    match &inferred_receipts[0] {
        TsReturnReceiptOutcome::NotChecked { reason, .. } => {
            assert_eq!(reason, "unresolved-type");
        }
        other => panic!("inferred missing return expected unresolved-type, got {other:?}"),
    }
}

#[test]
fn broken_and_unsafe_tsconfig_return_compiler_unavailable() {
    let broken = make_snapshot(&[
        ("tsconfig.json", "{ invalid json"),
        (
            "src/a.ts",
            "export interface Sub { a: number; b: number; }\nexport interface Super { a: number; }\nexport function make(): number { return 1; }\nconst v = make();\n",
        ),
    ]);
    let pair = [TsAssignabilityCheck {
        key: "broken".to_string(),
        source: TsTypeTarget {
            file: "src/a.ts".to_string(),
            line: 1,
            end_line: 1,
            name: "Sub".to_string(),
        },
        target: TsTypeTarget {
            file: "src/a.ts".to_string(),
            line: 2,
            end_line: 2,
            name: "Super".to_string(),
        },
    }];
    let call = [TsReturnReceiptTarget {
        file: "src/a.ts".to_string(),
        line: 4,
        column: 11,
        end_line: None,
        end_column: None,
        kind: None,
    }];
    assert!(matches!(
        run_scoped_ts_assignability(&broken, "head", None, &pair)[0],
        TsAssignabilityOutcome::NotChecked { ref reason, .. } if reason == "compiler-unavailable"
    ));
    assert!(matches!(
        run_scoped_ts_return_receipts(&broken, "head", None, &call)[0],
        TsReturnReceiptOutcome::NotChecked { ref reason, .. } if reason == "compiler-unavailable"
    ));
    assert!(matches!(
        run_scoped_ts_assignability(&broken, "head", Some("../tsconfig.json"), &pair)[0],
        TsAssignabilityOutcome::NotChecked { ref reason, ref detail, .. }
            if reason == "compiler-unavailable" && detail.contains("Unsafe repository path")
    ));
    assert!(matches!(
        run_scoped_ts_return_receipts(&broken, "head", Some("../tsconfig.json"), &call)[0],
        TsReturnReceiptOutcome::NotChecked { ref reason, ref detail }
            if reason == "compiler-unavailable" && detail.contains("Unsafe repository path")
    ));
}

#[test]
fn return_receipts_reject_cast_awaited_void_and_leave_awaited_any_unchecked() {
    let cfg = r#"{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext","moduleResolution":"bundler"}}"#;
    let snapshot = make_snapshot(&[
        ("tsconfig.json", cfg),
        (
            "src/a.ts",
            concat!(
                "declare function pv(): Promise<void>;\n",
                "declare function pa(): Promise<any>;\n",
                "async function run() {\n",
                "  const a = await (pv() as unknown as Promise<number>);\n",
                "  const b = await pa();\n",
                "  return [a, b];\n",
                "}\n",
                "export { run };\n",
            ),
        ),
    ]);
    let receipts = run_scoped_ts_return_receipts(
        &snapshot,
        "head",
        None,
        &[
            TsReturnReceiptTarget {
                file: "src/a.ts".to_string(),
                line: 4,
                column: 20,
                end_line: None,
                end_column: None,
                kind: None,
            },
            TsReturnReceiptTarget {
                file: "src/a.ts".to_string(),
                line: 5,
                column: 19,
                end_line: None,
                end_column: None,
                kind: None,
            },
        ],
    );
    match &receipts[0] {
        TsReturnReceiptOutcome::VoidReturn { detail, .. } => {
            assert!(detail.contains("void"), "{detail}");
        }
        other => panic!("cast awaited Promise<void> must be VoidReturn, got {other:?}"),
    }
    match &receipts[1] {
        TsReturnReceiptOutcome::NotChecked { reason, detail } => {
            assert_eq!(reason, "unresolved-type");
            assert_eq!(detail, "TypeScript resolved call return type to any");
        }
        other => panic!("awaited Promise<any> must be NotChecked, got {other:?}"),
    }
}
