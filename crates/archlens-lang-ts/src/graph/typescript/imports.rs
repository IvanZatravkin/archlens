mod served;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use archlens_tsrs::{TsSession, is_node_builtin, is_outside_package_target};
use archlens_types::{EngineSnapshot, ModuleTargetState};
use indexmap::IndexSet;
use serde_json::{Value, json};

use crate::ts_evidence::{declared_package_names, package_name_of};
use archlens_engine::snapshot::js_locale_cmp;
use archlens_types::ts_types::{
    EngineEntity, EngineLocation, ImportGap, TypeScriptCollectionOutput, UncertainImportSite,
};

use super::PROVIDER;
use super::names::{Names, Span, Syntax, at_span};
use super::sites::{attach_import_gap, limit, location, push_limit, relation, site};
use super::symbols::contain;
use super::{LimitScope, ProviderOutput};

/// The order arch-engine lists one file's imports in.
pub(super) fn kind_rank(kind: &str) -> Option<usize> {
    [
        "import",
        "re-export",
        "dynamic-import",
        "require",
        "type-import",
    ]
    .iter()
    .position(|k| *k == kind)
}

/// Where `syntax_of` files an import.
pub(super) fn syntax_key(span: &archlens_types::Span) -> Span {
    (
        span.file.clone(),
        span.line,
        span.column,
        span.end_line,
        span.end_column,
    )
}

struct Import<'a> {
    kind: &'static str,
    type_only: bool,
    runtime: bool,
    file: &'a str,
    at: EngineLocation,
    specifier: String,
    gap_reason: &'static str,
    detailed_gap_reason: Option<&'static str>,
    inferred_from: Option<&'static str>,
    workspace_external: bool,
}

impl Import<'_> {
    fn attrs(&self) -> Value {
        let mut attrs = json!({
            "importKind": self.kind,
            "specifier": self.specifier,
            "typeOnly": self.type_only,
        });
        if self.type_only && self.runtime {
            attrs["runtime"] = Value::Bool(true);
        }
        if let Some(route) = self.inferred_from {
            attrs["inferredFrom"] = json!(route);
        }
        attrs
    }
}

type InternalImport<'a> = (Import<'a>, Cow<'a, str>);
type UnresolvedImport<'a> = (Import<'a>, Option<&'a str>);

/// Import and re-export edges, external packages, and the imports that could not be followed.
pub(super) fn imports(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    facts: &TypeScriptCollectionOutput,
    syntax: &Syntax,
    names: &Names,
    rank: &HashMap<&str, usize>,
    output: &mut ProviderOutput,
) {
    let declared = declared_package_names(snapshot);
    let (mut internal, external, unresolved) =
        classify_imports(session, snapshot, facts, syntax, rank, &declared);
    internal.sort_by_key(|(import, _)| (rank.get(import.file).copied(), kind_rank(import.kind)));
    internal_imports(&internal, names, output);
    let has_packages = external_imports(&external, &declared, names, output);
    unresolved_imports(unresolved, output);
    input_errors(session, snapshot, names, has_packages, output);
}

