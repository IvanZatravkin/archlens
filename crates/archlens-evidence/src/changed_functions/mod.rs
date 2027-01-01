//! Head functions intersecting added lines or enclosing a pure deletion.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use archlens_types::EngineEntity;
use archlens_types::graph::ProviderOutput;
use archlens_types::graph::attach::{Family, JoinKey};
use archlens_types::languages::language_for_path;
use serde_json::json;

use super::{Capture, ChangedFile, Source, function_entity, gap, last_line};

const CHANGED: Family = Family {
    provider: "changed-functions",
    kind: "changed-function",
    key: JoinKey::EntityId,
    link_roles: &[],
};

pub(super) const NEEDS: super::Needs = super::Needs {
    history: false,
    changes: true,
    measurements: false,
    code: true,
    on_request: true,
};

pub(super) const SOURCE: Source = Source {
    families: &[CHANGED],
    collect,
};

fn measure(
    output: &mut ProviderOutput,
    change: &ChangedFile,
    lines: usize,
    functions: &[&EngineEntity],
) {
    let path = change.path.as_str();
    let added: BTreeSet<_> = change.added.iter().copied().collect();
    let mut owners: BTreeMap<_, usize> = change.deletion_points.iter().map(|&n| (n, 0)).collect();
    let mut touched = Vec::new();
    for &entity in functions {
        let first = entity.location.line;
        let Some(last) = last_line(&entity.location).filter(|&n| n as usize <= lines) else {
            gap(
                output,
                SOURCE.families,
                None,
                Some(&entity.id),
                format!("No reliable head span for {}.", entity.id),
            );
            continue;
        };
        let additions = added.range(first..=last).count();
        // A deletion after n needs both n and n + 1 inside the function.
        if additions == 0 && owners.range(first..last).next().is_none() {
            continue;
        }
        if entity.subkind.as_deref() == Some("member") {
            gap(
                output,
                SOURCE.families,
                None,
                Some(&entity.id),
                format!("Cannot verify whether {} is callable.", entity.id),
            );
            continue;
        }
        for (_, count) in owners.range_mut(first..last) {
            *count += 1;
        }
        touched.push((entity, additions, first..last));
    }
    for (entity, additions, interior) in touched {
        let mut deletions = 0_usize;
        let mut ambiguous = false;
        for (_, &count) in owners.range(interior) {
            if count == 1 {
                deletions += 1;
            } else {
                ambiguous = true;
            }
        }
        if additions == 0 && deletions == 0 {
            continue;
        }
        let mut attrs = json!({"joinKey": entity.id, "addedLines": additions});
        if !ambiguous {
            attrs["deletionPoints"] = json!(deletions);
        }
        output.entities.push(EngineEntity {
            id: format!("{}:{}", CHANGED.provider, entity.id),
            provider: CHANGED.provider.into(),
            kind: "extension".into(),
            subkind: Some(CHANGED.kind.into()),
            name: entity.name.clone(),
            qualified_name: entity.qualified_name.clone(),
            exported: None,
            location: entity.location.clone(),
            certainty: "syntax".into(),
            text: None,
            attrs: Some(attrs),
        });
    }
    for (n, count) in owners {
        if count != 1 {
            gap(
                output,
                SOURCE.families,
                Some(path),
                None,
                format!("Deletion after line {n} in {path} has no unique enclosing function."),
            );
        }
    }
}

fn collect(capture: &Capture<'_>) -> Result<Option<ProviderOutput>, String> {
    let Some(changes) = capture.inputs.changed else {
        return Ok(None);
    };
    let mut output = ProviderOutput {
        provider: CHANGED.provider.into(),
        collected: [CHANGED.kind.into()].into(),
        ..ProviderOutput::default()
    };
    let mut by_file: HashMap<_, Vec<_>> = HashMap::new();
    for entity in capture.code.iter().flat_map(|p| &p.entities) {
        let functions = by_file.entry(entity.location.file.as_str()).or_default();
        if function_entity(entity)
            || (entity.kind == "member" && entity.subkind.as_deref() == Some("member"))
        {
            functions.push(entity);
        }
    }
    for change in changes {
        let path = change.path.as_str();
        let Some(text) = capture.head.files.get(path) else {
            gap(
                &mut output,
                SOURCE.families,
                None,
                None,
                format!("Head text for {path} was not captured."),
            );
            continue;
        };
        if change.coarse {
            gap(
                &mut output,
                SOURCE.families,
                Some(path),
                None,
                format!("No precise line diff for {path}."),
            );
            continue;
        }
        if change.added.is_empty() && change.deletion_points.is_empty() {
            continue;
        }
        let lines = text.lines().count();
        if change.added.iter().any(|&n| n == 0 || n as usize > lines)
            || change.deletion_points.iter().any(|&n| n as usize > lines)
        {
            gap(
                &mut output,
                SOURCE.families,
                Some(path),
                None,
                format!("Diff positions do not match the captured head of {path}."),
            );
            continue;
        }
        if let Some(functions) = by_file.get(path) {
            measure(&mut output, change, lines, functions);
        } else if language_for_path(path).is_some() {
            gap(
                &mut output,
                SOURCE.families,
                Some(path),
                None,
                format!("No code analysis for {path}."),
            );
        }
    }
    Ok(Some(output))
}

