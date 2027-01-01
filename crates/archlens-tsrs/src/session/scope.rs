use crate::config::{Projects, captured_projects};
use crate::resolver::{CapturedResolutionContext, plain_specifier};
use crate::utf16::Utf16Index;
use archlens_types::ts::{
    DiagnosticInfo, FileId, ModuleTarget, NodeId, ResolutionLimit, ScriptContext, Span,
};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tsrs_ast::{self as ast, SourceFile};
use tsrs_compiler::{CheckerHandle, Program};
use tsrs_core::{Context, ModuleKind, P, ScriptKind, Tristate};

// @topic ts-compiler-adapter
/// Scoped read-only TypeScript query session. All returned handles are opaque local IDs and owned
/// values; no `tsrs_*` arena pointers escape this crate.
pub struct TsSession<'a> {
    program: &'static Program,
    checker: CheckerHandle,
    abs_paths: &'a HashSet<String>,
    handles: super::handles::Handles,
    sources: super::source::SourceState<'a>,
    fingerprints: super::fingerprint::Fingerprints,
    resolution: super::resolution::ResolutionState<'a>,
    projects: OnceCell<Projects>,
}

impl<'a> TsSession<'a> {
    pub(crate) fn new(
        program: &'static Program,
        checker: CheckerHandle,
        abs_paths: &'a HashSet<String>,
        resolution: &'a Arc<CapturedResolutionContext>,
        user_sources: &'a [P<SourceFile>],
        user_source_by_rel: &'a HashMap<String, P<SourceFile>>,
        utf16_by_path: &'a HashMap<String, Utf16Index>,
    ) -> Self {
        Self {
            program,
            checker,
            abs_paths,
            handles: super::handles::Handles::new(user_sources),
            sources: super::source::SourceState::new(
                user_sources,
                user_source_by_rel,
                utf16_by_path,
            ),
            fingerprints: super::fingerprint::Fingerprints::default(),
            resolution: super::resolution::ResolutionState::new(resolution),
            projects: OnceCell::new(),
        }
    }

