use archlens_types::languages::is_declaration_file;
use archlens_types::ts_types::{EngineEntity, EngineRelation};
use indexmap::IndexSet;

use crate::engine_symbol::{matches_entity_qualified_name, strip_package_prefix};

use super::index::{
    CONCRETE_CALLABLE_SUBKINDS, CallSideIndex, NON_CONCRETE_PARENT_SUBKINDS, attr,
    position_in_span, subkind,
};
use super::scope::{BoxScopeResult, entity_owned_by_scope, owns_location};

/// The file and symbol of a `file#symbol` target text.
fn to_text_parts(to_text: Option<&str>) -> (Option<&str>, Option<&str>) {
    match to_text.filter(|text| !text.is_empty()) {
        None => (None, None),
        Some(text) => match text.split_once('#') {
            None => (None, Some(text)),
            Some((file, symbol)) => (Some(file), Some(symbol)),
        },
    }
}

fn symbol_matches_entity(symbol_path: &str, entity: &EngineEntity) -> bool {
    let Some(qualified) = entity
        .qualified_name
        .as_deref()
        .or(entity.name.as_deref())
        .filter(|name| !name.is_empty())
    else {
        return false;
    };
    let names = |prefix: &str| {
        symbol_path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
    };
    if names(qualified) || Some(symbol_path) == entity.name.as_deref() {
        return true;
    }
    entity
        .qualified_name
        .as_deref()
        .and_then(|name| strip_package_prefix(entity, name))
        .is_some_and(|stripped| names(&stripped))
}

pub(super) fn target_matches_box(
    relation: &EngineRelation,
    box_id: &str,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
) -> bool {
    let Some(scope) = scopes.boxes.get(box_id) else {
        return false;
    };
    if let Some(to) = relation.to.as_deref() {
        return entity_owned_by_scope(to, scope)
            || index
                .entities_by_id
                .get(to)
                .is_some_and(|target| owns_location(&target.location, scope));
    }
    if relation.external == Some(true) {
        return false;
    }

    let (text_file, text_symbol) = to_text_parts(relation.to_text.as_deref());
    let Some(target_file) = attr(relation, "targetFile")
        .or(text_file)
        .filter(|file| !file.is_empty())
    else {
        return false;
    };
    if !scope.files.contains(target_file) {
        return false;
    }

    if let Some(symbol) = text_symbol
        .or_else(|| attr(relation, "targetName"))
        .filter(|symbol| !symbol.is_empty())
    {
        let declarations = index.declarations_by_file.get(target_file);
        if let Some(declaration) = declarations
            .into_iter()
            .flatten()
            .find(|d| symbol_matches_entity(symbol, d))
        {
            return entity_owned_by_scope(&declaration.id, scope);
        }
        // A sibling box that owns a narrower entity of this name keeps it.
        for (other_id, other) in &scopes.boxes {
            if other_id == box_id || !other.files.contains(target_file) {
                continue;
            }
            let claimed = other.entity_ids.iter().any(|id| {
                !other.subtracted_entity_ids.contains(id)
                    && index.entities_by_id.get(id.as_str()).is_some_and(|entity| {
                        entity.location.file == target_file && symbol_matches_entity(symbol, entity)
                    })
            });
            if claimed {
                return false;
            }
        }
    }

    scope.is_module_level || scope.ranges.iter().any(|r| r.file == target_file)
}

fn find_concrete_entity_by_target<'e>(
    relation: &EngineRelation,
    index: &CallSideIndex<'e>,
) -> Option<&'e EngineEntity> {
    if let Some(to) = relation.to.as_deref() {
        return index.entities_by_id.get(to).copied();
    }
    if relation.external == Some(true) {
        return None;
    }
    let (text_file, text_symbol) = to_text_parts(relation.to_text.as_deref());
    let target_file = attr(relation, "targetFile")
        .or(text_file)
        .filter(|file| !file.is_empty())?;
    let symbol = text_symbol.filter(|symbol| !symbol.is_empty())?;
    let mut found = index
        .declarations_by_file
        .get(target_file)
        .into_iter()
        .flatten()
        .filter(|d| matches_entity_qualified_name(d, symbol));
    let first = found.next()?;
    found.next().is_none().then_some(*first)
}

pub(super) fn is_concrete_callable_outside_to_box(
    relation: &EngineRelation,
    index: &CallSideIndex<'_>,
) -> bool {
    if !relation.resolved || relation.certainty != "compiler" || relation.external == Some(true) {
        return false;
    }
    let Some(target) = find_concrete_entity_by_target(relation, index) else {
        return false;
    };
    if is_declaration_file(&target.location.file) {
        return false;
    }
    if relation.kind == "constructs" && subkind(target) == "class" {
        return !index.abstract_class_ids.contains(target.id.as_str());
    }
    if !CONCRETE_CALLABLE_SUBKINDS.contains(&subkind(target)) {
        return false;
    }

    let mut ancestor_id = index.contains_parent.get(target.id.as_str()).copied();
    let mut visited = IndexSet::new();
    while let Some(id) = ancestor_id.filter(|id| visited.insert(*id)) {
        let Some(ancestor) = index.entities_by_id.get(id) else {
            break;
        };
        if NON_CONCRETE_PARENT_SUBKINDS.contains(&subkind(ancestor))
            || (subkind(target) == "method"
                && index.abstract_class_ids.contains(ancestor.id.as_str()))
        {
            return false;
        }
        ancestor_id = index.contains_parent.get(id).copied();
    }
    true
}

pub(super) fn has_indirect_callback_reference(
    site: &EngineRelation,
    to_box_id: &str,
    index: &CallSideIndex<'_>,
    scopes: &BoxScopeResult,
    own_target: Option<&EngineRelation>,
) -> bool {
    let references = index.references_by_file.get(site.location.file.as_str());
    for reference in references.into_iter().flatten() {
        if !position_in_span(&site.location, &reference.location) {
            continue;
        }
        // JSX tags also appear as references; the render target is not an indirect callback.
        if own_target.is_some_and(|own| match &reference.to {
            Some(to) => own.to.as_ref() == Some(to),
            None => own.to.is_none() && reference.to_text == own.to_text,
        }) {
            continue;
        }
        // The callee identifier starts where the call expression starts.
        if reference.location.line == site.location.line
            && reference.location.column == site.location.column
        {
            continue;
        }
        if !reference.resolved || target_matches_box(reference, to_box_id, index, scopes) {
            return true;
        }
        let entity = reference
            .to
            .as_deref()
            .and_then(|to| index.entities_by_id.get(to));
        if entity.is_some_and(|e| CONCRETE_CALLABLE_SUBKINDS.contains(&subkind(e))) {
            return true;
        }
    }
    false
}
