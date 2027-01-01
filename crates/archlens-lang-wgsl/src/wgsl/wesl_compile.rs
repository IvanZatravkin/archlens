use serde::Deserialize;
use serde_json::json;
use std::collections::BTreeMap;
use std::ops::Range;
use wesl::{Compiler, ManglerKind, resolver::VirtualResolver, syntax::ModulePath};
use wgsl_parse::{SyntaxNode, lexer::Lexer};

#[derive(Deserialize)]
#[serde(untagged)]
enum Request {
    Compile {
        main: String,
        modules: Vec<(String, String)>,
    },
    Diagnostics {
        source: String,
        authored: String,
        spans: BTreeMap<String, [usize; 2]>,
        labels: Vec<Range<usize>>,
    },
}

// Formatting changes whitespace and linking renames imports. Match tokens only inside
// the same declaration and only when the occurrence count survived lowering.
pub(super) fn occurrences(source: &str, range: Range<usize>, token: &str) -> Vec<Range<usize>> {
    let Some(text) = source.get(range.clone()) else {
        return Vec::new();
    };
    Lexer::new(text)
        .flatten()
        .filter(|&(start, _, end)| &text[start..end] == token)
        .map(|(start, _, end)| range.start + start..range.start + end)
        .collect()
}

fn diagnostics(
    source: &str,
    authored: &str,
    spans: &BTreeMap<String, [usize; 2]>,
    labels: Vec<Range<usize>>,
) -> String {
    let syntax = wgsl_parse::parse_str(source).ok();
    let mapped: Vec<_> = labels
        .into_iter()
        .filter_map(|label| {
            let decl = syntax.as_ref()?.global_declarations.iter().find(|decl| {
                let span = decl.span();
                span.start <= label.start && label.end <= span.end
            })?;
            let &[start, end] = spans.get(&decl.ident()?.to_string())?;
            let token = source.get(label.clone())?;
            let generated = occurrences(source, decl.span().start..decl.span().end, token);
            let original = occurrences(authored, start..end, token);
            if original.len() == generated.len()
                && let Some(index) = generated.iter().position(|span| span == &label)
            {
                return Some(original[index].clone());
            }
            Some(start..end)
        })
        .collect();
    json!({ "error_spans": mapped }).to_string()
}

pub(super) fn compile(input: &[u8]) -> String {
    let (main, modules) = match serde_json::from_slice(input) {
        Ok(Request::Compile { main, modules }) => (ModulePath::from_path(main), modules),
        Ok(Request::Diagnostics {
            source,
            authored,
            spans,
            labels,
        }) => return diagnostics(&source, &authored, &spans, labels),
        Err(error) => return json!({ "error": error.to_string() }).to_string(),
    };
    let mut resolver = VirtualResolver::new();
    for (path, source) in modules {
        resolver.add_module(ModulePath::from_path(path), source.into());
    }
    let mut compiler = Compiler::default().with_resolver(resolver);
    compiler.options.keep_main = true;
    // Repository directory names need not be legal WGSL identifiers.
    compiler.options.mangler = ManglerKind::Hash;
    match compiler.compile_module(&main) {
        Ok(result) => {
            // Imported declarations affect the IR, but only the main module owns these anchors.
            let spans: BTreeMap<_, _> = result
                .modules
                .iter()
                .filter(|module| module.path == main)
                .flat_map(|module| &module.syntax.global_declarations)
                .filter_map(|decl| {
                    let span = decl.span();
                    Some((decl.ident()?.to_string(), [span.start, span.end]))
                })
                .collect();
            json!({ "source": result.to_string(), "spans": spans }).to_string()
        }
        Err(error) => {
            let diagnostic = error.diagnostic();
            let spans: Vec<_> = diagnostic
                .detail
                .span
                .iter()
                .filter(|_| {
                    diagnostic
                        .detail
                        .module_path
                        .as_ref()
                        .is_none_or(|path| path == &main)
                })
                .map(|span| json!({ "start": span.start, "end": span.end }))
                .collect();
            json!({ "error": diagnostic.render_plain(), "error_spans": spans }).to_string()
        }
    }
}
