//! Module, import and syntax sites in the Rust provider graph.

use std::collections::{BTreeMap, HashMap, HashSet};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use tree_sitter::{Node, Tree};

use archlens_types::EngineSnapshot;
use archlens_types::graph::LimitScope;

use super::emit::{Graph, at_line, entity, id_of, limit, object, relation};
use super::modules::{Loaded, Module, ModuleLimit};
use super::syntax::{Span, Src, has_named_child, is_positive_cfg_test, items_of, named_children};
use super::uses::Resolved;

/// The named top-level items of each module file, which own the sites written inside them.
#[derive(Default)]
struct Holders {
    modules: HashMap<String, String>,
    declarations: HashMap<String, Vec<(Span, String)>>,
}

impl Holders {
    /// The narrowest declaration holding the position, else the module.
    fn owner(&self, file: &str, line: u32, column: u32) -> Option<&String> {
        let at = (line, column);
        self.declarations
            .get(file)
            .into_iter()
            .flatten()
            .filter(|(span, _)| {
                (span.line, span.column) <= at && (span.end_line, span.end_column) > at
            })
            .rev()
            .max_by_key(|(span, _)| (span.line, span.column))
            .map(|(_, id)| id)
            .or_else(|| self.modules.get(file))
    }
}

/// `moduleAst`: the attributes of a module and the spans of its top-level declarations.
fn module_ast(src: Src<'_>, root: Node<'_>) -> (Map<String, Value>, Vec<(String, Span)>) {
    let items = items_of(src, root);
    let declarations = items
        .iter()
        .filter(|item| {
            matches!(
                item.node.kind(),
                "const_item"
                    | "enum_item"
                    | "function_item"
                    | "mod_item"
                    | "static_item"
                    | "struct_item"
                    | "trait_item"
                    | "type_item"
                    | "union_item"
            )
        })
        .filter_map(|item| {
            let name = item.node.child_by_field_name("name")?;
            Some((src.text(name).to_string(), src.span(item.node)))
        })
        .collect();
    let outlined =
        |node: Node<'_>| node.kind() == "mod_item" && node.child_by_field_name("body").is_none();
    let impure = items
        .iter()
        .find(|item| item.node.kind() != "use_declaration" && !outlined(item.node));
    let root_cfg_test = named_children(root).into_iter().any(|child| {
        child.kind() == "inner_attribute_item" && is_positive_cfg_test(src.text(child))
    });
    let declares_modules = !root_cfg_test
        && items
            .iter()
            .any(|item| outlined(item.node) && !item.cfg_test());
    let mut attrs = object(json!({
        "declaresModules": declares_modules,
        "passThrough": impure.is_none(),
    }));
    if let Some(item) = impure {
        let line = item.node.start_position().row + 1;
        attrs.insert("impureBarrelLine".to_string(), line.into());
    }
    (attrs, declarations)
}

/// Emit module entities, resolved uses, then source-ordered syntax sites.
pub(super) fn emit_module_and_syntax_sites(
    graph: &mut Graph,
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    loaded: &Loaded,
    sources: &[String],
    resolved: &Resolved,
) {
    let holders = emit_modules(graph, snapshot, trees, loaded);
    emit_use_sites(graph, resolved, &holders);
    for file in sources {
        let src = Src {
            file,
            text: &snapshot.files[file],
        };
        emit_syntax_sites(graph, src, trees[file].root_node(), &holders);
    }
}

