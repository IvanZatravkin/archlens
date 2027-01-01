use std::collections::{BTreeMap, HashMap};

use archlens_engine::to_engine_snapshot;
use archlens_types::snapshot::{Config, EngineSnapshot, Snapshot};

use super::assignment::{TsAssignabilityCheck, TsAssignabilityOutcome, TsTypeTarget};
use super::scoped::run_scoped_ts_assignability;

fn make_snapshot(entries: &[(&str, &str)]) -> EngineSnapshot {
    let files: BTreeMap<String, String> = entries
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    let snap = Snapshot {
        label: "Head".to_string(),
        files,
        scope: "test".to_string(),
        ..Snapshot::default()
    };
    to_engine_snapshot(&snap, &Config::default())
}

fn target(file: &str, line: u32, end_line: u32, name: &str) -> TsTypeTarget {
    TsTypeTarget {
        file: file.to_string(),
        line,
        end_line,
        name: name.to_string(),
    }
}

mod receipts;
mod uncertainty;

#[test]
fn assignability_verifies_subtype_rejects_reverse_and_guards_any_and_uncaptured_imports() {
    let snapshot = subtype_snapshot();
    let (checks, sub_t, super_t) = subtype_checks();
    let outcomes = run_scoped_ts_assignability(&snapshot, "head", None, &checks);

    assert_subtype_outcomes(&outcomes);

    let missing_cfg = run_scoped_ts_assignability(
        &snapshot,
        "head",
        Some("missing.tsconfig.json"),
        &[TsAssignabilityCheck {
            key: "no-cfg".to_string(),
            source: sub_t,
            target: super_t,
        }],
    );
    assert_eq!(missing_cfg.len(), 1);
    match &missing_cfg[0] {
        TsAssignabilityOutcome::NotChecked { reason, .. } => assert_eq!(reason, "no-tsconfig"),
        other => panic!("expected no-tsconfig, got {other:?}"),
    }
}

fn subtype_snapshot() -> EngineSnapshot {
    make_snapshot(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"target":"ES2022"}}"#,
        ),
        (
            "src/types.ts",
            &[
                "export interface SuperPayload {",
                "    id: string;",
                "}",
                "export interface SubPayload extends SuperPayload {",
                "    extra: number;",
                "}",
                "export type UntypedPayload = any;",
                "",
            ]
            .join("\n"),
        ),
        (
            "src/uncaptured.ts",
            &[
                "import type { MissingDep } from 'uncaptured-pkg';",
                "export interface WithMissingDep {",
                "    id: string;",
                "    ext: MissingDep;",
                "}",
                "export interface ExpectsStrictExt {",
                "    id: string;",
                "    ext: number;",
                "}",
                "",
            ]
            .join("\n"),
        ),
        (
            "src/import-noise.ts",
            &[
                "import type { ComponentType } from 'react';",
                "import { observer } from 'mobx-react-lite';",
                "export type PlainSource = { x: number };",
                "export type PlainTarget = { x: number; y?: number };",
                "export type PoisonedSource = { value: ComponentType };",
                "export type StrictTarget = { value: number };",
                "export type PrimitiveSource = {",
                "    n: number; s: string; b: boolean; bi: bigint; sym: symbol;",
                "    u: undefined; nu: null; v: void; nev: never;",
                "    o: Object; boxedNumber: Number; boxedString: String;",
                "};",
                "export type PrimitiveTarget = {",
                "    n: number; s: string; b: boolean; bi: bigint; sym: symbol;",
                "    u: undefined; nu: null; v: void; nev: never;",
                "    o: Object; boxedNumber: Number; boxedString: String;",
                "};",
                "export type PoisonedPromise = Promise<ComponentType>;",
                "export type StrictPromise = Promise<number>;",
                "export type PoisonedCallback = { value: (arg: number) => ComponentType };",
                "export type StrictCallback = { value: (arg: number) => number };",
                "",
            ]
            .join("\n"),
        ),
    ])
}

