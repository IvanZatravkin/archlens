use serde_json::{Value, json};

fn context() -> Value {
    json!({
        "headRevision": null,
        "revisionSide": null,
        "capturedFiles": null,
        "capturedHashes": null,
        "capturedLineCounts": null,
        "capturedPaths": null,
        "allowRevisionMismatch": false,
        "maxFileBytes": null
    })
}

#[test]
fn before_m13_review_context_coerces_wrong_field_types() {
    for (field, wrong) in [
        ("headRevision", json!(7)),
        ("revisionSide", json!(true)),
        ("allowRevisionMismatch", json!("true")),
        ("maxFileBytes", json!(1.5)),
    ] {
        let mut input = context();
        input[field] = wrong;
        let context = super::capture_context(&input).unwrap();

        assert!(context.head_revision.is_none(), "{field}");
        assert!(context.revision_side.is_none(), "{field}");
        assert!(context.captured_files.is_none(), "{field}");
        assert!(context.captured_hashes.is_none(), "{field}");
        assert!(context.captured_line_counts.is_none(), "{field}");
        assert!(context.captured_paths.is_none(), "{field}");
        assert!(!context.allow_revision_mismatch, "{field}");
        assert!(context.max_file_bytes.is_none(), "{field}");
    }
}
