//! arch-engine `tree-sitter/python/extract-scopes`: lexical scopes, their bindings and calls.

use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use tree_sitter::Node;

use super::super::node::{Source, named_children};
use super::Extracted;
use super::extract_imports::{self, ImportKind, SiteKey, order_in_scope, site_key};

mod bindings;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ScopeKind {
    Module,
    Function,
    Class,
    Lambda,
    Comprehension,
}

impl ScopeKind {
    pub(super) fn is_function(self) -> bool {
        matches!(self, Self::Function | Self::Lambda)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum BindingKind {
    Def,
    Class,
    Assign,
    Del,
    Loop,
    Param,
    Import,
}

pub(super) struct Binding {
    pub(super) name: String,
    pub(super) kind: BindingKind,
    pub(super) conditional: bool,
    pub(super) order: i64,
    pub(super) line: u32,
    pub(super) column: u32,
}

pub(super) struct Scope {
    pub(super) id: String,
    pub(super) kind: ScopeKind,
    pub(super) parent_id: Option<String>,
    pub(super) bindings: Vec<Binding>,
    pub(super) globals: HashSet<String>,
    pub(super) nonlocals: HashSet<String>,
    pub(super) last_star_import_order: i64,
}

pub(super) type Scopes = IndexMap<String, Scope>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CalleeKind {
    Bare,
    Attribute,
    Dynamic,
}

pub(super) struct Call {
    pub(super) kind: CalleeKind,
    pub(super) chain: Vec<String>,
    /// The module statement running the call, when it runs on import.
    pub(super) order: Option<i64>,
    pub(super) scope_id: String,
    pub(super) site: SiteKey,
    pub(super) text: String,
}

type NodeKey = (usize, usize, &'static str);

fn node_key(node: Node<'_>) -> NodeKey {
    (node.start_byte(), node.end_byte(), node.kind())
}

/// `a.b.c` as its names, or nothing when any link is not a plain attribute.
fn attribute_chain(mut node: Node<'_>, source: &Source) -> Option<Vec<String>> {
    let mut chain = Vec::new();
    while node.kind() == "attribute" {
        let attribute = node.child_by_field_name("attribute")?;
        if attribute.kind() != "identifier" {
            return None;
        }
        chain.push(source.text(attribute));
        node = node.child_by_field_name("object")?;
    }
    if node.kind() != "identifier" {
        return None;
    }
    chain.push(source.text(node));
    chain.reverse();
    Some(chain)
}

enum Work<'t> {
    Visit(Node<'t>, usize),
    /// A comprehension's first `for` clause, whose iterable is evaluated outside it.
    FirstClause(Node<'t>, usize, usize),
}

struct Walker<'t, 's> {
    source: &'s Source,
    scopes: Scopes,
    /// The node of each scope, by scope index.
    nodes: Vec<Node<'t>>,
    scope_by_node: HashMap<NodeKey, usize>,
}

impl<'t> Walker<'t, '_> {
    fn create(&mut self, node: Node<'t>, kind: ScopeKind, parent: Option<usize>) -> usize {
        let prefix = match kind {
            ScopeKind::Module => "module",
            ScopeKind::Function => "fn",
            ScopeKind::Class => "class",
            ScopeKind::Lambda => "lambda",
            ScopeKind::Comprehension => "comp",
        };
        let id = if kind == ScopeKind::Module {
            prefix.to_string()
        } else {
            let (line, column, ..) = site_key(node);
            format!("{prefix}:{line}:{column}")
        };
        let parent_id = parent.map(|parent| self.scopes[parent].id.clone());
        let (index, _) = self.scopes.insert_full(
            id.clone(),
            Scope {
                id,
                kind,
                parent_id,
                bindings: Vec::new(),
                globals: HashSet::new(),
                nonlocals: HashSet::new(),
                last_star_import_order: -1,
            },
        );
        if index == self.nodes.len() {
            self.nodes.push(node);
        } else {
            self.nodes[index] = node;
        }
        self.scope_by_node.insert(node_key(node), index);
        index
    }

    fn parent(&self, scope: usize) -> Option<usize> {
        let id = self.scopes[scope].parent_id.as_ref()?;
        self.scopes.get_index_of(id)
    }

    fn scope_of(&self, node: Node<'t>) -> usize {
        let mut cursor = Some(node);
        while let Some(current) = cursor {
            if let Some(&found) = self.scope_by_node.get(&node_key(current)) {
                return found;
            }
            cursor = current.parent();
        }
        0
    }

    /// `order` is the binding's statement position; parameters precede the body.
    fn bind(
        &mut self,
        scope: usize,
        node: Node<'t>,
        kind: BindingKind,
        conditional_node: Node<'t>,
        order: Option<i64>,
    ) {
        let scope_node = self.nodes[scope];
        let binding =
            bindings::decode_binding(self.source, scope_node, node, kind, conditional_node, order);
        self.scopes[scope].bindings.push(binding);
    }

    /// A write through `global` or `nonlocal` binds in the declared scope.
    fn write(&mut self, scope: usize, node: Node<'t>, kind: BindingKind, statement: Node<'t>) {
        let name = self.source.text(node);
        let owner = bindings::write_scope(&self.scopes, scope, &name, |scope| self.parent(scope));
        if let Some(owner) = owner {
            let order = order_in_scope(statement, self.nodes[owner]);
            self.bind(owner, node, kind, statement, Some(order));
        }
    }

    fn module_execution_order(&self, node: Node<'t>, scope: usize) -> Option<i64> {
        let mut cursor = Some(scope);
        while let Some(current) = cursor {
            match self.scopes[current].kind {
                ScopeKind::Module => return Some(order_in_scope(node, self.nodes[0])),
                kind if kind.is_function() => return None,
                _ => cursor = self.parent(current),
            }
        }
        None
    }

    fn call(&self, node: Node<'t>, current: usize) -> Call {
        let function = node.child_by_field_name("function");
        let chain = function.and_then(|function| attribute_chain(function, self.source));
        let kind = if function.is_some_and(|f| f.kind() == "identifier") {
            CalleeKind::Bare
        } else if chain.is_none() {
            CalleeKind::Dynamic
        } else {
            CalleeKind::Attribute
        };
        Call {
            kind,
            chain: chain.unwrap_or_default(),
            order: self.module_execution_order(node, current),
            scope_id: self.scopes[current].id.clone(),
            site: site_key(node),
            text: self.source.text(node),
        }
    }

    /// Returns the node's children with the scope each is read in.
    fn visit(&mut self, node: Node<'t>, current: usize) -> Vec<Work<'t>> {
        self.scope_by_node.insert(node_key(node), current);
        let kind = node.kind();
        let field = |name: &str| node.child_by_field_name(name);
        let children = named_children(node);
        let in_scope = |scope: usize| -> Vec<Work<'t>> {
            children
                .iter()
                .map(|&child| Work::Visit(child, scope))
                .collect()
        };
        let split_at_body = |nested: usize| -> Vec<Work<'t>> {
            let body = field("body").map(|body| body.id());
            children
                .iter()
                .map(|&child| {
                    let scope = if Some(child.id()) == body {
                        nested
                    } else {
                        current
                    };
                    Work::Visit(child, scope)
                })
                .collect()
        };
        match kind {
            "function_definition" | "class_definition" => {
                let function = kind == "function_definition";
                let definition = node
                    .parent()
                    .filter(|parent| parent.kind() == "decorated_definition")
                    .unwrap_or(node);
                if let Some(name) = field("name") {
                    let binding = if function {
                        BindingKind::Def
                    } else {
                        BindingKind::Class
                    };
                    self.bind(current, name, binding, definition, None);
                }
                let scope_kind = if function {
                    ScopeKind::Function
                } else {
                    ScopeKind::Class
                };
                let nested = self.create(node, scope_kind, Some(current));
                if function {
                    self.parameters(nested, field("parameters"));
                }
                return split_at_body(nested);
            }
            "lambda" => {
                let nested = self.create(node, ScopeKind::Lambda, Some(current));
                self.parameters(nested, field("parameters"));
                return split_at_body(nested);
            }
            "list_comprehension"
            | "set_comprehension"
            | "dictionary_comprehension"
            | "generator_expression" => {
                let nested = self.create(node, ScopeKind::Comprehension, Some(current));
                let first = children
                    .iter()
                    .find(|child| child.kind() == "for_in_clause")
                    .map(|clause| clause.id());
                return children
                    .iter()
                    .map(|&child| {
                        if Some(child.id()) == first {
                            Work::FirstClause(child, nested, current)
                        } else {
                            Work::Visit(child, nested)
                        }
                    })
                    .collect();
            }
            "global_statement" | "nonlocal_statement" => {
                for child in bindings::declaration_names(&children) {
                    let name = self.source.text(child);
                    let scope = &mut self.scopes[current];
                    if kind == "global_statement" {
                        scope.globals.insert(name);
                    } else {
                        scope.nonlocals.insert(name);
                    }
                }
            }
            _ => {}
        }
        let destination = if kind == "named_expression" {
            bindings::named_expression_scope(&self.scopes, current, |scope| self.parent(scope))
        } else {
            current
        };
        if let Some(writes) = bindings::writes(node, &children) {
            for (target, binding_kind, statement) in writes {
                self.write(destination, target, binding_kind, statement);
            }
        }
        in_scope(current)
    }

    fn parameters(&mut self, scope: usize, parameters: Option<Node<'t>>) {
        for (name, parameter) in bindings::parameter_bindings(parameters) {
            self.bind(scope, name, BindingKind::Param, parameter, Some(-1));
        }
    }

    fn first_clause(&mut self, clause: Node<'t>, nested: usize, current: usize) -> Vec<Work<'t>> {
        self.scope_by_node.insert(node_key(clause), nested);
        let left = clause
            .child_by_field_name("left")
            .or_else(|| clause.child_by_field_name("target"))
            .or_else(|| clause.named_child(0));
        for target in bindings::targets(left) {
            self.bind(nested, target, BindingKind::Loop, clause, None);
        }
        let iterable = clause.child_by_field_name("right").map(|node| node.id());
        named_children(clause)
            .into_iter()
            .map(|part| {
                let scope = if Some(part.id()) == iterable {
                    current
                } else {
                    nested
                };
                Work::Visit(part, scope)
            })
            .collect()
    }
}

pub(super) fn extract(root: Node<'_>, source: &Source) -> Extracted {
    let mut walker = Walker {
        source,
        scopes: Scopes::new(),
        nodes: Vec::new(),
        scope_by_node: HashMap::new(),
    };
    walker.create(root, ScopeKind::Module, None);
    let mut calls = Vec::new();
    let mut stack = vec![Work::Visit(root, 0)];
    while let Some(work) = stack.pop() {
        let next = match work {
            Work::Visit(node, current) => {
                if node.kind() == "call" {
                    calls.push(walker.call(node, current));
                }
                walker.visit(node, current)
            }
            Work::FirstClause(clause, nested, current) => {
                walker.first_clause(clause, nested, current)
            }
        };
        stack.extend(next.into_iter().rev());
    }

    let imports = extract_imports::extract(
        root,
        source,
        |node| walker.scope_of(node),
        |scope| walker.scopes[scope].id.clone(),
    );
    let mut scopes = walker.scopes;
    for imported in &imports {
        let Some(scope) = scopes.get_mut(&imported.scope_id) else {
            continue;
        };
        if imported.kind == ImportKind::Star {
            scope.last_star_import_order = scope.last_star_import_order.max(imported.order);
            continue;
        }
        scope.bindings.push(Binding {
            conditional: imported.conditional,
            kind: BindingKind::Import,
            name: imported.bound_name.clone(),
            order: imported.order,
            line: imported.site.0,
            column: imported.site.1,
        });
    }
    Extracted {
        scopes,
        calls,
        imports,
    }
}
