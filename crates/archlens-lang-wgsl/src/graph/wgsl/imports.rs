use std::collections::HashSet;

use serde_json::json;

use archlens_types::graph::{WgslFileFact, WgslImportResolution};
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};

use super::output::{Output, entity, location, module_id};

pub(super) fn imports(
    output: &mut Output,
    file: &WgslFileFact,
    module: &str,
    captured: &HashSet<&str>,
) {
    let Some(imports) = &file.imports else {
        output.limit(
            &file.file_path,
            "WGSL imports were not collected".to_owned(),
            &["site:import", "imports"],
            "not-collected",
            None,
        );
        return;
    };
    for limit in file.wesl_limits.iter().flatten() {
        let relation = (limit.kind == "uncaptured" && limit.target_file.is_some())
            .then(|| "imports".to_owned());
        output.push(
            EngineLimit {
                provider: "wgsl".to_owned(),
                kind: limit.kind.clone(),
                detail: limit.detail.clone(),
                location: Some(location(
                    &limit.file_path,
                    limit.line.unwrap_or_default(),
                    limit.column.unwrap_or_default(),
                )),
                relation,
                target_file: limit.target_file.clone(),
                type_only: None,
                path_kind: None,
                ..EngineLimit::default()
            },
            limit.families.clone(),
        );
    }
    let mut seen = HashSet::new();
    for import in imports {
        let at = EngineLocation {
            end_line: Some(import.end_line),
            end_column: Some(import.end_column),
            ..location(&file.file_path, import.line, import.column)
        };
        let site = format!(
            "wgsl:site.import:{}#{}:{}:{}:{}",
            file.file_path, import.line, import.column, import.end_line, import.end_column
        );
        if !seen.insert(site.clone()) {
            continue;
        }
        let resolution = match import.resolution {
            WgslImportResolution::Local => "local",
            WgslImportResolution::Unresolved => "unresolved",
            WgslImportResolution::Uncaptured => "uncaptured",
            WgslImportResolution::Unparsed => "unparsed",
        };
        let mut attrs = json!({
            "importKind": "import",
            "resolution": resolution,
            "resolved": import.resolution == WgslImportResolution::Local,
            "specifier": import.specifier,
            "targetPath": import.target_path,
        });
        if let Some(target) = &import.target_file {
            attrs["targetFile"] = json!(target);
        }
        output.entity(EngineEntity {
            subkind: Some("import".to_owned()),
            text: Some(import.target_path.clone()),
            attrs: Some(attrs),
            ..entity(site.clone(), "site", at.clone())
        });
        output.contains(module, &site, &at);
        let Some(target) = import.target_file.as_deref().filter(|target| {
            import.resolution == WgslImportResolution::Local && *target != file.file_path
        }) else {
            continue;
        };
        let known = captured.contains(target);
        output.relation(EngineRelation {
            kind: "imports".to_owned(),
            from: module.to_owned(),
            to: known.then(|| module_id(target)),
            to_text: (!known).then(|| target.to_owned()),
            external: None,
            site: Some(site),
            provider: "wgsl".to_owned(),
            location: at,
            certainty: "syntax".to_owned(),
            resolved: true,
            attrs: Some(json!({
                "importKind": "import",
                "specifier": import.specifier,
                "targetFile": target,
                "targetPath": import.target_path,
                "typeOnly": false,
            })),
        });
    }
}
