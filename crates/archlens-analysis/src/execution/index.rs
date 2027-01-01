use std::collections::HashMap;

use archlens_core::js::locale_compare;
use archlens_core::model::{ExecutionProcedure, Location};
use archlens_core::projection::id_of;
use archlens_tsrs::TsSession;
use archlens_types::ts_types::{DeclRef, SymbolObservation, TypeScriptEvidence};
use archlens_types::{FileId, NodeId, SymbolId, SyntaxKind};
use indexmap::IndexMap;

use super::index_keys::{self, EnvironmentIdentity, ProcedureKey};
pub(super) use super::procedure_scan::IndexedProcedure;
use super::procedure_scan::{self, ModuleImportTarget, ProcedureCandidate};
use super::syntax::{primary_declaration_of, unwrap_expr};

pub(super) struct CompilerIndex {
    source_map: IndexMap<String, FileId>,
    procedures: IndexMap<String, IndexedProcedure>,
    procedure_at: HashMap<NodeId, String>,
    class_init: HashMap<NodeId, String>,
    callback_counts: HashMap<String, usize>,
    module_imports: HashMap<String, Vec<ModuleImportTarget>>,
    decl_by_pos: HashMap<(String, u32), DeclRef>,
    symbol_sites: HashMap<(String, u32, u32, String), SymbolObservation>,
    symbol_keys: HashMap<SymbolId, String>,
    node_keys: HashMap<NodeId, String>,
}

impl CompilerIndex {
    pub(super) fn build(session: &mut TsSession<'_>, evidence: &TypeScriptEvidence) -> Self {
        let mut index = Self {
            source_map: IndexMap::new(),
            procedures: IndexMap::new(),
            procedure_at: HashMap::new(),
            class_init: HashMap::new(),
            callback_counts: HashMap::new(),
            module_imports: HashMap::new(),
            decl_by_pos: HashMap::new(),
            symbol_sites: HashMap::new(),
            symbol_keys: HashMap::new(),
            node_keys: HashMap::new(),
        };

        index.seed_evidence(evidence);
        let mut module_files = Vec::new();
        for module in &evidence.modules {
            if let Some(file_id) = session.file_for_path(&module.file) {
                index.source_map.insert(module.file.clone(), file_id);
                module_files.push((module.file.clone(), file_id));
            }
        }
        module_files.sort_by(|left, right| locale_compare(&left.0, &right.0));
        for (path, file_id) in module_files {
            index.register_module_procedures(session, file_id);
            let imports = procedure_scan::module_imports(&index.source_map, session, file_id);
            index.module_imports.insert(
                index_keys::procedure_key(ProcedureKey::Module(&path)),
                imports,
            );
        }
        index
    }

    fn seed_evidence(&mut self, evidence: &TypeScriptEvidence) {
        for decl in &evidence.declarations {
            self.decl_by_pos.insert(
                (decl.location.file.clone(), decl.location.start),
                decl.decl_ref.clone(),
            );
            self.decl_by_pos
                .entry((decl.decl_ref.file.clone(), decl.decl_ref.start))
                .or_insert_with(|| decl.decl_ref.clone());
        }
        for site in &evidence.symbol_sites {
            self.symbol_sites.insert(
                (
                    site.span.file.clone(),
                    site.span.start,
                    site.span.end,
                    site.kind.clone(),
                ),
                site.clone(),
            );
        }
    }

    fn register_module_procedures(&mut self, session: &mut TsSession<'_>, file_id: FileId) {
        procedure_scan::scan_module(session, file_id, |session, candidate| match candidate {
            ProcedureCandidate::Module(node) => {
                self.register_procedure(session, ProcedureCandidate::Module(node));
            }
            ProcedureCandidate::ClassInitializer(node) => {
                self.register_class_initializer(session, node);
            }
            ProcedureCandidate::Function { node, body } => {
                self.register_procedure(session, ProcedureCandidate::Function { node, body });
            }
        });
    }

    fn register_class_initializer(&mut self, session: &mut TsSession<'_>, node: NodeId) {
        let (id, entry) = procedure_scan::class_initializer(&self.decl_by_pos, session, node);
        self.insert_procedure(entry);
        self.class_init.insert(node, id);
    }

    fn insert_procedure(&mut self, entry: IndexedProcedure) {
        let id = entry.fact.id.clone();
        if !self.procedures.contains_key(&id) {
            let marker = "::callback";
            let mut from = 0;
            while let Some(rel) = id[from..].find(marker) {
                let pos = from + rel;
                let parent_id = &id[..pos];
                *self
                    .callback_counts
                    .entry(parent_id.to_string())
                    .or_insert(0) += 1;
                from = pos + marker.len();
            }
        }
        self.procedures.insert(id, entry);
    }

    /// The declaration that `node` is or names. An access or call that only starts at the same
    /// place, as `function () {}.bind` does, is neither.
    pub(super) fn declaration_at(
        &self,
        session: &mut TsSession<'_>,
        node: NodeId,
    ) -> Option<&DeclRef> {
        procedure_scan::declaration_at(&self.decl_by_pos, session, node)
    }

    fn register_procedure(
        &mut self,
        session: &mut TsSession<'_>,
        candidate: ProcedureCandidate,
    ) -> String {
        let node = match &candidate {
            ProcedureCandidate::Module(node) | ProcedureCandidate::ClassInitializer(node) => *node,
            ProcedureCandidate::Function { node, .. } => *node,
        };
        let (id, entry) = procedure_scan::discover_procedure(
            session,
            &self.decl_by_pos,
            &self.procedure_at,
            &self.callback_counts,
            candidate,
        );
        if let Some(entry) = entry {
            self.insert_procedure(entry);
            self.procedure_at.insert(node, id.clone());
        }
        id
    }

