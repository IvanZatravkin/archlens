use super::super::extract_imports::{Import, ImportKind};
use super::super::extract_scopes::{Binding, BindingKind};
use super::super::roots::Target;
use super::{Bound, Failure, Meaning, ModuleRef, Symbol};
use archlens_types::ts_types::EngineEntity;

pub(super) struct ImportedMember {
    pub(super) symbol: Symbol,
    pub(super) submodule: Option<Target>,
}

impl ImportedMember {
    pub(super) fn symbol(symbol: Symbol) -> Self {
        Self {
            symbol,
            submodule: None,
        }
    }
}

pub(super) fn failed(reason: &'static str, detail: impl Into<String>) -> Failure {
    Failure {
        reason,
        detail: detail.into(),
        candidate_count: None,
    }
}

fn ambiguous(detail: String, candidate_count: usize) -> Failure {
    Failure {
        candidate_count: Some(candidate_count),
        ..failed("ambiguous", detail)
    }
}

pub(super) fn target_failure(target: &Target) -> Symbol {
    Symbol::Failed(match target {
        Target::Ambiguous {
            candidate_count,
            detail,
        } => ambiguous(detail.clone(), *candidate_count),
        Target::Unresolved { detail } => failed("unresolved", detail.clone()),
        _ => failed("unresolved", "module target is not a symbol"),
    })
}

pub(super) fn add_binding(
    bindings: &mut Vec<Bound>,
    entry: &Import,
    target: &Target,
    prefix: Vec<String>,
) {
    let meaning = if entry.conditional {
        Meaning::Conditional("import is conditional".to_string())
    } else {
        match target {
            Target::Module { file, .. } => Meaning::Module {
                target: ModuleRef::File(file.clone()),
                prefix,
            },
            Target::Namespace { dir, .. } => Meaning::Module {
                target: ModuleRef::Directory(dir.clone()),
                prefix,
            },
            Target::External { specifier } => Meaning::External {
                specifier: specifier.clone(),
                prefix,
            },
            Target::Ambiguous {
                candidate_count,
                detail,
            } => Meaning::Ambiguous {
                detail: detail.clone(),
                candidate_count: *candidate_count,
            },
            Target::Unresolved { detail } => Meaning::Unresolved(detail.clone()),
        }
    };
    bindings.push(Bound::new(entry, meaning));
}

/// The names the source binds as a prefix: `import a.b` is reached as `a.b`.
pub(super) fn default_prefix(entry: &Import) -> Vec<String> {
    if entry.kind == ImportKind::Import && entry.alias.is_none() {
        entry
            .full_module_path
            .split('.')
            .map(str::to_string)
            .collect()
    } else {
        vec![entry.bound_name.clone()]
    }
}

pub(super) enum Lookup<'a> {
    Symbol(Symbol),
    Reexport(&'a Import),
}

