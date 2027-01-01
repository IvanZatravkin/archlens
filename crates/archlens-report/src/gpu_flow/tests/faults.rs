use super::*;

#[test]
fn contradicting_evidence_is_a_fault() {
    for (case, host, detail) in [
        (
            Case::default(),
            "uniform_entry(3, x)",
            "host binding at h.rs:10 binds @binding(3); consumer In is @group(0) @binding(2)",
        ),
        (
            Case::default(),
            "binding: 2\nset_bind_group(1, g)",
            "host bind group at h.rs:11 binds @group(1); consumer In is @group(0) @binding(2)",
        ),
        (
            Case {
                format: "format: R32Uint",
                ..Case::default()
            },
            "binding: 2",
            "frame resource tex (R32Uint) is u32; consumer In reads texture_*<f32>",
        ),
        (
            Case {
                read_resource: "other",
                ..Case::default()
            },
            "binding: 2",
            "producer writes tex, consumer slot reads other (step r)",
        ),
    ] {
        let found = check(case, host).expect("readable");
        assert_eq!(
            (found.proof, found.detail.as_str()),
            (ArrowProofLevel::Fault, detail)
        );
    }
}

#[test]
fn a_malformed_write_list_throws_where_typescript_does() {
    let case = |writes| Case {
        writes,
        ..Case::default()
    };
    let error = |writes| check(case(writes), "binding: 2").err();
    let not_a_function = "(step.writes ?? []).filter is not a function";
    assert_eq!(error("3"), Some(not_a_function.to_string()));
    let null = "Cannot read properties of null (reading 'resource')";
    assert_eq!(error("[~]"), Some(null.to_string()));
    // An earlier return wins over the bad part.
    let unframed = Case {
        framed: false,
        ..case("3")
    };
    assert_eq!(
        not_checked(check(unframed, "binding: 2")).0,
        "no-frame-identity"
    );
    let found = check(case("[5]"), "binding: 2").expect("readable");
    assert_eq!(found.proof, ArrowProofLevel::Fault);
    assert_eq!(
        found.detail,
        "producer writes undefined, consumer slot reads tex (step r)"
    );
}

#[test]
fn missing_or_ambiguous_evidence_is_never_a_proof() {
    for (case, host, reason) in [
        (
            Case {
                hosts: vec![],
                ..Case::default()
            },
            "",
            "no-host-binding",
        ),
        (
            Case {
                hosts: vec![anchor("a.ts", 1, 1)],
                ..Case::default()
            },
            "",
            "host-binding-unsupported",
        ),
        (
            Case {
                in_port: port("In", serde_json::json!({})),
                ..Case::default()
            },
            "binding: 2",
            "no-consumer-slot",
        ),
        (Case::default(), "nothing", "no-binding-index"),
        (
            Case::default(),
            "binding: 2\nbinding: 3",
            "ambiguous-host-binding",
        ),
        (
            Case::default(),
            "binding: 2\nset_bind_group(0, g)\nset_bind_group(1, g)",
            "ambiguous-host-binding",
        ),
        (
            Case {
                named_output: false,
                ..Case::default()
            },
            "binding: 2",
            "no-frame-identity",
        ),
        (
            Case {
                framed: false,
                ..Case::default()
            },
            "binding: 2",
            "no-frame-identity",
        ),
        (
            Case {
                outs: vec![],
                ..Case::default()
            },
            "binding: 2",
            "flow-unresolved",
        ),
        (
            Case {
                faulted_write: true,
                ..Case::default()
            },
            "binding: 2",
            "flow-unresolved",
        ),
    ] {
        assert_eq!(not_checked(check(case, host)).0, reason, "{host}");
    }
    let (_, detail) = not_checked(check(Case::default(), "binding: 2\nbinding: 3"));
    assert_eq!(
        detail,
        "host anchor covers several bindings: @binding(2) at h.rs:10, @binding(3) at h.rs:11"
    );
}

#[test]
fn a_resolved_slot_replaces_the_authored_one() {
    let case = Case {
        resolved_slot: Some(WgslSlotInfo {
            group: Some(3.0),
            binding: Some(2.0),
            stage: None,
        }),
        ..Case::default()
    };
    assert_eq!(
        outcome(case),
        unresolved_consumer("@group(3) @binding(2)", "none")
    );
}

#[test]
fn several_resources_on_one_end_are_listed() {
    let writes = Case {
        writes: "[{ resource: a }, { resource: ~ }, { resource: b }, { resource: a }]",
        ..Case::default()
    };
    assert_eq!(
        outcome(writes),
        "NotChecked: producer Out does not resolve to one frame resource (a, , b)"
    );
    let reads = Case {
        read_resource: "tex, slot: '@group(0) @binding(2)' }, { resource: 7",
        ..Case::default()
    };
    assert_eq!(
        outcome(reads),
        unresolved_consumer("@group(0) @binding(2)", "tex, 7")
    );
}