    pub(super) fn ast_key(&mut self, session: &mut TsSession<'_>, node: NodeId) -> String {
        if let Some(cached) = self.node_keys.get(&node) {
            return cached.clone();
        }
        let span = session.node_span(node);
        let k = index_keys::ast_key(&span.file, span.start);
        self.node_keys.insert(node, k.clone());
        k
    }

    pub(super) fn symbol_key(&mut self, session: &mut TsSession<'_>, sym: SymbolId) -> String {
        if let Some(cached) = self.symbol_keys.get(&sym) {
            return cached.clone();
        }
        let name = session.read().symbol_info(sym).name;
        let k = match primary_declaration_of(session, sym) {
            Some(d) => {
                let span = session.node_span(d);
                index_keys::symbol_key(&name, Some((&span.file, span.start)))
            }
            None => index_keys::symbol_key(&name, None),
        };
        self.symbol_keys.insert(sym, k.clone());
        k
    }

    pub(super) fn env_key(
        &mut self,
        session: &mut TsSession<'_>,
        node: NodeId,
        context: &str,
    ) -> String {
        if let Some(sym) = session.symbols().symbol_at_location(node) {
            let sk = self.symbol_key(session, sym);
            index_keys::environment_key(context, EnvironmentIdentity::Symbol(&sk))
        } else {
            let ak = self.ast_key(session, node);
            index_keys::environment_key(context, EnvironmentIdentity::Syntax(&ak))
        }
    }

    pub(super) fn symbol_site(
        &mut self,
        session: &mut TsSession<'_>,
        node: NodeId,
        kind: &str,
    ) -> Option<SymbolObservation> {
        let span = session.node_span(node);
        self.symbol_sites
            .get(&(span.file, span.start, span.end, kind.to_string()))
            .cloned()
    }

    pub(super) fn proc_for_declaration(
        &mut self,
        session: &mut TsSession<'_>,
        decl: Option<NodeId>,
    ) -> Option<String> {
        let d = decl?;
        if let Some(id) = self.procedure_at.get(&d) {
            return Some(id.clone());
        }
        let dk = session.read().node_kind(d);
        if matches!(
            dk,
            SyntaxKind::VariableDeclaration
                | SyntaxKind::PropertyDeclaration
                | SyntaxKind::PropertyAssignment
        ) && let Some(init) = session.ast().node_variable_initializer(d)
        {
            let unwrapped = unwrap_expr(session, init);
            if let Some(id) = self.procedure_at.get(&unwrapped) {
                return Some(id.clone());
            }
        }
        if let Some(r) = self.declaration_at(session, d) {
            let id = id_of(r);
            if self.procedures.contains_key(&id) {
                return Some(id);
            }
        }
        None
    }

    pub(super) fn contains_source(&self, path: &str) -> bool {
        self.source_map.contains_key(path)
    }

    pub(super) fn known_path(&self, specifier: &str, from: &str) -> Option<String> {
        super::targets::known_path(&self.source_map, specifier, from)
    }

    pub(super) fn module_target_path(
        &self,
        session: &TsSession<'_>,
        spec: NodeId,
    ) -> Option<String> {
        super::targets::module_target_path(&self.source_map, session, spec)
    }

    pub(super) fn worker_path(
        &self,
        session: &mut TsSession<'_>,
        raw: Option<NodeId>,
        from: &str,
        is_node: bool,
        mode: Option<&str>,
        html_origins: &HashMap<String, String>,
    ) -> Option<String> {
        let inputs = super::targets::WorkerPathInputs {
            sources: &self.source_map,
            from,
            is_node,
            mode,
            html_origins,
        };
        super::targets::worker_path(session, raw, &inputs, 0)
    }

    pub(super) fn source_file(&self, path: &str) -> Option<FileId> {
        self.source_map.get(path).copied()
    }

    pub(super) fn procedure(&self, id: &str) -> Option<&IndexedProcedure> {
        self.procedures.get(id)
    }

    pub(super) fn procedures(&self) -> impl Iterator<Item = &IndexedProcedure> {
        self.procedures.values()
    }

    pub(super) fn module_imports(&self, id: &str) -> Vec<(String, Location)> {
        self.module_imports
            .get(id)
            .into_iter()
            .flatten()
            .map(|item| (item.target.clone(), item.location.clone()))
            .collect()
    }

    pub(super) fn class_initializer(&self, node: NodeId) -> Option<String> {
        self.class_init.get(&node).cloned()
    }

    pub(super) fn export_procedures(self) -> Vec<ExecutionProcedure> {
        self.procedures
            .into_values()
            .map(|procedure| procedure.fact)
            .collect()
    }

    /// How many constructions that `check` accepts stand before `node` in its own procedure: the
    /// whole function, parameter defaults included, or a class initializer's class.
    pub(super) fn count_preceding_constructions(
        &self,
        session: &mut TsSession<'_>,
        proc_id: &str,
        node: NodeId,
        check: impl Fn(&mut TsSession<'_>, NodeId) -> bool,
    ) -> usize {
        let Some(owner) = self.procedures.get(proc_id) else {
            return 0;
        };
        let scope = if owner.is_class_init {
            owner.body
        } else {
            owner.node
        };
        let target_start = session.node_span(node).start;
        let mut ordinal = 0usize;
        let mut stack = vec![scope];
        while let Some(cur) = stack.pop() {
            if cur == node {
                continue;
            }
            if cur != scope && session.read().node_kind(cur).is_function_like() {
                continue;
            }
            if session.read().node_kind(cur) == SyntaxKind::NewExpression
                && session.node_span(cur).start < target_start
                && check(session, cur)
            {
                ordinal += 1;
            }
            for child in session.ast().node_children(cur).into_iter().rev() {
                stack.push(child);
            }
        }
        ordinal
    }
}
