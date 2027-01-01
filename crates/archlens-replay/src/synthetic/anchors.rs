use std::collections::{HashMap, HashSet};

use archlens_core::SourceNode;
use archlens_report::assignability::{TsReturnReceiptTarget, TsTypeTarget};
use archlens_types::EngineSnapshot;

use super::fixtures::ReceiptFixture;

#[derive(Clone, Debug)]
pub(super) struct CallableAnchor {
    name: String,
    file: String,
    line: u32,
}

impl CallableAnchor {
    pub(super) fn name(&self) -> &str {
        &self.name
    }

    pub(super) fn file(&self) -> &str {
        &self.file
    }

    pub(super) fn line(&self) -> u32 {
        self.line
    }
}

fn split_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect()
}

fn utf16_col_1based(line: &str, byte_idx: usize) -> u32 {
    line[..byte_idx].encode_utf16().count() as u32 + 1
}

/// Deterministic anchor selection over captured non-test `.ts`/`.tsx` files matching `proof.cjs`.
pub(super) fn select_anchors(
    snapshot: &EngineSnapshot,
    receipt_calls: &[ReceiptFixture],
) -> (
    Vec<TsTypeTarget>,
    Vec<TsReturnReceiptTarget>,
    CallableAnchor,
) {
    let mut targets: Vec<TsTypeTarget> = Vec::new();
    let mut calls: Vec<TsReturnReceiptTarget> = Vec::new();
    let mut callable: Option<CallableAnchor> = None;

    let files: Vec<&str> = snapshot
        .files
        .keys()
        .map(String::as_str)
        .filter(|f| {
            super::scan::TS_EXT_RE.is_match(f) && !super::scan::EXCLUDED_FIXTURE_RE.is_match(f)
        })
        .collect();

    for entry in receipt_calls {
        let text = snapshot
            .files
            .get(&entry.file)
            .and_then(|src| split_lines(src).get((entry.line - 1) as usize).copied())
            .unwrap_or_else(|| panic!("Missing receipt fixture: {}:{}", entry.file, entry.line));
        let byte_idx = text
            .find(&entry.needle)
            .unwrap_or_else(|| panic!("Missing receipt fixture needle: {}", entry.needle));
        calls.push(TsReturnReceiptTarget {
            file: entry.file.clone(),
            line: entry.line,
            column: utf16_col_1based(text, byte_idx),
            end_line: None,
            end_column: None,
            kind: Some("calls".to_string()),
        });
    }

    for file in files {
        let src = &snapshot.files[file];
        let lines = split_lines(src);
        for (i, line_text) in lines.iter().enumerate() {
            let line_num = (i + 1) as u32;
            if targets.len() < 2
                && let Some(caps) = super::scan::TYPE_EXPORT_RE.captures(line_text)
            {
                targets.push(TsTypeTarget {
                    name: caps.get(1).unwrap().as_str().to_string(),
                    file: file.to_string(),
                    line: line_num,
                    end_line: line_num,
                });
            }
            if callable.is_none()
                && let Some(caps) = super::scan::FN_EXPORT_RE.captures(line_text)
            {
                callable = Some(CallableAnchor {
                    name: caps.get(1).unwrap().as_str().to_string(),
                    file: file.to_string(),
                    line: line_num,
                });
            }
            if receipt_calls.is_empty()
                && calls.len() < 2
                && !calls.iter().any(|c| c.file == file)
                && let Some(caps) = super::scan::CALL_LINE_RE.captures(line_text)
            {
                let whole = caps.get(0).unwrap();
                let callee = caps.get(1).unwrap();
                if let Some(rel) = whole.as_str().rfind(callee.as_str()) {
                    let col_byte = whole.start() + rel;
                    calls.push(TsReturnReceiptTarget {
                        file: file.to_string(),
                        line: line_num,
                        column: utf16_col_1based(line_text, col_byte),
                        end_line: None,
                        end_column: None,
                        kind: Some("calls".to_string()),
                    });
                }
            }
            if targets.len() == 2
                && calls.len() == 2
                && let Some(callable) = callable
            {
                return (targets, calls, callable);
            }
        }
    }

    panic!("Insufficient captured spans for report fixture");
}

pub(super) fn spans_overlap_lines(a_start: u32, a_end: u32, b_start: u32, b_end: u32) -> bool {
    a_start <= b_end && b_start <= a_end
}

fn span_size(node: &SourceNode) -> (u32, u32) {
    let lines = node.location.end_line.saturating_sub(node.location.line);
    let cols = node
        .location
        .end_column
        .unwrap_or(u32::MAX)
        .saturating_sub(node.location.column);
    (lines, cols)
}

pub(super) fn is_concrete_callable_kind(kind: &str) -> bool {
    matches!(kind, "function" | "constructor" | "method")
}

pub(super) fn collect_box_scope<'a>(
    file: &str,
    line: u32,
    nodes_by_file: &HashMap<&str, Vec<&'a SourceNode>>,
    children_by_owner: &HashMap<&str, Vec<&'a SourceNode>>,
) -> HashSet<String> {
    let mut scope = HashSet::new();
    let Some(file_nodes) = nodes_by_file.get(file) else {
        return scope;
    };
    let narrowest = file_nodes
        .iter()
        .copied()
        .filter(|n| n.location.line <= line && n.location.end_line >= line)
        .min_by_key(|n| span_size(n));

    if let Some(root) = narrowest {
        let mut queue: Vec<&str> = vec![root.id.as_str()];
        scope.insert(root.id.clone());
        let mut i = 0;
        while i < queue.len() {
            let cur = queue[i];
            i += 1;
            if let Some(kids) = children_by_owner.get(cur) {
                for kid in kids {
                    if scope.insert(kid.id.clone()) {
                        queue.push(kid.id.as_str());
                    }
                }
            }
        }
    } else {
        for n in file_nodes {
            if spans_overlap_lines(n.location.line, n.location.end_line, line, line) {
                scope.insert(n.id.clone());
                if let Some(kids) = children_by_owner.get(n.id.as_str()) {
                    for kid in kids {
                        scope.insert(kid.id.clone());
                    }
                }
            }
        }
    }
    scope
}
