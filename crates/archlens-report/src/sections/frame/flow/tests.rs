//! `cases.json` holds what `dist/report/frame.js` of the TypeScript command gives for each case.

use std::collections::{BTreeMap, BTreeSet};

use archlens_core::ReviewViewsData;
use archlens_core::connectors::model::GpuFrameScenario;
use archlens_report_model::model::format_scenario_summary;
use archlens_types::graph::{ProviderOutput, SnapshotFacts, WgslFacts, WgslFileFact, WgslIrOnly};
use archlens_types::snapshot::EngineSnapshot;
use serde_json::json;

use super::*;
use crate::facts::report_facts;
use crate::wgsl_compose::composed_wgsl_provider;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::model::{CodeSnippet, ExploreItem};

/// Records what the check calls back, and resolves `{ at, file, line, end }` as written.
#[derive(Default)]
struct Host {
    log: Vec<String>,
}

impl CheckHost for Host {
    fn fail(&mut self, what: &str, message: &str) {
        self.log.push(format!("fail {what}: {message}"));
    }

    fn warn(&mut self, what: &str, message: &str) {
        self.log.push(format!("warn {what}: {message}"));
    }

    fn pass(&mut self, what: &str, message: &str) {
        self.log.push(format!("pass {what}: {message}"));
    }

    fn fault(&mut self, what: &str, message: &str) {
        self.log.push(format!("fault {what}: {message}"));
    }

    fn caption_refs(&mut self, text: Option<&Raw>, side: FlowSide, what: &str) {
        let line = format!("refs {} {what}: {}", side_name(side), js_string(text));
        self.log.push(line);
    }

    fn resolve_anchor(&mut self, anchor: Option<&Raw>, what: &str) -> Option<ResolvedAnchor> {
        self.log.push(format!("resolve {what}"));
        let map = anchor?.as_map()?;
        let line = |key| map.get(key).and_then(Raw::as_num).map(|line| line as u32);
        Some(ResolvedAnchor {
            side: match map.get("at").and_then(Raw::as_str) {
                Some("base") => FlowSide::Base,
                _ => FlowSide::Head,
            },
            file: map.get("file")?.as_str()?.into(),
            line: line("line")?,
            end_line: line("end").or_else(|| line("line"))?,
            symbol: None,
            quote: None,
        })
    }
}

struct Snippets;

impl SnippetSource for Snippets {
    fn snippet(
        &mut self,
        side: FlowSide,
        file: &str,
        line: u32,
        end_line: u32,
        _focus: Option<(u32, u32)>,
        quote: Option<&str>,
    ) -> CodeSnippet {
        CodeSnippet {
            side,
            file: file.into(),
            line,
            end_line,
            rows: Vec::new(),
            quote: quote.map(str::to_string),
            diff_file: None,
            limit: None,
        }
    }

    fn explore(&mut self, _anchors: &[ResolvedAnchor]) -> Vec<ExploreItem> {
        Vec::new()
    }
}

fn head_engine(data: &ReviewViewsData) -> Rc<Engine> {
    let snapshot = EngineSnapshot {
        label: "head".into(),
        revision: None,
        files: data
            .review
            .sources
            .head
            .iter()
            .map(|(path, text)| (path.clone(), text.clone()))
            .collect(),
        links: BTreeMap::new(),
        directories: Vec::new(),
        uncaptured: Vec::new(),
        inventory: Vec::new(),
        fingerprint: String::new(),
    };
    let output = composed_wgsl_provider(None)
        .collect(&snapshot)
        .expect("shaders collect");
    Rc::new(Engine::new(vec![output], SnapshotFacts::default()))
}

#[test]
fn findings_and_resolved_frames_are_those_of_typescript() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("cases.json")).expect("cases");
    assert!(cases.len() >= 7);
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let data: ReviewViewsData = serde_json::from_value(case["data"].clone()).expect("a bundle");
        let document =
            parse_report_file(case["yaml"].as_str().expect("yaml")).expect("a report file");
        let spec = document.root.get("frame").expect("a frame");
        let facts = report_facts(&data);
        let mut host = Host::default();
        let mut covered = BTreeSet::new();
        let engine = |_: FlowSide| Some(head_engine(&data));
        let options = FrameCheckOptions {
            get_engine: Some(&engine),
        };
        let state = check_frame(spec, &facts, &mut covered, &mut host, options).expect(name);

        let mut panels = Vec::new();
        let failed = host.log.iter().any(|line| line.starts_with("fail "));
        let model = state.filter(|_| !failed).map(|state| {
            let spec = spec.as_map().expect("a mapping");
            resolve_frame(spec, &state, &facts, &mut panels, &mut Snippets)
        });
        let expected = &case["expected"];
        assert_eq!(json!(host.log), expected["log"], "{name}: calls");
        assert_eq!(json!(covered), expected["covered"], "{name}: covered");
        assert_eq!(json!(model), expected["model"], "{name}: model");
        assert_eq!(json!(panels), expected["panels"], "{name}: panels");
    }
}

