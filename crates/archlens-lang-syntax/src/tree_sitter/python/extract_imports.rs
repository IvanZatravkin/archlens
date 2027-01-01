//! arch-engine `tree-sitter/python/extract-imports`.

use tree_sitter::Node;

use super::super::node::{Source, named_children, preorder};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ImportKind {
    Import,
    From,
    Star,
}

/// Line, column, end line and end column, all 1-based.
pub(super) type SiteKey = (u32, u32, u32, u32);

pub(super) struct Import {
    pub(super) kind: ImportKind,
    pub(super) alias: Option<String>,
    pub(super) bound_name: String,
    pub(super) imported_name: Option<String>,
    pub(super) dots: usize,
    pub(super) module_path: String,
    pub(super) full_module_path: String,
    pub(super) conditional: bool,
    pub(super) order: i64,
    pub(super) scope_id: String,
    pub(super) site: SiteKey,
}

pub(super) fn site_key(node: Node<'_>) -> SiteKey {
    let at = super::super::node::location("", node);
    (
        at.line,
        at.column,
        at.end_line.unwrap_or(at.line),
        at.end_column.unwrap_or(at.column),
    )
}

pub(super) const CONDITIONAL_ANCESTORS: [&str; 10] = [
    "if_statement",
    "elif_clause",
    "else_clause",
    "try_statement",
    "except_clause",
    "except_group_clause",
    "finally_clause",
    "with_statement",
    "match_statement",
    "case_clause",
];

/// The position of `node`'s statement in the body of the scope it belongs to.
pub(super) fn order_in_scope(node: Node<'_>, scope: Node<'_>) -> i64 {
    let body = if scope.kind() == "module" {
        Some(scope)
    } else {
        scope.child_by_field_name("body")
    };
    let Some(body) = body else {
        return 0;
    };
    let mut statement = node;
    while let Some(parent) = statement.parent() {
        if parent.id() == body.id() {
            break;
        }
        statement = parent;
    }
    named_children(body)
        .iter()
        .position(|child| child.id() == statement.id())
        .unwrap_or(0) as i64
}

pub(super) fn is_conditional(node: Node<'_>, scope: Node<'_>) -> bool {
    let mut cursor = node.parent();
    while let Some(current) = cursor {
        if current.id() == scope.id() {
            break;
        }
        if CONDITIONAL_ANCESTORS.contains(&current.kind()) {
            return true;
        }
        cursor = current.parent();
    }
    false
}

fn import_items(node: Node<'_>, after: usize) -> Vec<Node<'_>> {
    let mut found = Vec::new();
    preorder(node, |current| {
        let item = current.start_byte() >= after
            && matches!(
                current.kind(),
                "aliased_import" | "dotted_name" | "wildcard_import"
            );
        if item {
            found.push(current);
        }
        !item
    });
    found
}

/// The imported name, its node and its alias.
fn import_name<'t>(node: Node<'t>, source: &Source) -> (String, Node<'t>, Option<String>) {
    if node.kind() != "aliased_import" {
        return (source.text(node), node, None);
    }
    let part = |field: &str, index| {
        node.child_by_field_name(field)
            .or_else(|| node.named_child(index))
    };
    let name = part("name", 0).unwrap_or(node);
    let alias = part("alias", 1).map(|alias| source.text(alias));
    (source.text(name), name, alias)
}

fn relative_parts(module: Node<'_>, source: &Source) -> (usize, String) {
    let dots = (module.kind() == "relative_import")
        .then(|| {
            named_children(module)
                .into_iter()
                .find(|child| child.kind() == "import_prefix")
        })
        .flatten()
        .map_or(0, |prefix| source.text(prefix).matches('.').count());
    let mut dotted = None;
    preorder(module, |current| {
        if dotted.is_none() && current.kind() == "dotted_name" {
            dotted = Some(current);
        }
        dotted.is_none()
    });
    (
        dots,
        dotted.map_or_else(String::new, |name| source.text(name)),
    )
}

/// `scope_of` gives the scope a node belongs to, and `scope_id` that scope's id.
pub(super) fn extract<'t>(
    root: Node<'t>,
    source: &Source,
    scope_of: impl Fn(Node<'t>) -> usize,
    scope_id: impl Fn(usize) -> String,
) -> Vec<Import> {
    let mut result = Vec::new();
    preorder(root, |node| {
        let from = node.kind() == "import_from_statement";
        if !from && node.kind() != "import_statement" {
            return true;
        }
        let module = from
            .then(|| {
                node.child_by_field_name("module_name")
                    .or_else(|| node.named_child(0))
            })
            .flatten();
        if from && module.is_none() {
            return true;
        }
        let scope = scope_of(node);
        let mut scope_node = node;
        while let Some(parent) = scope_node.parent() {
            if scope_of(parent) != scope {
                break;
            }
            scope_node = parent;
        }
        let order = order_in_scope(node, scope_node);
        let conditional = is_conditional(node, scope_node);
        let entry = |site: Node<'t>, kind, bound_name| Import {
            kind,
            alias: None,
            bound_name,
            imported_name: None,
            dots: 0,
            module_path: String::new(),
            full_module_path: String::new(),
            conditional,
            order,
            scope_id: scope_id(scope),
            site: site_key(site),
        };
        match module {
            None => {
                for item in import_items(node, 0) {
                    let (name, name_node, alias) = import_name(item, source);
                    let bound = alias
                        .clone()
                        .unwrap_or_else(|| name.split('.').next().unwrap_or(&name).to_string());
                    result.push(Import {
                        alias,
                        full_module_path: name,
                        ..entry(name_node, ImportKind::Import, bound)
                    });
                }
            }
            Some(module) => {
                let (dots, path) = relative_parts(module, source);
                for item in import_items(node, module.end_byte()) {
                    let parts = |kind, bound| Import {
                        dots,
                        module_path: path.clone(),
                        full_module_path: path.clone(),
                        ..entry(module, kind, bound)
                    };
                    if item.kind() == "wildcard_import" {
                        result.push(parts(ImportKind::Star, "*".to_string()));
                        continue;
                    }
                    let (name, _, alias) = import_name(item, source);
                    let bound = alias.clone().unwrap_or_else(|| name.clone());
                    result.push(Import {
                        alias,
                        imported_name: Some(name),
                        ..parts(ImportKind::From, bound)
                    });
                }
            }
        }
        true
    });
    result
}
