use std::collections::HashSet;

use indexmap::IndexSet;

use super::sites::{Imported, ModNode, RawCall, RawUse, Target, use_name};
use super::targets::{Context, Prefix, imported_origin, scope_chain};
use super::{CallResolution, Outcome};

#[derive(Default)]
struct Matches {
    items: IndexSet<(String, String)>,
    external: bool,
}

impl Matches {
    fn merge(&mut self, other: Matches) {
        self.items.extend(other.items);
        self.external |= other.external;
    }

    fn choose(mut self) -> Outcome {
        let count = self.items.len() + usize::from(self.external);
        if count > 1 {
            Outcome::Ambiguous(count)
        } else if self.external {
            Outcome::External
        } else {
            match self.items.pop() {
                Some((file, name)) => Outcome::Resolved { file, name },
                None => Outcome::Unresolved,
            }
        }
    }
}

struct Calls<'context, 'nodes, 'node, 'cargo> {
    context: &'context Context<'cargo>,
    nodes: &'nodes [&'node ModNode],
}

impl Calls<'_, '_, '_, '_> {
    fn glob_exports(&self, at: usize, name: &str, seen: &mut HashSet<(usize, String)>) -> Matches {
        let mut found = Matches::default();
        if !seen.insert((at, name.to_string())) {
            return found;
        }
        let node = self.nodes[at];
        if node.has_local_decl(name) || node.has_exported_macro(name) {
            found
                .items
                .insert((node.file().to_string(), name.to_string()));
        }
        found.external |= node.reexports_external(name);
        if let Some(imported) = node.imported(name).filter(|imp| !imp.is_module) {
            let target = self.nodes[imported.target];
            match imported_origin(self.nodes, imported.target, &imported.item_name) {
                Some(origin) if origin.unverified => {
                    found.merge(self.glob_exports(origin.origin, &origin.item, seen));
                }
                Some(origin) => {
                    found
                        .items
                        .insert((self.nodes[origin.origin].file().to_string(), origin.item));
                }
                None => {
                    found.external |= target.reexports_external(&imported.item_name);
                }
            }
        }
        for raw in node
            .uses()
            .iter()
            .filter(|raw| raw.public && raw.is_wildcard)
        {
            self.glob_use(at, raw, name, seen, &mut found);
        }
        found
    }

    fn glob_use(
        &self,
        at: usize,
        raw: &RawUse,
        name: &str,
        seen: &mut HashSet<(usize, String)>,
        found: &mut Matches,
    ) {
        match self
            .context
            .resolve(self.nodes, at, &raw.segments, &raw.scope)
        {
            Target::External => found.external = true,
            Target::Module(target) => found.merge(self.glob_exports(target, name, seen)),
            Target::Item { .. } | Target::Unverified { .. } | Target::Unresolved(_) => {}
        }
    }

    fn exports_of(&self, at: usize, name: &str) -> Matches {
        self.glob_exports(at, name, &mut HashSet::new())
    }

    /// What an imported item stands for, when the import reaches it through `target`.
    fn follow(&self, imported: &Imported) -> Option<Matches> {
        let origin = imported_origin(self.nodes, imported.target, &imported.item_name);
        if imported.unverified || origin.as_ref().is_some_and(|origin| origin.unverified) {
            let (base, item) = origin.map_or_else(
                || (imported.target, imported.item_name.clone()),
                |origin| (origin.origin, origin.item),
            );
            return Some(self.exports_of(base, &item));
        }
        origin.map(|origin| {
            let mut found = Matches::default();
            found
                .items
                .insert((self.nodes[origin.origin].file().to_string(), origin.item));
            found
        })
    }