fn emit_modules(
    graph: &mut Graph,
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    loaded: &Loaded,
) -> Holders {
    let mut by_file: IndexMap<&str, Vec<&Module>> = IndexMap::new();
    for &index in &loaded.order {
        let module = &loaded.modules[index];
        by_file.entry(&module.file).or_default().push(module);
    }
    let mut holders = Holders::default();
    for (file, group) in by_file {
        let first = group[0];
        let src = Src {
            file,
            text: &snapshot.files[file],
        };
        let (mut attrs, declarations) = module_ast(src, trees[file].root_node());
        let all_cfg_test = group.iter().all(|m| m.all_reachable_via_cfg_test);
        attrs.insert("allReachableViaCfgTest".to_string(), all_cfg_test.into());
        let is_root = group.iter().any(|m| m.is_crate_root);
        attrs.insert("isCrateRoot".to_string(), is_root.into());
        if let Some(kind) = group.iter().find_map(|m| m.crate_root_kind) {
            attrs.insert("crateRootKind".to_string(), kind.into());
        }
        if let Some(path) = &first.module_path {
            attrs.insert("modulePath".to_string(), path.as_str().into());
        }
        let id = id_of("module", file, "<module>", 1, 1);
        let location = at_line(file, 1, 1);
        let mut module = entity("module", Some(first.kind), id.clone(), location, attrs);
        module.name = file.rsplit('/').next().map(str::to_string);
        module.qualified_name = Some(file.to_string());
        graph.register_module(file, module);
        let declarations = declarations
            .into_iter()
            .map(|(name, span)| {
                (
                    span,
                    id_of("declaration", file, &name, span.line, span.column),
                )
            })
            .collect();
        holders.declarations.insert(file.to_string(), declarations);
        holders.modules.insert(file.to_string(), id);
    }
    holders
}

fn emit_use_sites(graph: &mut Graph, resolved: &Resolved, holders: &Holders) {
    for site in &resolved.sites {
        let kind = if site.re_export {
            "re-export"
        } else {
            "import"
        };
        let mut attrs = object(json!({
            "importKind": kind,
            "inCfgTest": site.in_cfg_test,
            "resolution": site.resolution,
            "resolved": !matches!(site.resolution, "unresolved" | "unparsed"),
            "specifier": site.specifier,
            "targetPath": site.raw_path,
        }));
        if site.resolution == "external" {
            attrs.insert("external".to_string(), true.into());
        }
        if let Some(name) = &site.crate_name {
            attrs.insert("crateName".to_string(), name.as_str().into());
        }
        if let Some(file) = &site.target_file {
            attrs.insert("targetFile".to_string(), file.as_str().into());
        }
        let text = Some(site.raw_path.clone());
        let id = graph.push_site("use", &site.file, site.span, text, attrs);
        if let Some(owner) = holders.owner(&site.file, site.span.line, site.span.column) {
            graph.contain(owner, &id, site.span.location(&site.file));
        }
        let target = site
            .target_file
            .as_deref()
            .filter(|target| *target != site.file);
        let (Some(target), true) = (target, matches!(site.resolution, "local" | "unverified"))
        else {
            continue;
        };
        let Some(from) = graph.module_id(&site.file) else {
            continue;
        };
        let to = graph.module_id(target);
        let relation_kind = if site.re_export {
            "re-exports"
        } else {
            "imports"
        };
        let (line, column) = site.declaration;
        let mut imports = relation(relation_kind, &from, "", at_line(&site.file, line, column));
        imports.to_text = to.is_none().then(|| target.to_string());
        imports.to = to;
        imports.site = Some(id);
        let mut attrs = object(json!({
            "importKind": kind,
            "specifier": site.specifier,
            "targetFile": target,
            "targetPath": site.raw_path,
            "typeOnly": false,
        }));
        if let Some(name) = &site.target_name {
            attrs.insert("targetName".to_string(), name.as_str().into());
        }
        if site.re_export
            && let Some(alias) = &site.alias
        {
            attrs.insert("alias".to_string(), alias.as_str().into());
        }
        imports.attrs = Some(Value::Object(attrs));
        graph.push_relation(imports);
    }
}

