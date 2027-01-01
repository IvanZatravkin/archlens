use super::*;
use archlens_report_model::doc::{Raw, parse_report_file};
use archlens_report_model::records::{CheckedAccessInfo, FlowSide, FrameProofLevel};
use indexmap::IndexMap;

fn anchor(file: &str, line: u32, end_line: u32) -> ResolvedAnchor {
    ResolvedAnchor {
        side: FlowSide::Head,
        file: file.into(),
        line,
        end_line,
        symbol: None,
        quote: None,
    }
}

fn port(name: &str, extra: serde_json::Value) -> PortModel {
    let mut value = serde_json::json!({
        "id": name, "direction": "input", "name": name,
        "proof": "authored", "proofDetail": "", "panelId": name
    });
    let fields = value.as_object_mut().expect("object");
    fields.extend(extra.as_object().expect("object").clone());
    serde_json::from_value(value).expect("port")
}

/// Step `w` writes `tex` at `o.rs:1`; step `r` reads it in the consumer slot at `h.rs:10`.
struct Case {
    hosts: Vec<ResolvedAnchor>,
    outs: Vec<ResolvedAnchor>,
    in_port: PortModel,
    named_output: bool,
    framed: bool,
    format: &'static str,
    read_resource: &'static str,
    writes: &'static str,
    /// The frame check found the write access false.
    faulted_write: bool,
    /// Replaces the whole frame map the other fields would write.
    spec: Option<&'static str>,
    resolved_slot: Option<WgslSlotInfo>,
    in_anchors: Vec<ResolvedAnchor>,
    /// File the frame check anchored every read of step `r` in.
    access_file: Option<&'static str>,
    read_line: u32,
}

impl Default for Case {
    fn default() -> Self {
        let slot = serde_json::json!({ "slot": "@group(0) @binding(2)", "derivedType": "texture_2d<f32>" });
        Case {
            hosts: vec![anchor("h.rs", 10, 12)],
            outs: vec![anchor("o.rs", 1, 1)],
            in_port: port("In", slot),
            named_output: true,
            framed: true,
            format: "format: Rgba16Float",
            read_resource: "tex",
            writes: "[{ resource: tex }]",
            faulted_write: false,
            spec: None,
            resolved_slot: None,
            in_anchors: Vec::new(),
            access_file: None,
            read_line: 10,
        }
    }
}

fn check(case: Case, host: &str) -> Result<ArrowFlowCheck, String> {
    let authored = case.spec.map(str::to_string).unwrap_or_else(|| {
        format!(
            "steps: [{{ id: w, writes: {} }}, \
             {{ id: r, reads: [{{ resource: {}, slot: '@group(0) @binding(2)' }}] }}]\n\
             resources: [{{ id: tex, {} }}]",
            case.writes, case.read_resource, case.format
        )
    });
    let spec = parse_report_file(&authored).expect("parses").root;
    let steps: Vec<&RawMap> = spec
        .get("steps")
        .and_then(Raw::as_list)
        .map(|steps| steps.items.iter().filter_map(Raw::as_map).collect())
        .unwrap_or_default();
    let step_anchors = steps
        .iter()
        .zip([
            anchor("o.rs", 1, 1),
            anchor("h.rs", case.read_line, case.read_line),
        ])
        .map(|(step, anchor)| (step.id, vec![anchor]))
        .collect();
    let mut accesses = IndexMap::new();
    let mut checked = |step: usize, key: &str, proof, file: &str| {
        let list = steps.get(step).and_then(|step| step.get(key)?.as_list());
        for access in list.into_iter().flat_map(|list| &list.items) {
            let info = CheckedAccessInfo {
                proof,
                proof_detail: String::new(),
                anchors: vec![anchor(file, 99, 99)],
                conflicts: None,
            };
            if let Some(access) = access.as_map() {
                accesses.insert(access.id, info);
            }
        }
    };
    if case.faulted_write {
        checked(0, "writes", FrameProofLevel::Fault, "o.rs");
    }
    if let Some(file) = case.access_file {
        checked(1, "reads", FrameProofLevel::Consistency, file);
    }
    let state = FrameCheckState {
        side: FlowSide::Head,
        resource_anchors: IndexMap::new(),
        step_anchors,
        coalesce_anchors: IndexMap::new(),
        accesses,
        hazards: Vec::new(),
        rules: Vec::new(),
    };
    let output = port("Out", serde_json::json!({}));
    let input = GpuFlowInput {
        out_port: case.named_output.then_some(&output),
        out_anchors: &case.outs,
        in_port: &case.in_port,
        resolved_slot: case.resolved_slot,
        in_anchors: &case.in_anchors,
        host_anchors: &case.hosts,
        host_text: &|_| host.to_string(),
        frame: case.framed.then_some((&spec, &state)),
    };
    check_gpu_flow(input).map_err(|error| error.0)
}