    fn bare_name(&self, at: usize, name: &str, scope: &str) -> Outcome {
        let node = self.nodes[at];
        if node.has_local_decl(name) || node.has_exported_macro(name) {
            return Outcome::Resolved {
                file: node.file().to_string(),
                name: name.to_string(),
            };
        }
        let external = |imported: &Imported| {
            self.nodes[imported.target].reexports_external(&imported.item_name)
        };
        let scopes: Vec<&str> = scope_chain(scope).collect();
        let local = scopes
            .iter()
            .find_map(|scope| node.scoped_imported(scope, name));
        if let Some(imported) = local {
            return match self.follow(imported) {
                Some(found) => found.choose(),
                None if external(imported) => Outcome::External,
                None => Outcome::Unresolved,
            };
        }
        if let Some(imported) = node.imported(name).filter(|imp| !imp.is_module) {
            return self
                .follow(imported)
                .unwrap_or_else(|| Matches {
                    external: external(imported),
                    ..Matches::default()
                })
                .choose();
        }
        let exact_external = node.uses().iter().any(|raw| {
            !raw.is_wildcard
                && use_name(raw) == Some(name)
                && scopes.contains(&raw.scope.as_str())
                && matches!(
                    self.context
                        .resolve(self.nodes, at, &raw.segments, &raw.scope),
                    Target::External
                )
        });
        if exact_external {
            return Outcome::External;
        }
        let mut found = Matches::default();
        for raw in node
            .uses()
            .iter()
            .filter(|raw| raw.is_wildcard && scopes.contains(&raw.scope.as_str()))
        {
            match self
                .context
                .resolve(self.nodes, at, &raw.segments, &raw.scope)
            {
                Target::External => found.external = true,
                Target::Module(target) => found.merge(self.exports_of(target, name)),
                Target::Item { .. } | Target::Unverified { .. } | Target::Unresolved(_) => {}
            }
        }
        found.choose()
    }

    fn associated_type(&self, at: usize, segments: &[String], scope: &str) -> bool {
        let head = &segments[..segments.len() - 1];
        match self.context.prefix(self.nodes, at, head, scope) {
            Prefix::Module { current, remaining } => remaining
                .last()
                .is_some_and(|last| self.nodes[current].has_local_type(last)),
            Prefix::Imported { name, target, .. } => self.nodes[target].has_local_type(&name),
            Prefix::Outcome(_) => false,
        }
    }

    fn call(&self, at: usize, call: &RawCall) -> CallResolution {
        let mut detail = None;
        let outcome = if call.kind == "method" || call.segments.is_empty() {
            Outcome::Dispatch
        } else if let [name] = call.segments.as_slice() {
            self.bare_name(at, name, &call.scope)
        } else {
            match self
                .context
                .resolve(self.nodes, at, &call.segments, &call.scope)
            {
                Target::External => Outcome::External,
                Target::Unverified { name, target } => self.exports_of(target, &name).choose(),
                Target::Item { name, target } => {
                    if self.nodes[target].reexports_external(&name) {
                        Outcome::External
                    } else {
                        Outcome::Resolved {
                            file: self.nodes[target].file().to_string(),
                            name,
                        }
                    }
                }
                Target::Module(_) => {
                    if self.associated_type(at, &call.segments, &call.scope) {
                        detail = Some("associated function not resolved".to_string());
                    }
                    Outcome::Unresolved
                }
                Target::Unresolved(reason) => {
                    if self.associated_type(at, &call.segments, &call.scope) {
                        detail = Some("associated function not resolved".to_string());
                    } else {
                        detail = reason;
                    }
                    Outcome::Unresolved
                }
            }
        };
        CallResolution {
            file: self.nodes[at].file().to_string(),
            end: call.end,
            text: call.text.clone(),
            method_name: call.method_name.clone(),
            detail,
            outcome,
        }
    }
}

pub(super) fn resolve_calls<'context, 'nodes, 'node, 'cargo>(
    nodes: &'nodes [&'node ModNode],
    context: &'context Context<'cargo>,
) -> Vec<CallResolution> {
    let resolver = Calls { context, nodes };
    nodes
        .iter()
        .enumerate()
        .flat_map(|(at, node)| node.calls().iter().map(move |call| (at, call)))
        .map(|(at, call)| resolver.call(at, call))
        .collect()
}
