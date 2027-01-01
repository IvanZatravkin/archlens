use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};

use super::super::syntax::Span;

pub(super) struct RawUse {
    pub(super) alias: Option<String>,
    pub(super) span: Span,
    pub(super) declaration: (u32, u32),
    pub(super) in_cfg_test: bool,
    pub(super) is_wildcard: bool,
    pub(super) module_scope: bool,
    pub(super) public: bool,
    pub(super) scope: String,
    pub(super) raw_path: String,
    pub(super) segments: Vec<String>,
    pub(super) specifier: String,
    pub(super) unparsed: bool,
}

pub(super) struct RawCall {
    pub(super) end: (u32, u32),
    /// `function`, `method` or `macro`.
    pub(super) kind: &'static str,
    pub(super) scope: String,
    pub(super) segments: Vec<String>,
    pub(super) text: String,
    pub(super) method_name: Option<String>,
}

#[derive(Clone)]
pub(super) struct Imported {
    pub(super) is_module: bool,
    pub(super) item_name: String,
    pub(super) target: usize,
    pub(super) unverified: bool,
}

#[derive(Default)]
pub(super) struct ModNode {
    file: String,
    all_reachable_via_cfg_test: bool,
    crate_manifest: Option<String>,
    parent: Option<usize>,
    root: usize,
    children: IndexMap<String, usize>,
    unmodelled_children: IndexMap<String, String>,
    enum_variants: HashMap<String, HashSet<String>>,
    exported_macros: IndexSet<String>,
    has_glob_reexport: bool,
    has_item_macro: bool,
    imported: HashMap<String, Imported>,
    scoped_imported: HashMap<String, HashMap<String, Imported>>,
    local_decls: HashSet<String>,
    local_types: HashSet<String>,
    uses: Vec<Rc<RawUse>>,
    calls: Vec<RawCall>,
    reexported_external: HashSet<String>,
    reexported_modules: HashMap<String, usize>,
}

impl ModNode {
    pub(super) fn new_root(
        file: String,
        all_reachable_via_cfg_test: bool,
        crate_manifest: Option<String>,
        root: usize,
        unmodelled_children: IndexMap<String, String>,
    ) -> Self {
        Self {
            file,
            all_reachable_via_cfg_test,
            crate_manifest,
            root,
            unmodelled_children,
            ..Self::default()
        }
    }

    pub(super) fn new_inline(&self, parent: usize) -> Self {
        Self {
            file: self.file.clone(),
            all_reachable_via_cfg_test: self.all_reachable_via_cfg_test,
            crate_manifest: self.crate_manifest.clone(),
            parent: Some(parent),
            root: self.root,
            ..Self::default()
        }
    }

    pub(super) fn file(&self) -> &str {
        &self.file
    }

    pub(super) fn all_reachable_via_cfg_test(&self) -> bool {
        self.all_reachable_via_cfg_test
    }

    pub(super) fn crate_manifest(&self) -> Option<&str> {
        self.crate_manifest.as_deref()
    }

    pub(super) fn parent(&self) -> Option<usize> {
        self.parent
    }

    pub(super) fn set_parent(&mut self, parent: usize) {
        self.parent = Some(parent);
    }

    pub(super) fn root(&self) -> usize {
        self.root
    }

    pub(super) fn child(&self, name: &str) -> Option<usize> {
        self.children.get(name).copied()
    }

    pub(super) fn add_child(&mut self, name: String, child: usize) {
        self.children.insert(name, child);
    }

    pub(super) fn unmodelled_child(&self, name: &str) -> Option<&str> {
        self.unmodelled_children.get(name).map(String::as_str)
    }

    pub(super) fn add_unmodelled_child(&mut self, name: String, reason: String) {
        self.unmodelled_children.insert(name, reason);
    }

    pub(super) fn enum_variants(&self, name: &str) -> Option<&HashSet<String>> {
        self.enum_variants.get(name)
    }

    pub(super) fn set_enum_variants(&mut self, name: String, variants: HashSet<String>) {
        self.enum_variants.insert(name, variants);
    }

    pub(super) fn exported_macros(&self) -> &IndexSet<String> {
        &self.exported_macros
    }

