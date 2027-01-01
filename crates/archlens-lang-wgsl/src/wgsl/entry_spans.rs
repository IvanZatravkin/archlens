//! Where entry points are written. Naga keeps no span for them; wgsl-parse does.

use wgsl_parse::{SyntaxNode, syntax::TranslationUnit};

use super::{SpanFact, wesl_compile};

// @topic wgsl-shader-analysis
/// One span per entry point, from `fn` to the closing brace; none when wgsl-parse cannot say.
pub(super) fn entry_point_spans(
    source: &str,
    entries: &[naga::ir::EntryPoint],
) -> Vec<Option<SpanFact>> {
    let syntax = (!entries.is_empty())
        .then(|| wgsl_parse::parse_str(source).ok())
        .flatten();
    entries
        .iter()
        .map(|entry| span_of(syntax.as_ref()?, source, &entry.name))
        .collect()
}

fn span_of(syntax: &TranslationUnit, source: &str, name: &str) -> Option<SpanFact> {
    let declared = syntax
        .global_declarations
        .iter()
        .find(|decl| decl.ident().is_some_and(|ident| ident.to_string() == name))?;
    let span = declared.span();
    // The declaration span starts at its attributes; regular functions start at `fn`.
    let keyword = wesl_compile::occurrences(source, span.start..span.end, "fn");
    Some(SpanFact {
        start: keyword.first()?.start as u32,
        end: span.end as u32,
    })
}