fn check(yaml: &str) -> (Vec<String>, Result<bool, String>) {
    let data: serde_json::Value = serde_json::from_str(include_str!("cases.json")).expect("cases");
    let data: ReviewViewsData = serde_json::from_value(data[0]["data"].clone()).expect("a bundle");
    let document = parse_report_file(yaml).expect("a report file");
    let mut host = Host::default();
    let result = check_frame(
        document.root.get("frame").expect("a frame"),
        &report_facts(&data),
        &mut BTreeSet::new(),
        &mut host,
        FrameCheckOptions { get_engine: None },
    );
    let checked = result.map(|state| state.is_some()).map_err(|error| error.0);
    (host.log, checked)
}

#[test]
fn what_typescript_cannot_read_is_a_finding_or_its_error() {
    assert_eq!(
        check("frame: [1]"),
        (
            vec!["fail frame: frame must be a mapping".into()],
            Ok(false)
        )
    );
    let spread = "Spread syntax requires ...iterable[Symbol.iterator] to be a function";
    let null = "spec.anchors is not iterable (cannot read property null)";
    for (anchors, message) in [("5", spread), ("{ length: 1 }", spread), ("~", null)] {
        for yaml in [
            format!("frame: {{ resources: [{{ id: r, anchors: {anchors} }}] }}"),
            format!("frame: {{ steps: [{{ id: s, anchors: {anchors} }}] }}"),
        ] {
            assert_eq!(check(&yaml).1, Err(message.into()), "{yaml}");
        }
    }
    let (log, checked) = check("frame: { resources: [{ id: r, anchors: ab }] }");
    assert_eq!(checked, Ok(true));
    assert_eq!(
        log[..2],
        [
            "resolve frame.resources[r] anchor 1",
            "resolve frame.resources[r] anchor 2"
        ]
    );
}

/// The parser leaves entry points without a position, so these facts are written by hand.
fn entry_point_engine() -> Engine {
    use archlens_types::graph::{WgslIrBinding, WgslIrEntryAccess, WgslIrEntryPoint, WgslSpan};

    fn located<T>(fact: T, line: u32) -> Located<T> {
        let at = Some(WgslPosition { line, column: 1 });
        Located {
            fact,
            start: at,
            end: at,
        }
    }
    let binding = |binding, class, access| {
        let fact = WgslIrBinding {
            name: None,
            group: 0,
            binding,
            address_space: String::new(),
            storage_access: access,
            resource_class: class,
            wgsl_type: String::new(),
            struct_name: None,
            span: WgslSpan::default(),
        };
        located(fact, 9)
    };
    let entry = |name: &str, line, accesses: &[(u32, WgslEntryAccessMode)]| {
        let fact = WgslIrEntryPoint {
            name: name.into(),
            stage: WgslStage::Compute,
            span: WgslSpan::default(),
            inputs: Vec::new(),
            outputs: Vec::new(),
            accesses: accesses
                .iter()
                .map(|&(binding, access)| WgslIrEntryAccess {
                    group: 0,
                    binding,
                    name: None,
                    access,
                })
                .collect(),
        };
        located(fact, line)
    };
    use WgslEntryAccessMode::{Read, Write};
    let ir = WgslIrOnly {
        unavailable: String::new(),
        wesl_compiled: None,
        functions: Vec::new(),
        bindings: Some(vec![
            binding(0, WgslResourceClass::SampledTexture, None),
            binding(
                1,
                WgslResourceClass::StorageTexture,
                Some(WgslStorageAccess::Store),
            ),
        ]),
        structs: None,
        entry_points: Some(vec![
            entry("reads", 1, &[(0, Read)]),
            entry("both", 2, &[(0, Read), (1, Write)]),
            entry("writes", 3, &[(1, Write)]),
            entry("unbound", 4, &[(7, Read)]),
        ]),
        error: None,
        message: None,
        error_spans: None,
    };
    let file = WgslFileFact {
        file_path: "s.wgsl".into(),
        ir_only: Some(ir),
        ..WgslFileFact::default()
    };
    let output = ProviderOutput {
        wgsl: Some(WgslFacts {
            files: vec![file],
            syntax_collected: false,
        }),
        ..ProviderOutput::default()
    };
    Engine::new(vec![output], SnapshotFacts::default())
}

