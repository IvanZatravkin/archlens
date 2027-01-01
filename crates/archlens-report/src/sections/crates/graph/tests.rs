//! Expected values recorded from `dist/report/crates.js`.

use serde_json::{Value, json};

use super::*;
use archlens_report_model::doc::parse_report_file;
use archlens_report_model::model::{CodeSnippet, ExploreItem, ResolvedAnchor};

#[derive(Default)]
struct Recorder {
    findings: Vec<Value>,
    captions: Vec<Value>,
}

impl CheckHost for Recorder {
    fn fail(&mut self, what: &str, message: &str) {
        self.findings.push(json!(["fail", what, message]));
    }

    fn warn(&mut self, what: &str, message: &str) {
        self.findings.push(json!(["warn", what, message]));
    }

    fn pass(&mut self, what: &str, message: &str) {
        self.findings.push(json!(["pass", what, message]));
    }

    fn fault(&mut self, what: &str, message: &str) {
        self.findings.push(json!(["fault", what, message]));
    }

    fn caption_refs(&mut self, text: Option<&Raw>, side: FlowSide, what: &str) {
        self.captions.push(json!([text, side.as_str(), what]));
    }

    fn resolve_anchor(&mut self, _: Option<&Raw>, _: &str) -> Option<ResolvedAnchor> {
        None
    }
}

struct Bare;

impl SnippetSource for Bare {
    fn snippet(
        &mut self,
        side: FlowSide,
        file: &str,
        line: u32,
        end_line: u32,
        _: Option<(u32, u32)>,
        _: Option<&str>,
    ) -> CodeSnippet {
        CodeSnippet {
            side,
            file: file.into(),
            line,
            end_line,
            rows: Vec::new(),
            quote: None,
            diff_file: None,
            limit: None,
        }
    }

    fn explore(&mut self, _: &[ResolvedAnchor]) -> Vec<ExploreItem> {
        Vec::new()
    }
}

#[test]
fn crate_claims_are_checked_and_resolved_as_typescript_does() {
    let data: ReviewViewsData =
        serde_json::from_str(include_str!("../../../testdata/resolve/data.json")).expect("bundle");
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../testdata/resolve/crates.json")).expect("cases");
    for case in cases {
        let name = &case["name"];
        let yaml = case["yaml"].as_str().expect("yaml");
        let document = parse_report_file(yaml).expect("parses");
        let spec = document.root.get("crates").expect("crates");

        let mut host = Recorder::default();
        check_crates(spec, &data, &mut host).expect("checks");
        assert_eq!(json!(host.findings), case["findings"], "{name}");
        assert_eq!(json!(host.captions), case["captions"], "{name}");

        let Some(expected) = case.get("model") else {
            continue;
        };
        let mut panels = Vec::new();
        let model = resolve_crates(spec, &data, &mut Bare, &mut panels).expect("resolves");
        let text = |value: &Value| js::json_stringify(value);
        assert_eq!(text(&json!(model)), text(expected), "{name}");
        assert_eq!(text(&json!(panels)), text(&case["panels"]), "{name}");
    }
}

#[test]
fn unrecorded_modules_stop_the_check_and_absent_change_lists_do_not() {
    let mut data: ReviewViewsData =
        serde_json::from_str(include_str!("../../../testdata/resolve/data.json")).expect("bundle");
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("../../../testdata/resolve/crates.json")).expect("cases");
    let document = parse_report_file(cases[0]["yaml"].as_str().expect("yaml")).expect("parses");
    let spec = document.root.get("crates").expect("crates");

    let rust = data.rust.as_mut().expect("rust");
    rust.module_changes = None;
    rust.use_changes = None;
    let mut host = Recorder::default();
    check_crates(spec, &data, &mut host).expect("checks");
    assert_eq!(
        json!(host.findings),
        json!([
            [
                "fail",
                "module core::new_api",
                "no such module exists at either side"
            ],
            [
                "fail",
                "use app::ui → core::new_api",
                "marked added, but the diff says undefined"
            ],
        ])
    );

    let base = data.rust.as_mut().and_then(|r| r.base.as_mut());
    base.expect("base").uses = None;
    let message =
        "This review doesn't record modules and uses. Build it again with a newer ArchLens.";
    let stopped = check_crates(spec, &data, &mut Recorder::default()).expect_err("stops");
    assert_eq!(stopped.0, message);
    let stopped = resolve_crates(spec, &data, &mut Bare, &mut Vec::new()).expect_err("stops");
    assert_eq!(stopped.0, message);
}
