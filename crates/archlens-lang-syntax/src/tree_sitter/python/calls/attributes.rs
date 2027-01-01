use archlens_types::ts_types::EngineRelation;
use indexmap::IndexMap;

use super::super::extract_scopes::Call;
use super::super::imports::{Bound, Meaning, ModuleRef, Resolver};
use super::selection::{Site, counted, explained, rejection};

/// The relation an unusable import binding forces on the call.
pub(super) fn import_failure(
    site: &Site<'_>,
    text: &str,
    binding: &Bound,
) -> Option<EngineRelation> {
    let why = match &binding.meaning {
        Meaning::Conditional(detail) => explained("conditional-import", detail.clone()),
        Meaning::Reassigned(detail) => explained("reassigned", detail.clone()),
        Meaning::Ambiguous {
            detail,
            candidate_count,
        } => counted("ambiguous", Some(detail.clone()), *candidate_count),
        Meaning::Unresolved(detail) => explained("unresolved", detail.clone()),
        _ => return None,
    };
    Some(site.failed(text, why))
}

pub(super) fn attribute_import(
    resolver: &Resolver<'_>,
    site: &Site<'_>,
    call: &Call,
    bindings: &[&Bound],
    receiver: &[String],
) -> EngineRelation {
    let text = call.text.as_str();
    if let Some(rejected) = bindings
        .iter()
        .find_map(|binding| import_failure(site, text, binding))
    {
        return rejected;
    }
    // The longest bound prefix of the receiver wins; equal targets count once.
    let mut matches: Vec<(usize, String, Option<&ModuleRef>)> = Vec::new();
    for binding in bindings {
        let (prefix, identity, module) = match &binding.meaning {
            Meaning::Module { target, prefix } => {
                let identity = match target {
                    ModuleRef::File(file) => format!("module:{file}"),
                    ModuleRef::Directory(dir) => format!("namespace:{dir}"),
                };
                (prefix, identity, Some(target))
            }
            Meaning::External { specifier, prefix } => {
                (prefix, format!("external:{specifier}"), None)
            }
            _ => continue,
        };
        if receiver.starts_with(prefix) {
            matches.push((prefix.len(), identity, module));
        }
    }
    let Some(longest) = matches.iter().map(|(length, ..)| *length).max() else {
        return site.failed(text, rejection("dispatch"));
    };
    let best: IndexMap<String, Option<&ModuleRef>> = matches
        .into_iter()
        .filter(|(length, ..)| *length == longest)
        .map(|(_, identity, module)| (identity, module))
        .collect();
    if best.len() > 1 {
        let detail = "multiple module prefixes match the call".to_string();
        return site.failed(text, counted("ambiguous", Some(detail), best.len()));
    }
    let file = match best.values().next() {
        Some(None) => return site.external(text),
        Some(Some(ModuleRef::File(file))) if receiver.len() == longest => file,
        _ => return site.failed(text, rejection("dispatch")),
    };
    match call.chain.last() {
        Some(member) => site.symbol(text, &resolver.module_member(file, member)),
        None => site.failed(text, rejection("dispatch")),
    }
}
