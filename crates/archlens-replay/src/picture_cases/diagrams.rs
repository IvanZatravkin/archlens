#[cfg(any(
    feature = "connectors-authored-diagrams",
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
    feature = "pictures-verify",
    feature = "diagram-encode",
    feature = "diagram-config",
))]
use super::outcome::Fail;
#[cfg(any(
    feature = "connectors-authored-diagrams",
    feature = "diagram-links",
    feature = "diagram-encode",
    feature = "diagram-config",
))]
use super::outcome::Outcome;
#[cfg(any(
    feature = "connectors-authored-diagrams",
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
    feature = "pictures-verify",
))]
use serde::Deserialize;
#[cfg(any(
    feature = "connectors-authored-diagrams",
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
    feature = "pictures-verify",
    feature = "diagram-links",
    feature = "diagram-encode",
    feature = "diagram-config",
))]
use serde_json::Value;

#[cfg(feature = "connectors-authored-diagrams")]
pub(super) fn authored_diagrams(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_inputs::authored_diagrams::*;
    (name == "parseAuthoredDiagram").then(|| {
        let input = &a[0];
        let context = a.get(1).filter(|c| !c.is_null()).map(capture_context);
        super::read::out(parse_authored_diagram(
            AuthoredDiagramRawInput {
                path: super::read::field(input, "path")?,
                raw: raw(&input["raw"])?,
                origin: super::read::field(input, "origin")?,
                revision: super::read::field(input, "revision")?,
            },
            context.transpose()?.as_ref(),
        ))
    })
}

#[cfg(feature = "diagram-links")]
pub(super) fn diagram_links(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_core::diagram::links::read_links;
    (name == "readLinks").then(|| super::read::out(read_links(&super::read::arg::<String>(a, 0)?)))
}

#[cfg(feature = "diagram-encode")]
pub(super) fn diagram_encode(name: &str, a: &[Value]) -> Option<Outcome> {
    use super::read::{arg, out};
    use archlens_core::diagram::encode::{COMPACT_TEXT, DiagramEncoder};
    let run = || -> Outcome {
        match name {
            "compactText.overview" => out(COMPACT_TEXT.overview(&arg(a, 0)?, &arg(a, 1)?)),
            "compactText.box" => out(COMPACT_TEXT.r#box(&arg(a, 0)?, &arg(a, 1)?, &arg(a, 2)?)),
            "compactText.version" => out(COMPACT_TEXT.version()),
            _ => Err(Fail::Harness("unknown".into())),
        }
    };
    [
        "compactText.overview",
        "compactText.box",
        "compactText.version",
    ]
    .contains(&name)
    .then(run)
}

/// A string or the bytes of a Buffer.
#[cfg(any(
    feature = "connectors-authored-diagrams",
    feature = "connectors-runtime",
    feature = "connectors-checks",
    feature = "connectors-istanbul-coverage",
    feature = "connectors-git-history",
    feature = "pictures-verify",
))]
pub(super) fn raw(value: &Value) -> Result<Vec<u8>, Fail> {
    match value.as_str() {
        Some(text) => Ok(text.as_bytes().to_vec()),
        None => Vec::deserialize(value).map_err(|e| Fail::Harness(e.to_string())),
    }
}

#[cfg(feature = "connectors-checks")]
pub(super) fn capture_context(
    c: &Value,
) -> Result<archlens_core::connectors::checks::CaptureContext, Fail> {
    fn strict_field<T: serde::de::DeserializeOwned>(
        value: Option<&Value>,
        key: &str,
    ) -> Result<T, Fail> {
        T::deserialize(value.unwrap_or(&Value::Null))
            .map_err(|error| Fail::Harness(format!("field {key}: {error}")))
    }

    let fields = crate::context_projection::CaptureContextProjection::project(c);
    Ok(archlens_core::connectors::checks::CaptureContext {
        head_revision: strict_field(fields.head_revision, "headRevision")?,
        revision_side: strict_field(fields.revision_side, "revisionSide")?,
        captured_files: strict_field(fields.captured_files, "capturedFiles")?,
        captured_hashes: strict_field(fields.captured_hashes, "capturedHashes")?,
        captured_line_counts: strict_field(fields.captured_line_counts, "capturedLineCounts")?,
        captured_paths: strict_field(fields.captured_paths, "capturedPaths")?,
        allow_revision_mismatch: strict_field::<Option<bool>>(
            fields.allow_revision_mismatch,
            "allowRevisionMismatch",
        )?
        .unwrap_or(false),
        max_file_bytes: strict_field(fields.max_file_bytes, "maxFileBytes")?,
    })
}

#[cfg(feature = "diagram-config")]
pub(super) fn diagram_config(name: &str, a: &[Value]) -> Option<Outcome> {
    use archlens_core::diagram::config::validate_diagram_config;
    (name == "validateDiagramConfig").then(|| {
        validate_diagram_config(a.first().filter(|v| !v.is_null()))
            .map_err(Fail::from)
            .and_then(super::read::out)
    })
}

#[cfg(all(test, feature = "connectors-checks"))]
mod before_m13_tests {
    use super::Fail;
    use serde_json::json;

    fn context() -> serde_json::Value {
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
    fn before_m13_picture_context_rejects_wrong_field_types() {
        for (field, wrong, expected) in [
            (
                "headRevision",
                json!(7),
                "field headRevision: invalid type: integer `7`, expected a string",
            ),
            (
                "revisionSide",
                json!(true),
                "field revisionSide: invalid type: boolean `true`, expected a string",
            ),
            (
                "allowRevisionMismatch",
                json!("true"),
                "field allowRevisionMismatch: invalid type: string \"true\", expected a boolean",
            ),
            (
                "maxFileBytes",
                json!(1.5),
                "field maxFileBytes: invalid type: floating point `1.5`, expected u64",
            ),
        ] {
            let mut input = context();
            input[field] = wrong;
            match super::capture_context(&input).unwrap_err() {
                Fail::Harness(error) => assert_eq!(error, expected, "{field}"),
                Fail::Thrown(error) => panic!("unexpected user failure for {field}: {error}"),
            }
        }
    }
}
