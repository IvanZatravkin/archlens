use crate::config::strip_virtual_root;
use crate::utf16::Utf16Index;
use std::collections::HashMap;
use tsrs_ast::{Kind, Node, SourceFile};
use tsrs_compiler::Program;
use tsrs_core::P;
use tsrs_scanner::skip_trivia;

pub(super) fn raw_pos(node: P<Node>) -> u32 {
    match node.pos() {
        tsrs_core::TextPos::Source(p) => p.get(),
        tsrs_core::TextPos::Synthetic => 0,
    }
}

pub(super) fn raw_end(node: P<Node>) -> u32 {
    match node.end() {
        tsrs_core::TextPos::Source(p) => p.get(),
        tsrs_core::TextPos::Synthetic => 0,
    }
}

pub(super) fn node_start_byte(sf: P<SourceFile>, node: P<Node>) -> u32 {
    let text = sf.text();
    let mut pos = skip_trivia(text, raw_pos(node));
    // Inside JSDoc comments (`/**\n *   prop: T */`), `skip_trivia` stops on the leading `*`.
    // A valid non-JSDoc `PropertySignature` never starts with `*`; advance past JSDoc margin `*`
    // and horizontal whitespace to match TS7 `getStart()`.
    if node.kind() == Kind::PropertySignature && text.as_bytes().get(pos as usize) == Some(&b'*') {
        let bytes = text.as_bytes();
        let mut i = pos as usize;
        while i < bytes.len() && (bytes[i] == b'*' || bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        pos = i as u32;
    }
    pos
}

pub(super) struct SourceState<'a> {
    pub(super) user_sources: &'a [P<SourceFile>],
    pub(super) user_source_by_rel: &'a HashMap<String, P<SourceFile>>,
    utf16_by_path: &'a HashMap<String, Utf16Index>,
    extra_utf16: HashMap<String, Utf16Index>,
}

impl<'a> SourceState<'a> {
    pub(super) fn new(
        user_sources: &'a [P<SourceFile>],
        user_source_by_rel: &'a HashMap<String, P<SourceFile>>,
        utf16_by_path: &'a HashMap<String, Utf16Index>,
    ) -> Self {
        Self {
            user_sources,
            user_source_by_rel,
            utf16_by_path,
            extra_utf16: HashMap::new(),
        }
    }

    pub(super) fn utf16_for(&mut self, sf: P<SourceFile>) -> &Utf16Index {
        let name = sf.file_name();
        if let Some(idx) = self.utf16_by_path.get(name) {
            return idx;
        }
        self.extra_utf16
            .entry(name.to_string())
            .or_insert_with(|| Utf16Index::new(sf.text()))
    }

    pub(super) fn norm_file_name(&self, program: &Program, sf: P<SourceFile>) -> String {
        if self.is_source_library_raw(program, sf) {
            sf.file_name().to_string()
        } else {
            strip_virtual_root(sf.file_name())
                .unwrap_or(sf.file_name())
                .to_string()
        }
    }

    pub(super) fn is_source_library_raw(&self, program: &Program, sf: P<SourceFile>) -> bool {
        program.is_source_file_default_library(sf.path())
            || crate::ts7_libs::is_ts7_lib_path(sf.file_name())
            || sf.file_name().starts_with("bundled:///")
    }
}
