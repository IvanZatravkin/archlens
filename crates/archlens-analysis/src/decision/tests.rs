use archlens_engine::to_engine_snapshot;
use archlens_lang_ts::{collect_typescript_evidence_compact, to_ts_program_input};
use archlens_tsrs::TsProgram;
use archlens_types::{Config, Snapshot};

use crate::extension_normaliser::{
    DecisionDomain, EntityFileIndex, EntityRef, ExtensionNormaliser, NormalisedParts,
};

use super::extract::extract_decisions;

/// Expected values from `src/decision/extract.ts`, whose functions are a `Map`: the order
/// found, and a name declared twice keeps its first place with its last body.
#[test]
fn functions_come_in_the_order_of_a_javascript_map() {
    let source = "export function zeta(x: boolean) { return x; }\n\
             export function Alpha() {}\n\
             export function zeta(y: number, z: number) { return y; }\n";
    let snapshot = Snapshot {
        files: [("a.ts".into(), source.into())].into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let decisions = program.with_session(|session| {
        let evidence =
            collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                .unwrap()
                .evidence;
        extract_decisions(session, &evidence)
    });
    let found: Vec<(&str, Vec<&str>)> = decisions
        .functions
        .iter()
        .map(|(id, function)| {
            let inputs = function.inputs.iter().map(|input| input.name.as_str());
            (id.as_str(), inputs.collect())
        })
        .collect();
    assert_eq!(
        found,
        [
            ("a.ts#function:zeta", vec!["y", "z"]),
            ("a.ts#function:Alpha", vec![]),
        ]
    );
}

/// Expected keys from TypeScript's `fields`, a plain object.
#[test]
fn object_fields_list_integer_keys_first() {
    let source = "export function g(v: unknown) { return v; }\n\
             export function f(a: number) { g({ b: a, 18: 1, a, 1: 2, '01': 3 }); }\n";
    let snapshot = Snapshot {
        files: [("a.ts".into(), source.into())].into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let decisions = program.with_session(|session| {
        let evidence =
            collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                .unwrap()
                .evidence;
        extract_decisions(session, &evidence)
    });
    let keys: Vec<&str> = decisions
        .calls
        .iter()
        .flat_map(|call| &call.args)
        .filter_map(|arg| arg.fields.as_ref())
        .flat_map(|fields| fields.keys().map(String::as_str))
        .collect();
    assert_eq!(keys, ["1", "18", "b", "a", "01"]);
}

#[test]
fn ast_tokens_handle_comments_bom_await_using_and_decorated_rest() {
    let source = "export function bin(a: number) { if (a // c\r=== 1) return true; return false; }\n\
             export function opt(o?: { b: number }) { if (o\u{feff}?.b) return true; return false; }\n\
             export async function au(g: () => AsyncDisposable) { await /* c */ using r = g(); return r; }\n\
             function dec(_t: any, _k: any, _i: any) {}\n\
             export class C { m(@dec ...args: number[]) { return args.length; } }\n";
    let snapshot = Snapshot {
        files: [("a.ts".into(), source.into())].into(),
        ..Default::default()
    };
    let engine = to_engine_snapshot(&snapshot, &Config::default());
    let program = TsProgram::open(&to_ts_program_input(&engine, None, true)).unwrap();
    let decisions = program.with_session(|session| {
        let evidence =
            collect_typescript_evidence_compact(session, &engine, Vec::new(), None, Vec::new())
                .unwrap()
                .evidence;
        extract_decisions(session, &evidence)
    });
    assert!(
        decisions
            .functions
            .values()
            .flat_map(|f| &f.gates)
            .any(|g| g.condition.op.as_deref() == Some("===")),
        "binary === after // comment and CR should be preserved"
    );
    assert!(
        decisions
            .functions
            .values()
            .flat_map(|f| &f.gates)
            .any(|g| g.condition.optional_access == Some(true)),
        "optional chain after U+FEFF should be recognized"
    );
    assert!(
        decisions
            .functions
            .values()
            .flat_map(|f| &f.operations)
            .any(|op| op
                .display_text
                .as_deref()
                .is_some_and(|t| t.starts_with("await using "))),
        "await /* c */ using should keep await using keyword"
    );
    assert!(
        decisions
            .functions
            .values()
            .flat_map(|f| &f.inputs)
            .any(|i| i.name == "args" && i.rest),
        "decorated rest parameter should keep rest: true"
    );
}

fn before_m1_entity(
    id: &str,
    subkind: Option<&str>,
    name: Option<&str>,
    qualified_name: Option<&str>,
    line: u32,
) -> archlens_types::ts_types::EngineEntity {
    use archlens_types::ts_types::{EngineEntity, EngineLocation};
    let kind = match subkind {
        None => "module",
        Some("class" | "function") => "declaration",
        Some(_) => "member",
    };
    EngineEntity {
        id: id.into(),
        kind: kind.into(),
        subkind: subkind.map(ToString::to_string),
        provider: "typescript".into(),
        name: name.map(ToString::to_string),
        qualified_name: qualified_name.map(ToString::to_string),
        exported: None,
        location: EngineLocation {
            file: "a.ts".into(),
            line,
            column: 1,
            end_line: Some(line),
            end_column: Some(2),
        },
        certainty: "syntax".into(),
        text: None,
        attrs: None,
    }
}

fn before_m1_location(line: u32) -> archlens_core::model::Location {
    archlens_core::model::Location {
        file: "a.ts".into(),
        line,
        end_line: line,
        column: 1,
        end_column: Some(2),
        start: None,
        end: None,
    }
}

fn before_m1_contains(from: &str, to: &str) -> archlens_types::ts_types::EngineRelation {
    use archlens_types::ts_types::{EngineLocation, EngineRelation};
    EngineRelation {
        kind: "contains".into(),
        from: from.into(),
        to: Some(to.into()),
        to_text: None,
        external: None,
        site: None,
        provider: "typescript".into(),
        location: EngineLocation {
            file: "a.ts".into(),
            line: 1,
            column: 1,
            end_line: Some(1),
            end_column: Some(2),
        },
        certainty: "syntax".into(),
        resolved: true,
        attrs: None,
    }
}

#[test]
fn before_m1_decision_index_keeps_owner_tie_duplicate_and_namespace_cases() {
    let entities = [
        before_m1_entity("module", None, None, None, 1),
        before_m1_entity("owner", Some("class"), Some("Owner"), Some("Owner"), 2),
        before_m1_entity(
            "stored-run",
            Some("method"),
            Some("run"),
            Some("Owner.run"),
            3,
        ),
        before_m1_entity("stored-run", Some("method"), None, Some("Owner.run"), 3),
        before_m1_entity(
            "later-run",
            Some("method"),
            Some("run"),
            Some("Owner.run"),
            4,
        ),
        before_m1_entity(
            "property-run",
            Some("property"),
            Some("run"),
            Some("Owner.run"),
            5,
        ),
        before_m1_entity(
            "other-owner",
            Some("class"),
            Some("Other"),
            Some("Other"),
            6,
        ),
        before_m1_entity("other-run", Some("method"), Some("run"), None, 7),
        before_m1_entity("module-run", Some("method"), Some("run"), None, 8),
        before_m1_entity(
            "nameless-prefix",
            Some("method"),
            None,
            Some("Orphan.go"),
            9,
        ),
    ];
    let relations = [
        before_m1_contains("owner", "stored-run"),
        before_m1_contains("owner", "later-run"),
        before_m1_contains("owner", "property-run"),
        before_m1_contains("other-owner", "other-run"),
        before_m1_contains("module", "module-run"),
    ];
    let index = EntityFileIndex::<DecisionDomain>::new(&entities, &relations);

    assert_eq!(index.declaration_for("a.ts#file", None), None);
    assert_eq!(
        index
            .declaration_for("a.ts#method:Owner.run", Some(&before_m1_location(3)))
            .map(|item| item.name.as_deref()),
        Some(Some("run"))
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:Owner.run", Some(&before_m1_location(4)))
            .map(|item| item.id.as_str()),
        Some("later-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#property:Owner.run", None)
            .map(|item| item.id.as_str()),
        Some("property-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:Other.run", None)
            .map(|item| item.id.as_str()),
        Some("other-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:<class@1:0>.run", None)
            .map(|item| item.id.as_str()),
        Some("module-run")
    );
    assert_eq!(
        index
            .declaration_for("a.ts#method:Orphan.go", None)
            .map(|item| item.id.as_str()),
        Some("nameless-prefix")
    );
    assert_eq!(
        ExtensionNormaliser::<DecisionDomain>::extension_id("context", "same"),
        "typescript:extension:archlens.decision.context:same"
    );
}

#[test]
fn before_m1_decision_missing_target_registers_its_declaration_in_scope() {
    let mut target_entity =
        before_m1_entity("stored-target", Some("function"), Some("lost"), None, 9);
    target_entity.location.file = "b.ts".into();
    let target = [target_entity];
    let index = EntityFileIndex::<DecisionDomain>::new(&target, &[]);
    let from = EntityRef {
        id: "source".into(),
        subkind: "archlens.decision.call".into(),
    };
    let location = before_m1_location(5);
    let mut normaliser = ExtensionNormaliser::<DecisionDomain>::new();
    super::relations::link(
        &mut normaliser,
        &index,
        super::relations::LinkSpec {
            from: &from,
            to: None,
            role: "calls",
            location: &location,
            certainty: "syntax",
            extra_attrs: None,
            missing_target_id: Some("b.ts#function:lost"),
        },
    );
    let NormalisedParts {
        entities,
        relations,
        limits,
        limit_scopes: scopes,
    } = normaliser.finish();

    assert!(entities.is_empty());
    assert!(relations.is_empty());
    assert_eq!(limits.len(), 1);
    assert_eq!(
        limits[0].detail,
        "Decision calls target is not registered for this captured snapshot."
    );
    assert_eq!(
        limits[0].location,
        Some(archlens_types::ts_types::EngineLocation {
            file: "a.ts".into(),
            line: 5,
            column: 1,
            end_line: None,
            end_column: None,
        })
    );
    let scope: serde_json::Value = serde_json::from_str(scopes[0].as_deref().unwrap()).unwrap();
    assert_eq!(
        scope,
        serde_json::json!({
            "families": ["extension:archlens.decision.call", "relation:extension-link"],
            "paths": ["a.ts", "b.ts"],
            "subjects": ["source", "stored-target"]
        })
    );
}
