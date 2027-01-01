use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;

use serde_json::json;

use archlens_types::NAGA_VERSION;
use archlens_types::graph::{
    ProviderOutput, WgslFacts, WgslFileFact, WgslIrFunction, WgslIrOnly, WgslStage,
};
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation};

use super::imports::imports;
use super::output::{Output, entity, location, module_id};

const IR_FAMILY_BASE: &str = "wgsl:canonical:ir";
static IR_FAMILY: LazyLock<String> = LazyLock::new(|| format!("wgsl:canonical:ir:{NAGA_VERSION}"));
static HELPER_FAMILY: LazyLock<String> =
    LazyLock::new(|| format!("wgsl:canonical:ir:helper-equivalence:naga-{NAGA_VERSION}-v1"));

fn helper_problem(fact: &WgslIrFunction, file_version: Option<&str>) -> Option<String> {
    let empty = |value: &Option<String>| value.as_deref().is_none_or(|text| text.trim().is_empty());
    let reason = if !empty(&fact.helper_equivalence_error) {
        fact.helper_equivalence_error
            .as_deref()
            .unwrap_or_default()
            .trim()
    } else if empty(&fact.helper_equivalence_form) {
        "no form returned"
    } else if file_version.is_none() || fact.helper_equivalence_version.as_deref() != file_version {
        "missing or inconsistent helper-equivalence version"
    } else {
        return None;
    };
    Some(format!(
        "Naga helper-equivalence form is unavailable for {}: {reason}",
        fact.name
    ))
}

fn declaration(file: &str, fact: &WgslIrFunction, at: EngineLocation) -> EngineEntity {
    let mut attrs = serde_json::Map::new();
    if let Some(stage) = fact.stage {
        let stage = match stage {
            WgslStage::Vertex => "vertex",
            WgslStage::Fragment => "fragment",
            WgslStage::Compute => "compute",
            WgslStage::Other => "other",
        };
        attrs.insert("stage".to_owned(), json!(stage));
    }
    attrs.insert("canonicalCertainty".to_owned(), json!("structural (IR)"));
    attrs.insert("canonicalForm".to_owned(), json!(fact.canonical_form));
    attrs.insert("canonicalKind".to_owned(), json!("naga-ir"));
    attrs.insert("canonicalVersion".to_owned(), json!(NAGA_VERSION));
    attrs.insert("isTrivial".to_owned(), json!(fact.is_trivial));
    if fact.stage.is_none()
        && fact.helper_equivalence_version.is_some()
        && fact.helper_equivalence_error.is_none()
        && let Some(form) = fact
            .helper_equivalence_form
            .as_deref()
            .filter(|form| !form.trim().is_empty())
    {
        attrs.insert("helperEquivalenceForm".to_owned(), json!(form));
        attrs.insert(
            "helperEquivalenceVersion".to_owned(),
            json!(fact.helper_equivalence_version),
        );
    }
    EngineEntity {
        subkind: Some("function".to_owned()),
        name: Some(fact.name.clone()),
        qualified_name: Some(fact.name.clone()),
        certainty: "compiler".to_owned(),
        attrs: Some(attrs.into()),
        ..entity(
            format!(
                "wgsl:declaration:{file}#{}@{}:{}",
                fact.name, at.line, at.column
            ),
            "declaration",
            at,
        )
    }
}

fn helper_collected(files: &[WgslFileFact]) -> bool {
    let helpers = |facts: &WgslIrOnly| {
        facts
            .functions
            .iter()
            .any(|function| function.fact.stage.is_none())
    };
    files.iter().any(|file| {
        file.helper_equivalence_version.is_some() || file.ir_only.as_ref().is_some_and(helpers)
    })
}

fn helper_limits(output: &mut Output, file: &WgslFileFact, facts: &WgslIrOnly, collected: bool) {
    let path = file.file_path.as_str();
    let helpers = facts
        .functions
        .iter()
        .any(|function| function.fact.stage.is_none());
    if collected && !helpers && file.helper_equivalence_version.is_none() && facts.error.is_none() {
        output.limit(
            path,
            "Naga bridge did not provide helper-equivalence capability".to_owned(),
            &[HELPER_FAMILY.as_str()],
            "not-collected",
            None,
        );
    }
    for helper in facts
        .functions
        .iter()
        .filter(|function| function.fact.stage.is_none())
    {
        if let Some(issue) =
            helper_problem(&helper.fact, file.helper_equivalence_version.as_deref())
        {
            let at = helper.start.map(|start| (start.line, 0));
            output.limit(path, issue, &[HELPER_FAMILY.as_str()], "not-collected", at);
        }
    }
}