fn subtype_checks() -> ([TsAssignabilityCheck; 9], TsTypeTarget, TsTypeTarget) {
    let super_t = target("src/types.ts", 1, 3, "SuperPayload");
    let sub_t = target("src/types.ts", 4, 6, "SubPayload");
    let any_t = target("src/types.ts", 7, 7, "UntypedPayload");
    let missing_dep_t = target("src/uncaptured.ts", 2, 5, "WithMissingDep");
    let strict_ext_t = target("src/uncaptured.ts", 6, 9, "ExpectsStrictExt");
    let plain_src = target("src/import-noise.ts", 3, 3, "PlainSource");
    let plain_tgt = target("src/import-noise.ts", 4, 4, "PlainTarget");
    let poisoned_src = target("src/import-noise.ts", 5, 5, "PoisonedSource");
    let strict_tgt = target("src/import-noise.ts", 6, 6, "StrictTarget");
    let prim_src = target("src/import-noise.ts", 7, 11, "PrimitiveSource");
    let prim_tgt = target("src/import-noise.ts", 12, 16, "PrimitiveTarget");
    let poisoned_promise = target("src/import-noise.ts", 17, 17, "PoisonedPromise");
    let strict_promise = target("src/import-noise.ts", 18, 18, "StrictPromise");
    let poisoned_cb = target("src/import-noise.ts", 19, 19, "PoisonedCallback");
    let strict_cb = target("src/import-noise.ts", 20, 20, "StrictCallback");

    let checks = [
        TsAssignabilityCheck {
            key: "sub-to-super".to_string(),
            source: sub_t.clone(),
            target: super_t.clone(),
        },
        TsAssignabilityCheck {
            key: "super-to-sub".to_string(),
            source: super_t.clone(),
            target: sub_t.clone(),
        },
        TsAssignabilityCheck {
            key: "any-to-super".to_string(),
            source: any_t,
            target: super_t.clone(),
        },
        TsAssignabilityCheck {
            key: "uncaptured-import".to_string(),
            source: missing_dep_t,
            target: strict_ext_t,
        },
        TsAssignabilityCheck {
            key: "plain-with-unresolved-imports".to_string(),
            source: plain_src,
            target: plain_tgt,
        },
        TsAssignabilityCheck {
            key: "poisoned-import-property".to_string(),
            source: poisoned_src,
            target: strict_tgt,
        },
        TsAssignabilityCheck {
            key: "primitives-and-built-ins-with-unresolved-imports".to_string(),
            source: prim_src,
            target: prim_tgt,
        },
        TsAssignabilityCheck {
            key: "poisoned-type-argument".to_string(),
            source: poisoned_promise,
            target: strict_promise,
        },
        TsAssignabilityCheck {
            key: "poisoned-function-signature".to_string(),
            source: poisoned_cb,
            target: strict_cb,
        },
    ];
    (checks, sub_t, super_t)
}

fn assert_subtype_outcomes(outcomes: &[TsAssignabilityOutcome]) {
    fn key_of(o: &TsAssignabilityOutcome) -> &str {
        match o {
            TsAssignabilityOutcome::Assignable { key, .. }
            | TsAssignabilityOutcome::NotAssignable { key, .. }
            | TsAssignabilityOutcome::NotChecked { key, .. } => key.as_str(),
        }
    }
    let by_key: HashMap<&str, &TsAssignabilityOutcome> =
        outcomes.iter().map(|o| (key_of(o), o)).collect();

    assert_eq!(
        by_key["sub-to-super"],
        &TsAssignabilityOutcome::Assignable {
            key: "sub-to-super".to_string(),
            source_type: "SubPayload".to_string(),
            target_type: "SuperPayload".to_string(),
            identical: false,
        }
    );
    assert_eq!(
        by_key["super-to-sub"],
        &TsAssignabilityOutcome::NotAssignable {
            key: "super-to-sub".to_string(),
            source_type: "SuperPayload".to_string(),
            target_type: "SubPayload".to_string(),
            identical: false,
        }
    );
    match by_key["any-to-super"] {
        TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
            assert_eq!(reason, "unresolved-type");
            assert!(detail.contains("UntypedPayload"), "got {detail}");
        }
        other => panic!("expected not-checked, got {other:?}"),
    }
    match by_key["uncaptured-import"] {
        TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
            assert_eq!(reason, "unresolved-import");
            assert!(detail.contains("uncaptured-pkg"), "got {detail}");
        }
        other => panic!("expected not-checked, got {other:?}"),
    }
    assert_eq!(
        by_key["plain-with-unresolved-imports"],
        &TsAssignabilityOutcome::Assignable {
            key: "plain-with-unresolved-imports".to_string(),
            source_type: "PlainSource".to_string(),
            target_type: "PlainTarget".to_string(),
            identical: false,
        }
    );
    match by_key["poisoned-import-property"] {
        TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
            assert_eq!(reason, "unresolved-import");
            assert!(detail.contains("react"), "got {detail}");
        }
        other => panic!("expected not-checked, got {other:?}"),
    }
    assert_eq!(
        by_key["primitives-and-built-ins-with-unresolved-imports"],
        &TsAssignabilityOutcome::Assignable {
            key: "primitives-and-built-ins-with-unresolved-imports".to_string(),
            source_type: "PrimitiveSource".to_string(),
            target_type: "PrimitiveTarget".to_string(),
            identical: false,
        }
    );
    for key in ["poisoned-type-argument", "poisoned-function-signature"] {
        match by_key[key] {
            TsAssignabilityOutcome::NotChecked { reason, detail, .. } => {
                assert_eq!(reason, "unresolved-import", "{key}");
                assert!(detail.contains("react"), "{key}: {detail}");
            }
            other => panic!("{key}: expected not-checked, got {other:?}"),
        }
    }
}