    pub fn read(&self) -> super::read::Read<'_> {
        super::read::Read {
            handles: &self.handles,
        }
    }

    pub fn ast(&mut self) -> super::ast::Ast<'_> {
        super::ast::Ast {
            handles: &mut self.handles,
        }
    }

    pub fn symbols(&mut self) -> super::symbols::Symbols<'_> {
        super::symbols::Symbols {
            handles: &mut self.handles,
            checker: &mut self.checker,
        }
    }

    pub fn types(&mut self) -> super::types::Types<'_> {
        super::types::Types {
            handles: &mut self.handles,
            checker: &mut self.checker,
        }
    }

    /// All captured user source files in sorted path order.
    pub fn user_files(&mut self) -> Vec<FileId> {
        let files = self.sources.user_sources.to_vec();
        files
            .into_iter()
            .map(|sf| self.handles.intern_file(sf))
            .collect()
    }

    pub fn file_for_path(&mut self, rel_path: &str) -> Option<FileId> {
        let &sf = self.sources.user_source_by_rel.get(rel_path)?;
        Some(self.handles.intern_file(sf))
    }

    pub fn file_path(&self, file: FileId) -> String {
        self.sources
            .norm_file_name(self.program, self.handles.sf(file))
    }

    pub fn file_relative_path(&self, file: FileId) -> Option<String> {
        let sf = self.handles.sf(file);
        if self.sources.is_source_library_raw(self.program, sf) {
            None
        } else {
            crate::config::strip_virtual_root(sf.file_name()).map(|path| path.to_string())
        }
    }

    pub fn is_library_file(&self, file: FileId) -> bool {
        self.sources
            .is_source_library_raw(self.program, self.handles.sf(file))
    }

    pub fn is_external_library_file(&self, file: FileId) -> bool {
        self.program
            .is_source_file_from_external_library(self.handles.sf(file))
    }

    pub fn file_text(&self, file: FileId) -> &str {
        self.handles.sf(file).text()
    }

    pub fn file_lines(&mut self, file: FileId) -> u32 {
        let sf = self.handles.sf(file);
        self.sources.utf16_for(sf).lines_count()
    }

    /// UTF-16 span and 1-based line/column for a node (never raw UTF-8 byte offsets).
    pub fn node_span(&mut self, id: NodeId) -> Span {
        let n = self.handles.node(id);
        let Some(sf) = ast::get_source_file_of_node(n) else {
            return Span {
                file: String::new(),
                line: 0,
                column: 0,
                end_line: 0,
                end_column: 0,
                start: 0,
                end: 0,
            };
        };
        let file = self.sources.norm_file_name(self.program, sf);
        let start_b = super::source::node_start_byte(sf, n);
        let end_b = super::source::raw_end(n);
        self.sources.utf16_for(sf).span(&file, start_b, end_b)
    }

    /// Triple-slash `<reference>` directives parsed by the compiler, in group order
    /// (`path`, `types`, `lib`), each with its 1-based line number.
    pub fn file_reference_directives(&mut self, file: FileId) -> Vec<(String, u32)> {
        let sf = self.handles.sf(file);
        let refs: Vec<(String, u32)> = sf
            .referenced_files()
            .iter()
            .chain(sf.type_reference_directives().iter())
            .chain(sf.lib_reference_directives().iter())
            .map(|r| (r.file_name.clone(), r.pos()))
            .collect();
        let idx = self.sources.utf16_for(sf);
        refs.into_iter()
            .map(|(name, byte_pos)| {
                let line = idx.line_and_col_u16(idx.byte_to_utf16(byte_pos)).0;
                (name, line)
            })
            .collect()
    }

    /// Semantic content SHA-256 hash over AST-guided normalized tokens of a node, matching
    /// `arch-engine`'s `ts7-evidence/content.ts`.
    pub fn node_semantic_fingerprint(&mut self, id: NodeId) -> String {
        super::fingerprint::node_semantic_fingerprint(&mut self.fingerprints, &mut self.handles, id)
    }

    fn projects(&self) -> &Projects {
        let context = self.resolution.context;
        self.projects.get_or_init(|| {
            captured_projects(
                &context.host,
                self.abs_paths,
                &context.options.config_file_path,
                &context.omitted_files,
            )
        })
    }

    pub fn verbatim_module_syntax(&self, file: &str) -> Option<bool> {
        self.projects().verbatim.get(file).copied()
    }

    /// Some(false) means a declared dependency has a possible local mapping.
    pub fn workspace_external(&self, file: &str, specifier: &str, erased: bool) -> Option<bool> {
        crate::resolver::workspace_external(
            self.resolution.context,
            self.projects(),
            file,
            specifier,
            erased,
        )
    }

    /// Query graph provenance only. Never binds a compiler symbol.
    pub fn inferred_source(
        &self,
        file: &str,
        specifier: &str,
        resolved: Option<&str>,
    ) -> Option<(String, &'static str)> {
        crate::resolver::inferred_source(
            self.resolution.context,
            self.projects(),
            file,
            specifier,
            resolved,
        )
    }

    pub fn script_context(&self, file: FileId) -> ScriptContext {
        let sf = self.handles.sf(file);
        let options = self.program.options();
        let format = self
            .program
            .get_source_file_meta_data(sf.path())
            .implied_node_format;
        let name = sf.file_name().to_ascii_lowercase();
        let extension = |ends: [&str; 2]| ends.iter().any(|end| name.ends_with(end));
        let known = format == ModuleKind::ES_NEXT || format == ModuleKind::COMMON_JS;
        let indicator = sf.external_module_indicator();
        ScriptContext {
            javascript: sf
                .as_node()
                .flags()
                .intersects(tsrs_ast::NodeFlags::JavaScriptFile),
            typescript: matches!(sf.script_kind(), ScriptKind::TS | ScriptKind::TSX),
            external_module: indicator.is_some(),
            own_module_syntax: indicator.is_some()
                && indicator != Some(sf.as_node())
                && indicator != sf.common_js_module_indicator(),
            es_format: format == ModuleKind::ES_NEXT || (!known && extension([".mjs", ".mts"])),
            common_js_format: format == ModuleKind::COMMON_JS
                || (!known && extension([".cjs", ".cts"])),
            common_js_module_option: options.module == ModuleKind::COMMON_JS
                || (options.module >= ModuleKind::NODE16
                    && options.module <= ModuleKind::NODE_NEXT),
            strict_option: match options.always_strict {
                Tristate::Unknown => options.strict != Tristate::False,
                value => value == Tristate::True,
            },
        }
    }

    pub fn resolution_of(&self, literal: NodeId) -> ModuleTarget {
        super::resolution::resolution_of(
            &self.handles,
            &self.resolution,
            self.program,
            self.abs_paths,
            literal,
        )
    }

    /// Resolve relative to a literal createRequire URL, bypassing any result
    /// cached by the compiler for a different base in the containing file.
    pub fn loader_target(&self, file: &str, base: &str, spec: &str) -> Option<ModuleTarget> {
        self.resolution.loader_target(file, base, spec)
    }

    pub fn plain_specifier_maps_to_workspace(&self, specifier: &str) -> bool {
        let plain = plain_specifier(specifier);
        plain != specifier
            && self
                .resolution
                .context
                .workspace_missing_target(plain)
                .is_some()
    }

    pub fn has_base_url(&self) -> bool {
        self.resolution.context.base_url.is_some()
    }

    /// Workspace files that leave package membership unknown, by file.
    pub fn workspace_errors(&self) -> &[ResolutionLimit] {
        self.resolution.context.workspace_errors()
    }

    /// Syntactic + semantic diagnostics for one source file (untested query #6).
    pub fn syntactic_diagnostics(&mut self, file: FileId) -> Vec<DiagnosticInfo> {
        let sf = self.handles.sf(file);
        let ctx = Context::default();
        let diags = self.program.get_syntactic_diagnostics(&ctx, Some(sf));
        diags
            .into_iter()
            .map(|d| super::diagnostics::convert_diagnostic(&mut self.sources, self.program, d))
            .collect()
    }

    pub fn semantic_diagnostics(&mut self, file: FileId) -> Vec<DiagnosticInfo> {
        let sf = self.handles.sf(file);
        let ctx = Context::default();
        let diags = self
            .program
            .get_semantic_diagnostics_with_checker(&ctx, &mut self.checker, sf);
        diags
            .into_iter()
            .map(|d| super::diagnostics::convert_diagnostic(&mut self.sources, self.program, d))
            .collect()
    }
}