fn parse_error(
    output: &mut Output,
    path: &str,
    file: &WgslFileFact,
    facts: &WgslIrOnly,
    error: &str,
) {
    let at = facts
        .error_spans
        .iter()
        .flatten()
        .find_map(|span| span.start)
        .map(|start| (start.line, start.column));
    let unlowered = path.to_ascii_lowercase().ends_with(".wesl")
        || file
            .imports
            .as_ref()
            .is_some_and(|imports| !imports.is_empty());
    let (detail, kind) = if unlowered {
        (
            format!("Naga IR {NAGA_VERSION} is not collected for unlowered WESL: {error}"),
            "not-collected",
        )
    } else {
        (
            format!("Naga IR {NAGA_VERSION} could not parse source: {error}"),
            "parse-error",
        )
    };
    output.limit(
        path,
        detail,
        &["declaration", IR_FAMILY_BASE, IR_FAMILY.as_str()],
        kind,
        at,
    );
}

fn function_output(
    output: &mut Output,
    module: &str,
    path: &str,
    function: &archlens_types::graph::Located<WgslIrFunction>,
) {
    let range = function.start.zip(function.end).filter(|(start, end)| {
        !function.fact.location_derived && (end.line, end.column) > (start.line, start.column)
    });
    let Some((start, end)) = range else {
        output.limit(
            path,
            format!(
                "Naga IR location for {} is derived or invalid",
                function.fact.name
            ),
            &["declaration", IR_FAMILY_BASE, IR_FAMILY.as_str()],
            "not-collected",
            None,
        );
        return;
    };
    let at = EngineLocation {
        end_line: Some(end.line),
        end_column: Some(end.column),
        ..location(path, start.line, start.column)
    };
    let declared = declaration(path, &function.fact, at.clone());
    output.contains(module, &declared.id, &at);
    output.entity(declared);
}

fn file_output(
    output: &mut Output,
    file: &WgslFileFact,
    captured: &HashSet<&str>,
    collected: bool,
) {
    let Some(facts) = &file.ir_only else {
        return;
    };
    let path = file.file_path.as_str();
    helper_limits(output, file, facts, collected);
    let module = module_id(path);
    output.entity(EngineEntity {
        subkind: Some("wgsl".to_owned()),
        name: Some(path.to_owned()),
        qualified_name: Some("module".to_owned()),
        ..entity(module.clone(), "module", location(path, 1, 1))
    });
    imports(output, file, &module, captured);
    output.limit(
        path,
        facts.unavailable.clone(),
        &["site:call", "relation:calls"],
        "not-collected",
        None,
    );
    if let Some(error) = &facts.error {
        parse_error(output, path, file, facts, error);
        return;
    }
    for function in &facts.functions {
        function_output(output, &module, path, function);
    }
}

fn uncaptured_limits(output: &mut Output, universe: &[String], captured: &HashSet<&str>) {
    for path in universe
        .iter()
        .filter(|path| !captured.contains(path.as_str()))
    {
        output.limit(
            path,
            "WGSL source was selected but not captured, so its facts are unknown".to_owned(),
            &[
                "module",
                "declaration",
                "site",
                "site:call",
                "site:import",
                "imports",
                "relation:calls",
                IR_FAMILY_BASE,
                IR_FAMILY.as_str(),
            ],
            "not-collected",
            None,
        );
    }
}

/// `normaliseWgsl`, for IR-only file facts.
pub(super) fn normalise(files: Vec<WgslFileFact>, universe: Vec<String>) -> ProviderOutput {
    let mut output = Output::default();
    let captured: HashSet<&str> = files.iter().map(|file| file.file_path.as_str()).collect();
    let has_helpers = helper_collected(&files);
    for file in &files {
        file_output(&mut output, file, &captured, has_helpers);
    }
    uncaptured_limits(&mut output, &universe, &captured);
    output.push(
        EngineLimit {
            provider: "wgsl".to_owned(),
            kind: "not-collected".to_owned(),
            detail: "WGSL syntax canonical forms are not collected".to_owned(),
            location: None,
            relation: None,
            target_file: None,
            type_only: None,
            path_kind: None,
            ..EngineLimit::default()
        },
        vec!["wgsl:canonical".to_owned()],
    );
    let mut collected = vec![
        "module",
        "declaration",
        "site",
        IR_FAMILY_BASE,
        IR_FAMILY.as_str(),
    ];
    if files.iter().all(|file| file.imports.is_some()) {
        collected.extend(["site:import", "imports"]);
    }
    if has_helpers {
        collected.push(HELPER_FAMILY.as_str());
    }
    let mut output = output.finish();
    output.provider = "wgsl".to_owned();
    output.collected = collected
        .into_iter()
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    output.universe = universe;
    output.wgsl = Some(WgslFacts {
        files,
        syntax_collected: false,
    });
    output
}