fn not_checked(found: Result<ArrowFlowCheck, String>) -> (String, String) {
    let found = found.expect("readable");
    assert_eq!(found.proof, ArrowProofLevel::NotChecked, "{}", found.detail);
    (found.reason.expect("reason"), found.detail)
}

fn outcome(case: Case) -> String {
    match check(case, "binding: 2") {
        Ok(found) => format!("{:?}: {}", found.proof, found.detail),
        Err(error) => format!("throws: {error}"),
    }
}

const BOUND: &str = "SyntacticRust: syntactic (Rust): host binding at h.rs:10 binds @binding(2); ";

fn unresolved_consumer(slot: &str, found: &str) -> String {
    format!("NotChecked: consumer slot {slot} does not resolve to one frame resource ({found})")
}

#[test]
fn a_bound_slot_reading_the_written_resource_is_syntactic_evidence() {
    let found = check(Case::default(), "x\nbinding: 2,\nset_bind_group(0, g)").expect("readable");
    assert_eq!(found.proof, ArrowProofLevel::SyntacticRust);
    assert_eq!(
        found.detail,
        "syntactic (Rust): host binding at h.rs:11 binds @binding(2); frame resource tex (Rgba16Float)"
    );
    assert_eq!(
        (found.resource, found.host_site.as_deref()),
        (Some(Raw::Str("tex".into())), Some("h.rs:11"))
    );
    let bare = check(
        Case {
            format: "size: 1",
            ..Case::default()
        },
        "binding: 2",
    )
    .expect("readable");
    assert!(
        bare.detail
            .ends_with("frame resource tex (format not authored)")
    );
}

mod faults;

#[test]
fn a_nan_resource_is_one_in_the_set_and_unequal_to_itself() {
    let case = Case {
        writes: "[{ resource: .nan }, { resource: .nan }]",
        read_resource: ".nan",
        ..Case::default()
    };
    assert_eq!(
        outcome(case),
        "Fault: producer writes NaN, consumer slot reads NaN (step r)"
    );
}

#[test]
fn reads_outside_the_host_lines_are_found_through_consumer_files() {
    let case = |consumer: &str| Case {
        read_line: 50,
        in_anchors: vec![anchor(consumer, 1, 1)],
        access_file: Some("s.wgsl"),
        ..Case::default()
    };
    assert_eq!(
        outcome(case("s.wgsl")),
        format!("{BOUND}frame resource tex (Rgba16Float)")
    );
    assert_eq!(
        outcome(case("other.wgsl")),
        unresolved_consumer("@group(0) @binding(2)", "none")
    );
}

#[test]
fn the_consumer_type_is_derived_then_displayed_then_authored() {
    let fault = "Fault: frame resource tex (R32Uint) is u32; consumer In reads texture_*<i32>";
    let proven = format!("{BOUND}frame resource tex (R32Uint)");
    for (types, expected) in [
        (
            serde_json::json!({ "displayType": "texture_2d<i32>", "authoredType": "texture_2d<u32>" }),
            fault,
        ),
        (
            serde_json::json!({ "authoredType": "texture_2d<i32>" }),
            fault,
        ),
        (
            serde_json::json!({ "derivedType": "texture_2d<u32>", "displayType": "texture_2d<i32>" }),
            proven.as_str(),
        ),
    ] {
        let mut extra = serde_json::json!({ "slot": "@group(0) @binding(2)" });
        let fields = extra.as_object_mut().expect("object");
        fields.extend(types.as_object().expect("object").clone());
        let case = Case {
            in_port: port("In", extra),
            format: "format: R32Uint",
            ..Case::default()
        };
        assert_eq!(outcome(case), expected, "{types}");
    }
}

#[test]
fn the_resource_reaches_the_model_as_authored() {
    for (writes, read_resource, expected) in [
        ("[{ resource: ~ }]", "~", Raw::Null),
        ("[{ resource: 42 }]", "42", Raw::Num(42.0)),
    ] {
        let case = Case {
            writes,
            read_resource,
            ..Case::default()
        };
        let found = check(case, "binding: 2").expect("readable");
        assert_eq!(found.resource, Some(expected.clone()));
        let json = serde_json::to_value(&found).expect("serializes");
        assert_eq!(
            json["resource"],
            serde_json::to_value(&expected).expect("serializes")
        );
        let back: ArrowFlowCheck = serde_json::from_value(json).expect("reads back");
        assert_eq!(back, found);
    }
    let unresolved = check(Case::default(), "nothing").expect("readable");
    let json = serde_json::to_value(&unresolved).expect("serializes");
    assert!(json.get("resource").is_none());
}
