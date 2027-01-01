//! arch-engine `tree-sitter/python/calls`: what each call site reaches, or why that is unknown.

mod attributes;
mod selection;

use std::collections::HashMap;

use self::selection::{Rejection, Site, counted, explained, rejection};
use super::Extracted;
use super::builtins::is_builtin;
use super::extract_imports::{Import, ImportKind, SiteKey};
use super::extract_scopes::{Binding, BindingKind, Call, CalleeKind, Scope, ScopeKind, Scopes};
use super::imports::{Bound, Meaning, Resolver};
use archlens_types::ts_types::{EngineEntity, EngineRelation};

fn parent_of<'s>(scopes: &'s Scopes, scope: &Scope) -> Option<&'s Scope> {
    scope.parent_id.as_ref().and_then(|id| scopes.get(id))
}

fn lookup<'s>(
    scopes: &'s Scopes,
    start: &str,
    name: &str,
) -> Option<(&'s Scope, Vec<&'s Binding>)> {
    let named = |scope: &'s Scope| -> Vec<&'s Binding> {
        scope.bindings.iter().filter(|b| b.name == name).collect()
    };
    let mut scope = scopes.get(start);
    let mut nonlocal_only = false;
    while let Some(current) = scope {
        let is_module = current.kind == ScopeKind::Module;
        if nonlocal_only && is_module {
            return None;
        }
        if current.globals.contains(name) {
            let module = scopes.get("module")?;
            let bindings = named(module);
            return (!bindings.is_empty()).then_some((module, bindings));
        }
        if current.nonlocals.contains(name) {
            nonlocal_only = true;
            scope = parent_of(scopes, current);
            while let Some(outer) = scope {
                if outer.kind.is_function() {
                    break;
                }
                scope = parent_of(scopes, outer);
            }
            continue;
        }
        if current.kind != ScopeKind::Class || current.id == start {
            let bindings = named(current);
            if !bindings.is_empty() {
                return Some((current, bindings));
            }
        }
        if is_module {
            return None;
        }
        scope = parent_of(scopes, current);
    }
    None
}

fn bound_imports<'b>(bound: &'b [Bound], scope_id: &str, name: &str) -> Vec<&'b Bound> {
    bound
        .iter()
        .filter(|b| b.scope_id == scope_id && b.name == name)
        .collect()
}

fn bare_import(
    site: &Site<'_>,
    call: &Call,
    scope_id: &str,
    name: &str,
    bound: &[Bound],
    entries: &[Import],
) -> EngineRelation {
    let text = call.text.as_str();
    let imports = bound_imports(bound, scope_id, name);
    let from_import = entries
        .iter()
        .any(|e| e.scope_id == scope_id && e.bound_name == name && e.kind == ImportKind::From);
    let all_modules = imports
        .iter()
        .all(|b| matches!(b.meaning, Meaning::Module { .. } | Meaning::External { .. }));
    if imports.len() > 1 && !from_import && all_modules {
        return site.failed(text, rejection("unresolved"));
    }
    let &[binding] = imports.as_slice() else {
        let why = if imports.is_empty() {
            rejection("unresolved")
        } else {
            let detail = "multiple resolved import bindings".to_string();
            counted("ambiguous", Some(detail), imports.len())
        };
        return site.failed(text, why);
    };
    if let Some(rejected) = attributes::import_failure(site, text, binding) {
        return rejected;
    }
    match &binding.meaning {
        Meaning::FromSymbol(symbol) => site.symbol(text, symbol),
        Meaning::External { .. } if from_import => site.external(text),
        _ => site.failed(text, rejection("unresolved")),
    }
}

struct File<'a> {
    name: &'a str,
    scopes: &'a Scopes,
    imports: &'a [Import],
    bound: Option<&'a [Bound]>,
    entities: &'a [&'a EngineEntity],
}