/// String literals and `#[cfg(test)]` modules, in document order.
fn emit_syntax_sites(graph: &mut Graph, src: Src<'_>, root: Node<'_>, holders: &Holders) {
    let mut pending = vec![(root, false, false, false)];
    while let Some((node, own_test, in_test, in_macro)) = pending.pop() {
        if matches!(node.kind(), "string_literal" | "raw_string_literal") {
            let text = src.text(node);
            let open = text.find('"').map_or(0, |at| at + 1);
            let close = text.rfind('"').unwrap_or(text.len()).max(open);
            let attrs = object(json!({ "inMacro": in_macro, "inTestCode": in_test }));
            let text = Some(text[open..close].to_string());
            syntax_site(graph, src, "literal", node, text, attrs, holders);
            continue;
        }
        if node.kind() == "mod_item" && own_test {
            let inline = has_named_child(node, "declaration_list");
            let attrs = object(json!({ "inline": inline }));
            syntax_site(graph, src, "test-module", node, None, attrs, holders);
        }
        let in_macro = in_macro || node.kind() == "token_tree";
        let children = items_of(src, node);
        pending.extend(
            children
                .into_iter()
                .rev()
                .map(|item| (item.node, item.test, in_test || item.test, in_macro)),
        );
    }
}

fn syntax_site(
    graph: &mut Graph,
    src: Src<'_>,
    subkind: &str,
    node: Node<'_>,
    text: Option<String>,
    attrs: Map<String, Value>,
    holders: &Holders,
) {
    let span = src.span(node);
    let id = graph.push_site(subkind, src.file, span, text, attrs);
    if let Some(owner) = holders.owner(src.file, span.line, span.column) {
        graph.contain(owner, &id, span.location(src.file));
    }
}

pub(super) fn emit_parse_limits(
    graph: &mut Graph,
    sources: &[String],
    trees: &BTreeMap<String, Tree>,
    module_limits: Vec<ModuleLimit>,
) {
    let recovered = sources
        .iter()
        .filter(|file| trees[*file].root_node().has_error())
        .map(|file| {
            (
                file.clone(),
                "tree-sitter-rust recovered from parse errors; some facts in this file may be missing"
                    .to_string(),
                None,
                "parse",
            )
        });
    let reported = module_limits.into_iter().map(|limit| match limit {
        ModuleLimit::Module {
            file,
            detail,
            target,
        } => (file, detail, target, "module"),
        ModuleLimit::Path {
            file,
            detail,
            target,
        } => (file, detail, target, "module-path"),
    });
    let mut seen = HashSet::new();
    let kept: Vec<_> = reported
        .chain(recovered)
        .filter(|(file, _, target, kind)| {
            seen.insert((file.clone(), target.clone(), *kind == "module-path"))
        })
        .collect();
    for (file, detail, target, kind) in kept.iter().filter(|limit| limit.3 != "module-path") {
        let mut found = limit("parse-error", detail.clone(), Some(at_line(file, 0, 0)));
        found.target_file = target.clone();
        let mut families = vec![
            "declaration",
            "imports",
            "member",
            "rust:architecture",
            "rust:module",
            "rust:module-path",
            "site",
            "site:literal",
            "site:test-module",
            "site:use",
            "site:type-reference",
            "site:initializer",
            "relation:calls",
            "crates",
        ];
        if *kind == "module" {
            families.push("module");
        }
        graph.push_limit(found, &families);
    }
    for (file, detail, target, _) in kept.into_iter().filter(|limit| limit.3 == "module-path") {
        let mut found = limit("not-collected", detail, Some(at_line(&file, 0, 0)));
        found.target_file = target;
        graph.push_scoped_limit(
            found,
            LimitScope {
                families: vec!["rust:module-path".to_string()],
                subjects: None,
                paths: Some(vec![file]),
            },
        );
    }
}

pub(super) fn emit_use_limits(graph: &mut Graph, resolved: &Resolved) {
    for found in &resolved.limits {
        let location = Some(at_line(&found.file, found.line, 0));
        graph.push_limit(limit("unresolved-use", found.detail.clone(), location), &[]);
    }
}