#[test]
fn an_entry_point_on_the_anchored_line_is_judged_by_all_its_accesses() {
    let engine = entry_point_engine();
    let judge = |line, mode: &str| {
        let anchor = ResolvedAnchor {
            side: FlowSide::Head,
            file: "s.wgsl".into(),
            line,
            end_line: line,
            symbol: None,
            quote: None,
        };
        let access = RawMap::new(0, []);
        match check_access_wgsl(&access, mode, &[anchor], &[], || Some(&engine)) {
            None => "undecided".to_string(),
            Some(WgslVerdict::Verified(detail)) => format!("ir-wgsl | {detail}"),
            Some(WgslVerdict::Fault(detail)) => format!("fault | {detail}"),
            Some(WgslVerdict::Unsupported(detail)) => format!("unsupported | {detail}"),
        }
    };
    let verified = |name, mode| {
        format!("ir-wgsl | verified WGSL entry \"{name}\" access ({mode}) via Naga IR")
    };
    let contradicts = |mode, what, name| {
        format!("fault | frame access mode \"{mode}\" contradicts {what} in entry \"{name}\"")
    };
    let unsupported = |name| {
        format!(
            "unsupported | frame access mode \"cpu-upload\" is unsupported by WGSL bindings in entry \"{name}\""
        )
    };
    assert_eq!(judge(1, "sample"), verified("reads", "sample"));
    assert_eq!(
        judge(1, "storage-write"),
        contradicts("storage-write", "read-only WGSL bindings", "reads")
    );
    assert_eq!(
        judge(1, "cpu-upload"),
        contradicts("cpu-upload", "WGSL bindings", "reads")
    );
    assert_eq!(judge(2, "storage-write"), verified("both", "storage-write"));
    assert_eq!(judge(2, "cpu-upload"), unsupported("both"));
    assert_eq!(
        judge(3, "sample"),
        contradicts("sample", "WGSL bindings", "writes")
    );
    assert_eq!(judge(3, "cpu-upload"), unsupported("writes"));
    assert_eq!(judge(4, "sample"), "undecided");
}

#[test]
fn a_scenario_is_summarised_as_typescript_prints_it() {
    for (scenario, expected) in [
        ("{}", "unspecified"),
        (
            r#"{"width":1920,"camera":"orbit","height":1080}"#,
            "1920x1080 camera=orbit",
        ),
        (r#"{"height":1080,"width":1920}"#, "1920x1080"),
        (
            r#"{"width":1920,"paused":false}"#,
            "width=1920 paused=false",
        ),
        (
            r#"{"width":"1920","height":1080}"#,
            "width=1920 height=1080",
        ),
        (
            r#"{"b":1.5e21,"10":true,"2":-0.0}"#,
            "2=0 10=true b=1.5e+21",
        ),
    ] {
        let scenario: GpuFrameScenario = serde_json::from_str(scenario).expect("scenario");
        assert_eq!(format_scenario_summary(&scenario), expected);
    }
}

#[test]
fn a_config_regex_matches_as_in_javascript_or_stops_the_check() {
    let cases: serde_json::Value = serde_json::from_str(include_str!("cases.json")).expect("cases");
    // One emoji is two characters to JavaScript.
    for (pattern, proved, error) in [
        ("^zz..;$", Some(true), None),
        ("^zz.;$", Some(false), None),
        (
            "(?i:zz)",
            None,
            Some("inline flags such as (?i:…) are not supported"),
        ),
    ] {
        let mut data = cases[0]["data"].clone();
        data["review"]["sources"]["head"]["src/a.rs"] = json!("zz😀;");
        data["frameConfig"] = json!({ "callShapes": [
            { "mode": "sample", "pattern": pattern, "match": "regex" }
        ] });
        let data: ReviewViewsData = serde_json::from_value(data).expect("a bundle");
        let document = parse_report_file(
            "frame: { resources: [{ id: r, anchor: { file: src/a.rs, line: 1 } }] }",
        )
        .expect("a report file");
        let facts = report_facts(&data);
        let result = check_frame(
            document.root.get("frame").expect("a frame"),
            &facts,
            &mut BTreeSet::new(),
            &mut Host::default(),
            FrameCheckOptions { get_engine: None },
        );
        match error {
            Some(reason) => assert_eq!(
                result.err().map(|error| error.0),
                Some(format!(
                    "frame.callShapes pattern /{pattern}/ cannot be used: {reason}"
                ))
            ),
            None => {
                let rules = compiled_rules(call_shape_rules(&facts)).expect("usable");
                assert_eq!(
                    Some(anchored_call_shape("zz😀;", &rules).is_some()),
                    proved,
                    "{pattern}"
                );
            }
        }
    }
}
