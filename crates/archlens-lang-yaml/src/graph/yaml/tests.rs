//! `testdata.json` holds what arch-engine 0.2.5 read from these documents.

use std::collections::BTreeMap;

use serde_json::Value;

use archlens_engine::graph::Engine;
use archlens_engine::graph::limits::snapshot_facts;
use archlens_engine::graph::unavailable::collect_output;
use archlens_types::EngineSnapshot;
use archlens_types::graph::ProviderOutput;

use super::YamlProvider;

#[test]
fn declarations_ranges_and_gaps_match_arch_engine() {
    let case: Value = serde_json::from_str(include_str!("testdata.json")).expect("recorded case");
    let files: BTreeMap<String, String> =
        serde_json::from_value(case["files"].clone()).expect("files");
    let snapshot = EngineSnapshot {
        label: "head".into(),
        revision: None,
        files,
        links: BTreeMap::new(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    };
    let outputs = vec![collect_output(&mut YamlProvider::new(), &snapshot)];
    let facts = snapshot_facts(&snapshot, &outputs);
    let engine = Engine::new(outputs, facts);
    let entities: Vec<Value> = engine
        .entities("module")
        .chain(engine.entities("declaration"))
        .map(|row| serde_json::to_value(row).expect("entity"))
        .collect();
    let relations: Vec<Value> = engine
        .relations(&["contains"])
        .map(|row| serde_json::to_value(row).expect("relation"))
        .collect();
    let limits: Vec<Value> = engine
        .read_limits(None)
        .map(|row| serde_json::to_value(row).expect("limit"))
        .collect();
    for (part, actual) in [
        ("entities", entities),
        ("relations", relations),
        ("limits", limits),
    ] {
        let expected = case[part].as_array().expect("rows");
        for (index, (a, e)) in actual.iter().zip(expected).enumerate() {
            assert_eq!(a, e, "{part}[{index}]");
        }
        assert_eq!(actual.len(), expected.len(), "{part} count");
    }
}

#[test]
fn before_m2_yaml_provider_discriminators() {
    let escaped = r#"&root !!map {&key !!str "a\u263A": &value !!str "b\n"}"#;
    let mut output = ProviderOutput::default();
    super::collect_file("case.yaml", escaped, &mut output);
    assert_eq!(output.entities[1].name.as_deref(), Some("a☺"));
    assert!(output.limits.is_empty());

    super::collect_file("case.yaml", "a: [1,, 2]\n", &mut output);
    assert_eq!(
        output.limits[0].detail,
        "did not find expected node content at line 1, column 7:\n\na: [1,, 2]\n      ^\n"
    );

    output = ProviderOutput::default();
    super::collect_file("case.yaml", escaped, &mut output);
    assert!(output.limits.is_empty());
    super::collect_file("case.yaml", "a: &x 1\nb: *x\n", &mut output);
    assert_eq!(
        output.limits[0].detail,
        "YAML alias at case.yaml is not expanded"
    );
    assert_eq!(
        output.limits[0].location.as_ref().expect("alias line").line,
        2
    );

    let hex = "0x100000000000000000000000000000000";
    let octal = format!("0o4{}", "0".repeat(42));
    output = ProviderOutput::default();
    super::collect_file("case.yaml", &format!("{hex}: a\n{octal}: b\n"), &mut output);
    assert_eq!(
        output.entities[1..]
            .iter()
            .map(|entity| entity.name.as_deref().unwrap())
            .collect::<Vec<_>>(),
        vec![hex, octal.as_str()]
    );

    for value in ['\u{1}', '\u{fffe}', '\u{ffff}'] {
        output = ProviderOutput::default();
        super::collect_file(
            "case.yaml",
            &format!("a: \"x{value}\u{e000}y\""),
            &mut output,
        );
        assert_eq!(
            output.limits[0].detail,
            format!(
                "control characters are not allowed at line 1, column 1:\n\na: \"x{value}\u{e000}y\"\n^\n"
            )
        );
    }
    output = ProviderOutput::default();
    super::collect_file("case.yaml", "a: \"\u{e000}\"", &mut output);
    assert!(output.limits.is_empty());

    output = ProviderOutput::default();
    super::collect_file("case.yaml", "{a: 1, b: 2,\u{2003}😀: 3, z: 4}", &mut output);
    assert_eq!(
        output.entities[1..]
            .iter()
            .map(|entity| entity.name.as_deref().unwrap())
            .collect::<Vec<_>>(),
        vec!["a", "b", "\u{2003}😀", "z"]
    );
    assert_eq!(output.entities[2].location.column, 8);
    assert_eq!(output.entities[4].location.column, 21);
}