impl File<'_> {
    fn bare(&self, site: &Site<'_>, call: &Call) -> EngineRelation {
        let text = call.text.as_str();
        let Some(name) = call.chain.first().map(String::as_str) else {
            return site.failed(text, rejection("unresolved"));
        };
        let Some((scope, bindings)) = lookup(self.scopes, &call.scope_id, name) else {
            let module = self.scopes.get("module");
            if module.is_some_and(|module| selection::star_applies(module, &[], call.order)) {
                return site.failed(text, rejection("star-import"));
            }
            return if is_builtin(name) {
                site.outside(name, "builtin")
            } else {
                site.failed_named(text, rejection("unresolved"), Some(name))
            };
        };
        let binding = match selection::choose(scope, &bindings, false, call.order) {
            Ok(binding) => binding,
            Err(why) => return site.failed(text, why),
        };
        if binding.kind == BindingKind::Import {
            let bound = self.bound.unwrap_or_default();
            return bare_import(site, call, &scope.id, name, bound, self.imports);
        }
        let candidates: Vec<&&EngineEntity> = self
            .entities
            .iter()
            .filter(|entity| {
                entity.kind == "declaration"
                    && matches!(entity.subkind.as_deref(), Some("function" | "class"))
                    && entity.name.as_deref() == Some(binding.name.as_str())
                    && entity.location.line == binding.line
                    && entity.location.column == binding.column
            })
            .collect();
        match candidates.as_slice() {
            [entity] => {
                let target = entity.name.as_deref().unwrap_or(name);
                let qualified = entity.qualified_name.as_deref().unwrap_or(target);
                site.target(&entity.id, self.name, target, qualified)
            }
            [] => site.failed(text, rejection("unresolved")),
            many => {
                let detail = "multiple declaration entities match the binding".to_string();
                site.failed(text, counted("ambiguous", Some(detail), many.len()))
            }
        }
    }

    fn attribute(&self, resolver: &Resolver<'_>, site: &Site<'_>, call: &Call) -> EngineRelation {
        let text = call.text.as_str();
        let dispatch = |detail: Option<&str>| {
            let why = Rejection {
                detail: detail.map(str::to_string),
                ..rejection("dispatch")
            };
            site.failed(text, why)
        };
        let value = || dispatch(Some("method call on value cannot be statically resolved"));
        let Some(name) = call.chain.first().map(String::as_str) else {
            return dispatch(None);
        };
        if name == "self" || name == "cls" {
            return dispatch(Some("method call on self/cls requires class hierarchy"));
        }
        let Some((scope, bindings)) = lookup(self.scopes, &call.scope_id, name) else {
            let module = self.scopes.get("module");
            return if module.is_some_and(|module| selection::star_applies(module, &[], call.order))
            {
                site.failed(text, rejection("star-import"))
            } else {
                dispatch(None)
            };
        };
        if bindings.iter().any(|b| b.kind != BindingKind::Import) {
            return value();
        }
        match selection::choose(scope, &bindings, true, call.order) {
            Err(why) if matches!(why.reason, "dynamic" | "unresolved") => return value(),
            Err(why) => return site.failed(text, why),
            Ok(binding) if binding.kind != BindingKind::Import => return value(),
            Ok(_) => {}
        }
        let Some(bound) = self.bound else {
            let callee = call.chain.last().map(String::as_str);
            return site.failed_named(text, rejection("unresolved"), callee);
        };
        let receiver = &call.chain[..call.chain.len() - 1];
        attributes::attribute_import(
            resolver,
            site,
            call,
            &bound_imports(bound, &scope.id, name),
            receiver,
        )
    }
}

pub(super) fn resolve_file(
    resolver: &Resolver<'_>,
    name: &str,
    extracted: Option<&Extracted>,
    bound: Option<&[Bound]>,
    entities: &[&EngineEntity],
    relations: &mut Vec<EngineRelation>,
) {
    let calls: HashMap<SiteKey, &Call> = extracted
        .iter()
        .flat_map(|e| &e.calls)
        .map(|call| (call.site, call))
        .collect();
    let file = extracted.map(|e| File {
        name,
        scopes: &e.scopes,
        imports: &e.imports,
        bound,
        entities,
    });
    for &entity in entities {
        if entity.kind != "site" || entity.subkind.as_deref() != Some("call") {
            continue;
        }
        let at = &entity.location;
        let key = (
            at.line,
            at.column,
            at.end_line.unwrap_or(at.line),
            at.end_column.unwrap_or(at.column),
        );
        let site = Site(entity);
        let relation = match (calls.get(&key), &file) {
            (Some(call), Some(file)) => match call.kind {
                CalleeKind::Dynamic => site.failed(
                    &call.text,
                    explained(
                        "dynamic",
                        "dynamic call expression cannot be statically resolved",
                    ),
                ),
                CalleeKind::Attribute => file.attribute(resolver, &site, call),
                CalleeKind::Bare => file.bare(&site, call),
            },
            _ => {
                let text = entity.text.as_deref().or(entity.name.as_deref());
                site.failed(text.unwrap_or(""), rejection("unresolved"))
            }
        };
        relations.push(relation);
    }
}