#[test]
fn malformed_steps_resources_and_reads_throw_or_stay_unresolved() {
    const WRITE: &str = "{ id: w, writes: [{ resource: tex }] }";
    const READ: &str = "{ id: r, reads: [{ resource: tex, slot: '@group(0) @binding(2)' }] }";
    let none = unresolved_consumer("@group(0) @binding(2)", "none");
    let not_a_function = |call: &str| format!("throws: {call} is not a function");
    let read_of = |what: &str, key: &str| {
        format!("throws: Cannot read properties of {what} (reading '{key}')")
    };
    let steps = |second: &str| format!("steps: [{WRITE}, {second}]");
    let resources = |authored: &str| format!("steps: [{WRITE}, {READ}]\n{authored}");
    for (spec, expected) in [
        ("a: 1".to_string(), read_of("undefined", "filter")),
        ("steps: ~".to_string(), read_of("null", "filter")),
        ("steps: x".to_string(), not_a_function("spec.steps.filter")),
        (resources(""), read_of("undefined", "find")),
        (
            resources("resources: x"),
            not_a_function("spec.resources.find"),
        ),
        (resources("resources: [~]"), read_of("null", "id")),
        (
            steps("{ id: r, reads: x }"),
            not_a_function("(step.reads ?? []).filter"),
        ),
        (steps("{ id: r, reads: [~] }"), read_of("null", "slot")),
        (steps("{ id: r, reads: ~ }"), none.clone()),
        (steps("{ id: r, reads: [5] }"), none.clone()),
        (steps("~"), read_of("null", "reads")),
    ] {
        let case = Case {
            spec: Some(spec.clone().leak()),
            ..Case::default()
        };
        assert_eq!(outcome(case), expected, "{spec}");
    }
}

#[test]
fn authored_port_values_keep_their_type() {
    let authored = serde_json::json!({ "version": 2, "slot": null, "derivedType": 5 });
    let port = port("In", authored);
    assert_eq!(port.version, Some(Raw::Num(2.0)));
    assert_eq!(port.slot, Some(Raw::Null));
    assert_eq!(port.to_tag, None);
    let json = serde_json::to_value(&port).expect("serializes");
    assert_eq!((&json["version"], &json["slot"]), (&2.into(), &().into()));
    assert!(json.get("toTag").is_none());
    let case = Case {
        in_port: port,
        resolved_slot: Some(WgslSlotInfo {
            group: Some(0.0),
            binding: Some(2.0),
            stage: None,
        }),
        ..Case::default()
    };
    assert_eq!(outcome(case), "throws: typeText.trim is not a function");
}

#[test]
fn no_frame_identity_keeps_host_site_only_when_output_port_is_missing() {
    let unnamed = check(
        Case {
            named_output: false,
            ..Case::default()
        },
        "binding: 2",
    )
    .expect("readable");
    assert_eq!(unnamed.proof, ArrowProofLevel::NotChecked);
    assert_eq!(unnamed.reason.as_deref(), Some("no-frame-identity"));
    assert_eq!(unnamed.resource, None);
    assert_eq!(unnamed.host_site.as_deref(), Some("h.rs:10"));

    let unframed = check(
        Case {
            framed: false,
            ..Case::default()
        },
        "binding: 2",
    )
    .expect("readable");
    assert_eq!(unframed.proof, ArrowProofLevel::NotChecked);
    assert_eq!(unframed.reason.as_deref(), Some("no-frame-identity"));
    assert_eq!(unframed.resource, None);
    assert_eq!(unframed.host_site, None);
}

#[test]
fn fault_keeps_resource_on_format_mismatch_only() {
    let format_mismatch = check(
        Case {
            format: "format: R32Uint",
            ..Case::default()
        },
        "binding: 2",
    )
    .expect("readable");
    assert_eq!(format_mismatch.proof, ArrowProofLevel::Fault);
    assert_eq!(format_mismatch.host_site.as_deref(), Some("h.rs:10"));
    assert_eq!(format_mismatch.resource, Some(Raw::Str("tex".into())));

    let resource_mismatch = check(
        Case {
            read_resource: "other",
            ..Case::default()
        },
        "binding: 2",
    )
    .expect("readable");
    assert_eq!(resource_mismatch.proof, ArrowProofLevel::Fault);
    assert_eq!(resource_mismatch.host_site.as_deref(), Some("h.rs:10"));
    assert_eq!(resource_mismatch.resource, None);
}