pub(super) fn lookup<'a>(
    module_file: &str,
    name: &str,
    bindings: &[Binding],
    imports: &'a [Import],
    star: i64,
    entities: Option<&[&EngineEntity]>,
) -> Lookup<'a> {
    let fail = |reason, detail: String| Symbol::Failed(failed(reason, detail));
    let bindings: Vec<_> = bindings.iter().filter(|b| b.name == name).collect();
    let imports: Vec<&Import> = imports
        .iter()
        .filter(|i| i.bound_name == name && i.scope_id == "module")
        .collect();
    let definitions: Vec<_> = bindings
        .iter()
        .filter(|b| matches!(b.kind, BindingKind::Def | BindingKind::Class))
        .collect();
    let writes = bindings.iter().any(|b| {
        matches!(
            b.kind,
            BindingKind::Assign | BindingKind::Del | BindingKind::Loop
        )
    });
    let has_import = bindings.iter().any(|b| b.kind == BindingKind::Import)
        || imports.iter().any(|i| i.kind == ImportKind::From);
    if (!definitions.is_empty() || has_import) && writes {
        return Lookup::Symbol(fail(
            "reassigned",
            format!("module member '{name}' is rebound in '{module_file}'"),
        ));
    }
    if bindings.iter().any(|b| b.conditional) || imports.iter().any(|i| i.conditional) {
        return Lookup::Symbol(fail(
            "conditional-import",
            format!("module member '{name}' is conditional in '{module_file}'"),
        ));
    }
    if star >= 0 && bindings.iter().any(|b| b.order < star) {
        return Lookup::Symbol(fail(
            "star-import",
            format!("module member '{name}' is shadowed by a star import in '{module_file}'"),
        ));
    }
    if !definitions.is_empty() && has_import {
        return Lookup::Symbol(fail(
            "ambiguous",
            format!("module member '{name}' has both a declaration and import in '{module_file}'"),
        ));
    }
    if bindings.is_empty() && imports.is_empty() {
        return Lookup::Symbol(if star >= 0 {
            fail(
                "star-import",
                format!("module member '{name}' may come from a star import in '{module_file}'"),
            )
        } else {
            fail(
                "unresolved",
                format!("module member '{name}' is not bound in '{module_file}'"),
            )
        });
    }
    if definitions.is_empty() && !has_import && writes {
        return Lookup::Symbol(fail(
            "dynamic",
            format!("module member '{name}' is assigned dynamically in '{module_file}'"),
        ));
    }
    if !definitions.is_empty() {
        let found: Vec<&&EngineEntity> = entities
            .into_iter()
            .flatten()
            .filter(|entity| {
                entity.kind == "declaration"
                    && matches!(entity.subkind.as_deref(), Some("function" | "class"))
                    && entity.name.as_deref() == Some(name)
                    && definitions.iter().any(|d| d.line == entity.location.line)
            })
            .collect();
        return Lookup::Symbol(match found.as_slice() {
            [entity] => Symbol::Resolved {
                file: module_file.to_string(),
                name: name.to_string(),
                entity_id: entity.id.clone(),
                qualified_name: entity.qualified_name.clone(),
            },
            [] => fail(
                "unresolved",
                format!("module member '{name}' has no declaration entity in '{module_file}'"),
            ),
            many => Symbol::Failed(ambiguous(
                format!("module member '{name}' has multiple declarations in '{module_file}'"),
                many.len(),
            )),
        });
    }
    let explicit: Vec<&Import> = imports
        .iter()
        .copied()
        .filter(|i| i.kind == ImportKind::From && i.imported_name.is_some())
        .collect();
    match explicit.as_slice() {
        [entry] => Lookup::Reexport(entry),
        [] => Lookup::Symbol(fail(
            "unresolved",
            format!("module member '{name}' is not a static re-export in '{module_file}'"),
        )),
        many => Lookup::Symbol(Symbol::Failed(ambiguous(
            format!("module member '{name}' has multiple imports in '{module_file}'"),
            many.len(),
        ))),
    }
}

pub(super) fn namespace_member(name: &str, dir: &str, submodule: Target) -> ImportedMember {
    if submodule.is_local() {
        ImportedMember {
            symbol: Symbol::Failed(failed(
                "unresolved",
                format!("'{name}' is a submodule of namespace '{dir}'"),
            )),
            submodule: Some(submodule),
        }
    } else {
        ImportedMember::symbol(target_failure(&submodule))
    }
}

pub(super) fn package_member(name: &str, symbol: Symbol, submodule: Target) -> ImportedMember {
    if !submodule.is_local() {
        return ImportedMember::symbol(symbol);
    }
    let symbol = match symbol {
        Symbol::Resolved { .. } | Symbol::External { .. } => Symbol::Failed(ambiguous(
            format!("'{name}' is both a package symbol and submodule"),
            2,
        )),
        Symbol::Failed(failure) if failure.reason == "ambiguous" => Symbol::Failed(ambiguous(
            format!("'{name}' is both a package symbol and submodule"),
            2,
        )),
        Symbol::Failed(failure) if failure.reason == "unresolved" => Symbol::Failed(failed(
            "unresolved",
            format!("'{name}' is a submodule, not a package symbol"),
        )),
        other => other,
    };
    ImportedMember {
        symbol,
        submodule: Some(submodule),
    }
}
