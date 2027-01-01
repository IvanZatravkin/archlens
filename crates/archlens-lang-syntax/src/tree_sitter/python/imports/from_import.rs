use super::super::extract_imports::{Import, ImportKind};
use super::super::roots::Target;
use super::{ImportedMember, Meaning, Symbol};

pub(super) fn search(
    base: &Target,
    entry: &Import,
    lookup: impl FnOnce(&Target, &str) -> ImportedMember,
) -> Option<(ImportedMember, bool)> {
    if !base.is_local() {
        return None;
    }
    let name = entry.imported_name.as_deref().unwrap_or_default();
    let imported = lookup(base, name);
    let is_submodule = imported.submodule.is_some()
        && matches!(&imported.symbol, Symbol::Failed(f) if f.reason == "unresolved");
    Some((imported, is_submodule))
}

pub(super) fn meaning(entry: &Import, is_submodule: bool, symbol: Symbol) -> Option<Meaning> {
    if entry.conditional {
        return Some(Meaning::Conditional("import is conditional".to_string()));
    }
    if is_submodule {
        return None;
    }
    Some(match symbol {
        Symbol::External { specifier } => Meaning::External {
            specifier,
            prefix: vec![entry.bound_name.clone()],
        },
        Symbol::Failed(failure) => match failure.reason {
            "ambiguous" => Meaning::Ambiguous {
                detail: failure.detail,
                candidate_count: failure.candidate_count.unwrap_or(2),
            },
            "conditional-import" => Meaning::Conditional(failure.detail),
            "reassigned" => Meaning::Reassigned(failure.detail),
            _ => Meaning::FromSymbol(Symbol::Failed(failure)),
        },
        resolved => Meaning::FromSymbol(resolved),
    })
}

pub(super) fn specifier(entry: &Import) -> String {
    if entry.kind == ImportKind::Import {
        entry.full_module_path.clone()
    } else {
        format!("{}{}", ".".repeat(entry.dots), entry.module_path)
    }
}
