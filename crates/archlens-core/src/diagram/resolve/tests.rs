//! Each case file holds facts and what `dist` of `src/diagram/resolve.ts` makes of them.

use archlens_types::Snapshot;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::diagram::model::{DiagramConfig, DiagramsData, LinksSource};
use crate::model::{Analysis, ExecutionSnapshot};

use super::assembly::resolve_diagrams;

fn field<T: DeserializeOwned>(value: &Value, key: &str) -> T {
    serde_json::from_value(value[key].clone()).unwrap()
}

fn resolved(case: &Value, with_execution: bool) -> DiagramsData {
    let input = &case["input"];
    let analysis: Analysis = field(input, "analysis");
    let snapshot: Snapshot = field(input, "snapshot");
    let execution: ExecutionSnapshot = field(input, "execution");
    let config: DiagramConfig = field(input, "config");
    let local: Vec<LinksSource> = field(input, "local");
    let execution = with_execution.then_some(&execution);
    resolve_diagrams(&analysis, &snapshot, execution, &config, &local).unwrap()
}

#[test]
fn diagrams_are_resolved_as_typescript_resolves_them() {
    // Hand-written facts for the branches, and a compiled project's.
    for text in [
        include_str!("../resolve_case.json"),
        include_str!("../resolve_fixture_case.json"),
    ] {
        let case: Value = serde_json::from_str(text).unwrap();
        assert_eq!(
            serde_json::to_value(resolved(&case, true)).unwrap(),
            case["expected"]
        );
    }
}

#[test]
fn a_message_arrow_needs_execution_contexts() {
    let case: Value = serde_json::from_str(include_str!("../resolve_case.json")).unwrap();
    let without = resolved(&case, false);
    let arrow = without.diagrams[0].arrows.iter().find(|a| a.from == "W");
    assert_eq!(
        serde_json::to_value(arrow.unwrap()).unwrap(),
        case["withoutExecution"]
    );
}

#[test]
fn the_patterns_of_one_links_file_share_one_size_limit() {
    // Far inside the limit alone, so the sizes stay harmless should the sharing not hold.
    let large = format!("{{1..8}}{}", "!(a)".repeat(8));
    let resolved = |in_box: bool, in_scope: bool| {
        let case: Value = serde_json::from_str(include_str!("../resolve_case.json")).unwrap();
        let input = &case["input"];
        let analysis: Analysis = field(input, "analysis");
        let snapshot: Snapshot = field(input, "snapshot");
        let config: DiagramConfig = field(input, "config");
        let mut local: Vec<LinksSource> = field(input, "local");
        if in_box {
            let claim = "A: { files: [src/a/**";
            assert!(local[0].text.contains(claim));
            local[0].text = local[0].text.replace(claim, &format!("{claim}, '{large}'"));
        }
        if in_scope {
            let scope = "moduleScope: ['src/**'";
            assert!(local[0].text.contains(scope));
            local[0].text = local[0].text.replace(scope, &format!("{scope}, '{large}'"));
        }
        resolve_diagrams(&analysis, &snapshot, None, &config, &local).map(drop)
    };
    assert_eq!(resolved(true, false), Ok(()));
    assert_eq!(resolved(false, true), Ok(()));
    let case: Value = serde_json::from_str(include_str!("../resolve_case.json")).unwrap();
    let local: Vec<LinksSource> = field(&case["input"], "local");
    assert_eq!(
        resolved(true, true),
        Err(format!(
            "Links file {}: the patterns of its boxes and moduleScope together expand to more \
             than 10000 parts (reached at {large}); use fewer !(…) groups in one path segment",
            local[0].path
        ))
    );
}
