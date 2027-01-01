use serde_json::Value;

use archlens_types::ts_types::{
    EngineEntity, EngineLimit, EngineLocation, EngineRelation, ImportGap,
};

use super::{PROVIDER, ProviderOutput};

pub(super) fn location(
    file: &str,
    line: u32,
    column: u32,
    end: Option<(u32, u32)>,
) -> EngineLocation {
    EngineLocation {
        file: file.to_string(),
        line,
        column,
        end_line: end.map(|(line, _)| line),
        end_column: end.map(|(_, column)| column),
    }
}

pub(super) fn site_id(subkind: &str, at: &EngineLocation) -> String {
    format!(
        "{PROVIDER}:site.{subkind}:{}#{}:{}:{}:{}",
        at.file,
        at.line,
        at.column,
        at.end_line.unwrap_or(at.line),
        at.end_column.unwrap_or(at.column)
    )
}

pub(super) fn site(
    subkind: &str,
    at: EngineLocation,
    text: Option<String>,
    attrs: Value,
) -> EngineEntity {
    EngineEntity {
        id: site_id(subkind, &at),
        kind: "site".to_string(),
        subkind: Some(subkind.to_string()),
        provider: PROVIDER.to_string(),
        name: None,
        qualified_name: None,
        exported: None,
        location: at,
        certainty: "syntax".to_string(),
        text,
        attrs: Some(attrs),
    }
}

pub(super) fn attach_import_gap(
    limit: &mut EngineLimit,
    at: EngineLocation,
    specifier: String,
    reason: &str,
    runtime: bool,
) {
    limit.import_gap = Some(ImportGap {
        specifier,
        runtime,
        reason: reason.to_string(),
        location: at,
    });
}

pub(super) fn relation(
    kind: &str,
    from: &str,
    to: Option<String>,
    at: EngineLocation,
    certainty: &str,
) -> EngineRelation {
    EngineRelation {
        kind: kind.to_string(),
        from: from.to_string(),
        to,
        to_text: None,
        external: None,
        site: None,
        provider: PROVIDER.to_string(),
        location: at,
        certainty: certainty.to_string(),
        resolved: true,
        attrs: None,
    }
}

pub(super) fn limit(
    kind: &str,
    detail: String,
    at: Option<EngineLocation>,
    relation: &str,
) -> EngineLimit {
    EngineLimit {
        provider: PROVIDER.to_string(),
        kind: kind.to_string(),
        detail,
        location: at,
        relation: Some(relation.to_string()),
        target_file: None,
        type_only: None,
        path_kind: None,
        specifier: None,
        reason: None,
        import_gap: None,
    }
}

pub(super) fn push_limit(output: &mut ProviderOutput, limit: EngineLimit, families: &[&str]) {
    if !families.is_empty() {
        output.limit_families.insert(
            output.limits.len(),
            families
                .iter()
                .map(|family| (*family).to_string())
                .collect(),
        );
    }
    output.limits.push(limit);
}

/// A limit on the imports of one file; a zero `line` stands for none.
pub(super) fn missing_import(output: &mut ProviderOutput, file: String, detail: String, line: u32) {
    let at = (!file.is_empty()).then(|| location(&file, line, 0, None));
    push_limit(
        output,
        limit("not-collected", detail, at, "imports"),
        &["imports", "site:import"],
    );
}

pub(super) fn module_id(file: &str) -> String {
    format!("{PROVIDER}:module:{file}#<module>@1:1")
}