#[test]
fn query_counts_head_changes_and_keeps_uncertain_boundaries_out_of_neighbours() {
    use archlens_engine::to_engine_snapshot;
    use archlens_lang_syntax::tree_sitter::TreeSitterProvider;
    use archlens_query::EngineQuery;
    use archlens_types::Snapshot;
    use archlens_types::graph::Provider;
    use archlens_types::languages::TreeSitterLanguage;

    let snapshot = Snapshot {
        files: [
            ("a.py".into(), "def hot():\n    return 2\ndef untouched():\n    return 3\nclass C:\n    def run(self):\n        pass\n".into()),
            ("new.py".into(), "def fresh():\n    pass\n".into()),
            ("nested.py".into(), "def outer():\n    def inner():\n        pass\n    return inner\n".into()),
            ("coarse.py".into(), "def unknown(): pass\n".into()),
            ("stale.py".into(), "def stale(): pass\n".into()),
            ("class.ts".into(), "class C { x = 1 }".into()),
        ].into(),
        ..Snapshot::default()
    };
    let head = to_engine_snapshot(&snapshot, &Default::default());
    let python = TreeSitterProvider::new(TreeSitterLanguage::Python)
        .collect(&head)
        .unwrap();
    let typescript = ProviderOutput {
        provider: "typescript".into(),
        entities: vec![serde_json::from_value(json!({
            "id": "ts:C.x", "provider": "typescript", "kind": "member", "subkind": "member",
            "location": {"file": "class.ts", "line": 1, "column": 11, "endLine": 1, "endColumn": 16},
            "certainty": "syntax"
        })).unwrap()],
        collected: ["member".into()].into(),
        ..ProviderOutput::default()
    };
    let code = [python, typescript];
    let change = |path: &str, added, deletion_points, coarse| ChangedFile {
        path: path.into(),
        added,
        deletion_points,
        coarse,
    };
    let changes = [
        change("a.py", vec![1], vec![2, 4, 6], false),
        change("new.py", vec![1, 2], vec![], false),
        change("nested.py", vec![4], vec![2], false),
        change("coarse.py", vec![1], vec![], true),
        change("stale.py", vec![1, 2], vec![], false),
        change("missing.py", vec![1], vec![], false),
        change("class.ts", vec![1], vec![], false),
    ];
    let mut capture = Capture {
        head: &head,
        code: &code,
        inputs: super::Inputs {
            history: None,
            measured: None,
            runtime: None,
            changed: None,
            extra: None,
        },
    };
    assert!((SOURCE.collect)(&capture).unwrap().is_none());
    capture.inputs.changed = Some(&changes);
    let output = (SOURCE.collect)(&capture).unwrap().unwrap();
    let mut outputs = Vec::from(code);
    outputs.push(output);
    let engine = super::engine(&head, outputs);
    let result = engine
        .query_all(&json!([["extensions", {"kind": "changed-function"}]]))
        .unwrap();
    assert_eq!(result.items.len(), 4);
    for (name, lines, points) in [
        ("hot", 1, Some(0)),
        ("run", 0, Some(1)),
        ("fresh", 2, Some(0)),
        ("outer", 1, None),
    ] {
        let row = result
            .items
            .iter()
            .find(|e| e.name.as_deref() == Some(name))
            .unwrap();
        let attrs = row.attrs.as_ref().unwrap();
        assert_eq!(attrs["addedLines"], lines);
        assert_eq!(
            attrs.get("deletionPoints"),
            points.map(|n| json!(n)).as_ref()
        );
        let original = engine.entity(attrs["joinKey"].as_str().unwrap()).unwrap();
        assert_eq!(original.name, row.name);
        assert_eq!(original.location, row.location);
    }
    for detail in [
        "line 2 in a.py",
        "line 4 in a.py",
        "line 2 in nested.py",
        "coarse.py",
        "stale.py",
        "missing.py",
        "ts:C.x",
    ] {
        assert!(
            result
                .limits
                .iter()
                .any(|l| l.provider == CHANGED.provider && l.detail.contains(detail)),
            "Missing gap for {detail}"
        );
    }
}