    pub(super) fn has_exported_macro(&self, name: &str) -> bool {
        self.exported_macros.contains(name)
    }

    pub(super) fn add_exported_macro(&mut self, name: String) {
        self.exported_macros.insert(name);
    }

    pub(super) fn has_glob_reexport(&self) -> bool {
        self.has_glob_reexport
    }

    pub(super) fn has_item_macro(&self) -> bool {
        self.has_item_macro
    }

    pub(super) fn mark_item_macro(&mut self) {
        self.has_item_macro = true;
    }

    pub(super) fn imported(&self, name: &str) -> Option<&Imported> {
        self.imported.get(name)
    }

    pub(super) fn scoped_imported(&self, scope: &str, name: &str) -> Option<&Imported> {
        self.scoped_imported.get(scope)?.get(name)
    }

    pub(super) fn has_local_decl(&self, name: &str) -> bool {
        self.local_decls.contains(name)
    }

    pub(super) fn has_local_type(&self, name: &str) -> bool {
        self.local_types.contains(name)
    }

    pub(super) fn add_local_decl(&mut self, name: String, is_type: bool) {
        if is_type {
            self.local_types.insert(name.clone());
        }
        self.local_decls.insert(name);
    }

    pub(super) fn uses(&self) -> &[Rc<RawUse>] {
        &self.uses
    }

    pub(super) fn push_use(&mut self, raw: RawUse, is_glob_reexport: bool) {
        self.has_glob_reexport |= is_glob_reexport;
        self.uses.push(Rc::new(raw));
    }

    pub(super) fn calls(&self) -> &[RawCall] {
        &self.calls
    }

    pub(super) fn extend_calls(&mut self, calls: Vec<RawCall>) {
        self.calls.extend(calls);
    }

    pub(super) fn reexports_external(&self, name: &str) -> bool {
        self.reexported_external.contains(name)
    }

    pub(super) fn reexported_module(&self, name: &str) -> Option<usize> {
        self.reexported_modules.get(name).copied()
    }

    fn record_import(&mut self, name: &str, raw: &RawUse, resolved: &Target) -> bool {
        let (target, item_name, is_module, unverified) = match resolved {
            Target::External => {
                return raw.public && self.reexported_external.insert(name.to_string());
            }
            Target::Unresolved(_) => return false,
            Target::Module(target) => (*target, name.to_string(), true, false),
            Target::Item { name: item, target } => (*target, item.clone(), false, false),
            Target::Unverified { name: item, target } => (*target, item.clone(), false, true),
        };
        let imports = if raw.module_scope {
            &mut self.imported
        } else {
            self.scoped_imported.entry(raw.scope.clone()).or_default()
        };
        let mut changed = false;
        // The first binding stays, so `#[cfg]` alternates do not oscillate between passes.
        if imports
            .get(name)
            .is_none_or(|previous| previous.unverified && !unverified)
        {
            imports.insert(
                name.to_string(),
                Imported {
                    is_module,
                    item_name,
                    target,
                    unverified,
                },
            );
            changed = true;
        }
        if raw.public
            && is_module
            && raw.module_scope
            && !self.reexported_modules.contains_key(name)
        {
            self.reexported_modules.insert(name.to_string(), target);
            changed = true;
        }
        changed
    }
}

pub(super) enum Target {
    Module(usize),
    Item { name: String, target: usize },
    Unverified { name: String, target: usize },
    External,
    Unresolved(Option<String>),
}

pub(super) fn record_import(
    nodes: &mut IndexMap<String, ModNode>,
    at: usize,
    name: &str,
    raw: &RawUse,
    resolved: &Target,
) -> bool {
    nodes
        .get_index_mut(at)
        .expect("node index")
        .1
        .record_import(name, raw, resolved)
}

pub(super) fn views(nodes: &IndexMap<String, ModNode>) -> Vec<&ModNode> {
    nodes.values().collect()
}

pub(super) fn use_name(raw: &RawUse) -> Option<&str> {
    if let Some(alias) = &raw.alias {
        return Some(alias);
    }
    let back = if raw.segments.last()? == "self" { 2 } else { 1 };
    raw.segments
        .len()
        .checked_sub(back)
        .map(|index| raw.segments[index].as_str())
}
