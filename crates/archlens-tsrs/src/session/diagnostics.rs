use archlens_types::ts::DiagnosticInfo;
use tsrs_compiler::Program;
use tsrs_core::P;

pub(super) fn convert_diagnostic(
    source: &mut super::source::SourceState<'_>,
    program: &Program,
    d: P<tsrs_ast::Diagnostic>,
) -> DiagnosticInfo {
    let file_sf = d.file();
    let file = file_sf.map(|sf| source.norm_file_name(program, sf));
    let (pos, end, line) = match (file_sf, d.pos(), d.end()) {
        (Some(sf), Some(bp), Some(be)) => {
            let idx = source.utf16_for(sf);
            let u16_pos = idx.byte_to_utf16(bp);
            let u16_end = idx.byte_to_utf16(be);
            let (ln, _) = idx.line_and_col_u16(u16_pos);
            (u16_pos, u16_end, Some(ln))
        }
        _ => (0, 0, None),
    };
    let message_chain = d
        .message_chain()
        .iter()
        .map(|child| child.localize())
        .collect();
    DiagnosticInfo {
        code: d.code(),
        file,
        pos,
        end,
        line,
        text: d.localize(),
        message_chain,
    }
}
