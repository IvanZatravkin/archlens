use std::collections::{HashMap, HashSet};

use archlens_types::graph::{Located, WgslIrOnly, WgslPosition, WgslSpan};

use super::ir::NagaIr;

const NO_SYNTAX: &str =
    "wgsl-parse 0.6.0 is unavailable; authored declarations and calls were not collected";

/// 1-based line and UTF-16 column of each requested byte offset that falls on a character boundary.
fn positions_for(source: &str, requested: &[u32]) -> HashMap<u32, WgslPosition> {
    let mut remaining: HashSet<u32> = requested.iter().copied().collect();
    let mut positions = HashMap::new();
    let (mut offset, mut line, mut column) = (0u32, 1u32, 1u32);
    if remaining.remove(&0) {
        positions.insert(0, WgslPosition { line, column });
    }
    for character in source.chars() {
        if remaining.is_empty() {
            break;
        }
        offset += character.len_utf8() as u32;
        if character == '\n' {
            line += 1;
            column = 1;
        } else {
            column += character.len_utf16() as u32;
        }
        if remaining.remove(&offset) {
            positions.insert(offset, WgslPosition { line, column });
        }
    }
    positions
}

pub(super) fn ir_only(source: &str, ir: NagaIr) -> (WgslIrOnly, Option<String>) {
    let offsets: Vec<u32> = match &ir {
        NagaIr::Ok(module) => {
            let contracts = module
                .bindings
                .iter()
                .map(|item| item.span)
                .chain(module.structs.iter().map(|item| item.span))
                .chain(module.entry_points.iter().map(|item| item.span))
                .filter(|span| span.end > span.start);
            module
                .functions
                .iter()
                .map(|function| function.span)
                .chain(contracts)
                .flat_map(|span| [span.start, span.end])
                .collect()
        }
        NagaIr::Err(error) => error
            .error_spans
            .iter()
            .flatten()
            .flat_map(|span| [span.start, span.end])
            .collect(),
    };
    let positions = positions_for(source, &offsets);
    let mut facts = WgslIrOnly {
        unavailable: NO_SYNTAX.to_owned(),
        wesl_compiled: None,
        functions: Vec::new(),
        bindings: None,
        structs: None,
        entry_points: None,
        error: None,
        message: None,
        error_spans: None,
    };
    let version = match ir {
        NagaIr::Ok(module) => {
            facts.functions = module
                .functions
                .into_iter()
                .map(|fact| Located {
                    start: positions.get(&fact.span.start).copied(),
                    end: positions.get(&fact.span.end).copied(),
                    fact,
                })
                .collect();
            facts.bindings = Some(located(module.bindings, &positions, |item| item.span));
            facts.structs = Some(located(module.structs, &positions, |item| item.span));
            facts.entry_points = Some(located(module.entry_points, &positions, |item| item.span));
            module.helper_equivalence_version
        }
        NagaIr::Err(error) => {
            facts.error = Some(error.error);
            facts.message = error.message;
            facts.error_spans = error.error_spans.map(|spans| {
                spans
                    .into_iter()
                    .map(|span| Located {
                        start: positions.get(&span.start).copied(),
                        end: positions.get(&span.end).copied(),
                        fact: span,
                    })
                    .collect()
            });
            None
        }
    };
    (facts, version)
}

/// Contract items with an empty span have no position.
fn located<T>(
    items: Vec<T>,
    positions: &HashMap<u32, WgslPosition>,
    span: impl Fn(&T) -> WgslSpan,
) -> Vec<Located<T>> {
    items
        .into_iter()
        .map(|fact| {
            let span = span(&fact);
            let at = |offset| {
                (span.end > span.start)
                    .then(|| positions.get(&offset).copied())
                    .flatten()
            };
            Located {
                start: at(span.start),
                end: at(span.end),
                fact,
            }
        })
        .collect()
}