fn classify_imports<'a>(
    session: &mut TsSession<'_>,
    snapshot: &EngineSnapshot,
    facts: &'a TypeScriptCollectionOutput,
    syntax: &Syntax,
    rank: &HashMap<&str, usize>,
    declared: &HashSet<String>,
) -> (
    Vec<InternalImport<'a>>,
    Vec<Import<'a>>,
    Vec<UnresolvedImport<'a>>,
) {
    let mut observations: Vec<_> = facts.evidence.module_sites.iter().collect();
    observations.sort_by_key(|observation| rank.get(observation.span.file.as_str()).copied());
    let served = served::PublicDir::read(session, snapshot, facts);

    let mut internal = Vec::new();
    let mut external = Vec::new();
    let mut unresolved = Vec::new();
    for observation in observations {
        let span = &observation.span;
        let Some(&(kind, _)) = syntax.imports().get(&syntax_key(span)) else {
            continue;
        };
        let specifier = observation.specifier.clone().unwrap_or_default();
        let target = &observation.target;
        let alias_workspace_missing = matches!(
            target.state,
            ModuleTargetState::External | ModuleTargetState::Unclassified
        ) && session.plain_specifier_maps_to_workspace(&specifier);
        let outside = is_outside_package_target(target, session.workspace_errors().is_empty());
        let dependency = if outside && target.state == ModuleTargetState::Unclassified {
            session.workspace_external(&span.file, &specifier, observation.runtime == Some(false))
        } else {
            None
        };
        let base_url_unknown = target.state == ModuleTargetState::Unclassified
            && session.has_base_url()
            && is_outside_package_target(target, true)
            && !declared.contains(&package_name_of(&specifier));
        let mut import = Import {
            kind,
            type_only: observation.kind == "type-import",
            runtime: observation.runtime == Some(true),
            file: &observation.span.file,
            at: at_span(&syntax_key(span)),
            inferred_from: None,
            workspace_external: dependency == Some(true),
            specifier,
            gap_reason: match target.state {
                ModuleTargetState::LocalMissing => "local-missing",
                ModuleTargetState::Dynamic => "computed",
                ModuleTargetState::Uncaptured => "uncaptured",
                _ if outside && dependency != Some(false) => "outside-package",
                _ => "unknown",
            },
            detailed_gap_reason: if alias_workspace_missing {
                Some("local-missing")
            } else {
                base_url_unknown.then_some("unknown")
            },
        };
        if target.state == ModuleTargetState::LocalMissing
            && kind == "dynamic-import"
            && let Some((source, route)) = served.resolve(&import.specifier, rank)
        {
            import.inferred_from = Some(route);
            internal.push((import, Cow::Owned(source)));
            continue;
        }
        if (target.state == ModuleTargetState::LocalMissing
            || (target.state == ModuleTargetState::Internal && !import.specifier.starts_with('.')))
            && let Some((source, route)) =
                session.inferred_source(import.file, &import.specifier, target.file.as_deref())
            && (!is_code_path(&source) || rank.contains_key(source.as_str()))
        {
            import.inferred_from = Some(route);
            internal.push((import, Cow::Owned(source)));
            continue;
        }
        match target.state {
            ModuleTargetState::LocalMissing
            | ModuleTargetState::Dynamic
            | ModuleTargetState::Uncaptured => {
                let uncaptured = (target.state == ModuleTargetState::Uncaptured)
                    .then_some(target.file.as_deref())
                    .flatten();
                unresolved.push((import, uncaptured));
            }
            ModuleTargetState::External | ModuleTargetState::Unclassified => external.push(import),
            ModuleTargetState::Internal => {
                if let Some(file) = target.file.as_deref() {
                    internal.push((import, Cow::Borrowed(file)));
                }
            }
        }
    }
    (internal, external, unresolved)
}

