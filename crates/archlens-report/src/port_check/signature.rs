//! Whether a box's own functions name the type its port declares. A type that merely exists says
//! nothing about the box.

use std::sync::LazyLock;

use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{FlowSide, PortDirection, ReportTypeModel, ResolvedAnchor};
use regex::Regex;

use super::Checker;
use super::sides::{end_line, rust_signature};

pub(super) fn unshown_detail(direction: PortDirection) -> String {
    let verb = match direction {
        PortDirection::Output => "produces",
        PortDirection::Input => "takes",
    };
    format!("type exists; whether this box {verb} it was not checked")
}

/// The name a type is declared under, read from its definition; its label when that declares none.
fn declared_name(model: &ReportTypeModel) -> String {
    static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:interface|type|struct|enum|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)")
            .expect("a fixed pattern")
    });
    let definition = js_string(Some(&model.definition));
    DECLARATION.captures(&definition).map_or_else(
        || js_string(Some(&model.label)),
        |found| found[1].to_string(),
    )
}

/// The parameter list and what follows it, of a function signature in TypeScript or Rust syntax.
fn split_signature(signature: &str) -> Option<(&str, &str)> {
    let start = signature.find("fn ").unwrap_or(0);
    let mut depth = 0_i32;
    let mut open = None;
    let mut previous = ' ';
    for (at, c) in signature.char_indices().skip_while(|(at, _)| *at < start) {
        match c {
            '<' | '(' | '[' | '{' => {
                if c == '(' && depth == 0 {
                    open = Some(at);
                }
                depth += 1;
            }
            '>' if matches!(previous, '=' | '-') => {}
            '>' | ')' | ']' | '}' => {
                depth -= 1;
                if c == ')'
                    && depth == 0
                    && let Some(open) = open
                {
                    return Some((&signature[open + 1..at], &signature[at + 1..]));
                }
            }
            _ => {}
        }
        previous = c;
    }
    None
}

fn names(text: &str, name: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    !name.is_empty()
        && text.match_indices(name).any(|(at, found)| {
            !text[..at].chars().next_back().is_some_and(word)
                && !text[at + found.len()..].chars().next().is_some_and(word)
        })
}

/// True when one of the signatures names the type among its parameters (input) or its return (output).
pub(super) fn signatures_name(
    signatures: &[String],
    direction: PortDirection,
    model: &ReportTypeModel,
) -> bool {
    let name = declared_name(model);
    signatures.iter().any(|signature| {
        split_signature(signature).is_some_and(|(input, output)| {
            let part = match direction {
                PortDirection::Input => input,
                PortDirection::Output => output,
            };
            names(part, &name)
        })
    })
}

impl Checker<'_, '_, '_> {
    /// The signatures of the functions the box's anchors point into.
    pub(super) fn box_signatures(
        &mut self,
        side: FlowSide,
        anchors: &[ResolvedAnchor],
    ) -> Vec<String> {
        let mut signatures = Vec::new();
        for anchor in anchors.iter().filter(|anchor| anchor.side == side) {
            let overlaps = |line: u32, last: u32| line <= anchor.end_line && last >= anchor.line;
            if anchor.file.ends_with(".rs") {
                let rust = self.rust_side(side);
                signatures.extend(
                    rust.declarations
                        .get(&anchor.file)
                        .into_iter()
                        .flatten()
                        .filter(|entity| {
                            entity.subkind.as_deref() == Some("function")
                                && overlaps(entity.location.line, end_line(entity))
                        })
                        .filter_map(|entity| rust_signature(entity).map(str::to_string)),
                );
                continue;
            }
            let symbol = anchor.symbol.as_deref().filter(|id| !id.is_empty());
            let nodes = match symbol {
                Some(id) => self.ts.symbol(side, Some(id)).into_iter().collect(),
                None => self
                    .ts
                    .declarations(side, &anchor.file)
                    .iter()
                    .copied()
                    .filter(|node| overlaps(node.location.line, node.location.end_line))
                    .collect::<Vec<_>>(),
            };
            signatures.extend(
                nodes
                    .iter()
                    .filter(|node| node.callable == Some(true))
                    .map(|node| node.signature.clone()),
            );
        }
        signatures
    }
}

#[cfg(test)]
mod tests {
    use super::{names, split_signature};

    #[test]
    fn a_signature_names_the_type_on_the_side_of_the_port() {
        let listen = split_signature("fn listen(port: u16) -> Result<(), Error>").unwrap();
        assert!(!names(listen.1, "World"));
        let load = split_signature("fn load(path: &Path) -> World").unwrap();
        assert!(names(load.1, "World") && !names(load.0, "World"));
    }
}