fn internal_imports(internal: &[InternalImport<'_>], names: &Names, output: &mut ProviderOutput) {
    for (import, target) in internal {
        let kind = if import.kind == "re-export" {
            "re-exports"
        } else {
            "imports"
        };
        let Some(from) = names.module(import.file) else {
            continue;
        };
        let mut edge = relation(
            kind,
            &from,
            names.module(target),
            import.at.clone(),
            if import.inferred_from.is_some() {
                "inferred"
            } else if is_code_path(target) {
                "compiler"
            } else {
                "syntax"
            },
        );
        if edge.to.is_none() {
            edge.to_text = Some(target.to_string());
            edge.to = served::generated(target, import.inferred_from, output);
        }
        edge.attrs = Some(import.attrs());
        output.relations.push(edge);
    }
}

fn external_imports(
    external: &[Import<'_>],
    declared: &HashSet<String>,
    names: &Names,
    output: &mut ProviderOutput,
) -> bool {
    let mut packages = HashSet::new();
    for import in external {
        let Some(from) = names.module(import.file) else {
            continue;
        };
        let specifier = &import.specifier;
        let package = package_name_of(specifier);
        let package_id = format!("{PROVIDER}:package:<external>#{package}@1:1");
        if packages.insert(package.clone()) {
            output.entities.push(EngineEntity {
                id: package_id.clone(),
                kind: "package".to_string(),
                subkind: Some("external".to_string()),
                provider: PROVIDER.to_string(),
                name: Some(package.clone()),
                qualified_name: Some(package.clone()),
                exported: None,
                location: location("<external>", 1, 1, None),
                certainty: "syntax".to_string(),
                text: None,
                attrs: Some(json!({ "external": true, "packageName": package })),
            });
        }
        let attrs = json!({
            "external": true,
            "importKind": import.kind,
            "packageName": package,
            "typeOnly": import.type_only,
        });
        let entity = site("import", import.at.clone(), Some(specifier.clone()), attrs);
        let id = entity.id.clone();
        let missing_package = !is_node_builtin(specifier)
            && !declared.contains(&package)
            && !import.workspace_external;
        if missing_package {
            output.limit_scopes.insert(
                output.limits.len(),
                LimitScope {
                    families: vec!["imports".to_string()],
                    subjects: Some(vec![id.clone()]),
                    paths: None,
                },
            );
            let mut missing = limit(
                "unresolved-import",
                format!(
                    "Import '{specifier}' is undeclared or could not be resolved in installed dependencies"
                ),
                Some(import.at.clone()),
                "imports",
            );
            missing.type_only = Some(import.type_only);
            attach_import_gap(
                &mut missing,
                import.at.clone(),
                specifier.clone(),
                import.gap_reason,
                import.runtime,
            );
            push_limit(output, missing, &[]);
        }
        if let Some(reason) = import
            .detailed_gap_reason
            .or_else(|| (missing_package && import.gap_reason == "unknown").then_some("unknown"))
        {
            output.uncertain_import_sites.insert(
                id.clone(),
                UncertainImportSite {
                    gap: ImportGap {
                        specifier: specifier.clone(),
                        reason: reason.to_string(),
                        location: import.at.clone(),
                        runtime: import.runtime,
                    },
                    detailed_only: !missing_package,
                },
            );
        }
        output.entities.push(entity);
        contain(output, from.clone(), &id, &import.at);
        let kind = if import.kind == "re-export" {
            "re-exports"
        } else {
            "imports"
        };
        let mut edge = relation(kind, &from, Some(package_id), import.at.clone(), "syntax");
        edge.external = Some(true);
        edge.site = Some(id);
        let mut attrs = import.attrs();
        attrs["packageName"] = json!(package);
        attrs["targetName"] = json!(package);
        edge.attrs = Some(attrs);
        output.relations.push(edge);
    }
    !packages.is_empty()
}

fn unresolved_imports(unresolved: Vec<UnresolvedImport<'_>>, output: &mut ProviderOutput) {
    for (import, target) in unresolved {
        let at = Some(location(import.file, import.at.line, 0, None));
        let mut missing = match target {
            None => limit(
                "unresolved-import",
                format!("import '{}' did not resolve", import.specifier),
                at,
                "imports",
            ),
            Some(file) => limit(
                "uncaptured",
                format!("{file} is present in the snapshot inventory but was not collected"),
                at,
                "imports",
            ),
        };
        missing.type_only = Some(import.type_only);
        missing.target_file = target.map(str::to_string);
        attach_import_gap(
            &mut missing,
            import.at.clone(),
            import.specifier.clone(),
            import.gap_reason,
            import.runtime,
        );
        let families: &[&str] = if target.is_none() { &["imports"] } else { &[] };
        push_limit(output, missing, families);
    }
}

/// `/\.[cm]?[jt]sx?$/iu`: an import target that is code, not a resource.
pub(super) fn is_code_path(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, extension)| {
        [
            "ts", "tsx", "js", "jsx", "cts", "mts", "cjs", "mjs", "ctsx", "mtsx", "cjsx", "mjsx",
        ]
        .iter()
        .any(|code| extension.eq_ignore_ascii_case(code))
    })
}

/// A root manifest that is not JSON leaves every package undeclared, and a workspace file that
/// can't be read leaves members unknown.
fn input_errors(
    session: &TsSession<'_>,
    snapshot: &EngineSnapshot,
    names: &Names,
    has_packages: bool,
    output: &mut ProviderOutput,
) {
    let manifest = snapshot.files.get("package.json").and_then(|text| {
        let error = serde_json::from_str::<Value>(text).err()?;
        Some(("package.json".to_string(), error.to_string()))
    });
    let workspace = session
        .workspace_errors()
        .iter()
        .filter_map(|error| Some((error.file.clone()?, error.detail.clone())));
    let errors: IndexSet<(String, String)> = manifest.into_iter().chain(workspace).collect();
    let mut modules: Vec<String> = names.module_files();
    modules.sort_by(|a, b| js_locale_cmp(a, b));
    for (file, detail) in errors {
        let mut paths = modules.clone();
        if !paths.contains(&file) {
            paths.push(file.clone());
        }
        if has_packages {
            paths.push("<external>".to_string());
        }
        output.limit_scopes.insert(
            output.limits.len(),
            LimitScope {
                families: vec!["imports".to_string()],
                subjects: None,
                paths: Some(paths),
            },
        );
        let mut broken = limit(
            "parse-error",
            detail,
            Some(location(&file, 0, 0, None)),
            "imports",
        );
        broken.target_file = Some(file);
        push_limit(output, broken, &["imports"]);
    }
}
