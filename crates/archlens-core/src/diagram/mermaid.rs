//! Mirrors `src/diagram/mermaid.ts`: a bounded reader for the flowchart subset. Ids of word
//! characters, `.` and `/`, `id[label]` and the other bracket shapes, `-->`, `-->|label|` and
//! `-- label -->`. Any other line is returned as not read rather than guessed.

use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;

use crate::diagram::model::{MermaidArrow, MermaidBlock, MermaidBox, NotRead};
use crate::js::{is_js_space, js_trim};

/// Longer openers first: `[[` before `[`.
const SHAPES: [(&str, &str); 8] = [
    ("[[", "]]"),
    ("[(", ")]"),
    ("([", "])"),
    ("((", "))"),
    ("{{", "}}"),
    ("[", "]"),
    ("(", ")"),
    ("{", "}"),
];

/// Compiles a JavaScript pattern, with `\s` and `.` spelled out because the regex crate's differ.
fn pattern(source: &str) -> Regex {
    let space =
        r"[\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]";
    let dot = r"[^\n\r\x{2028}\x{2029}]";
    Regex::new(&source.replace("{s}", space).replace("{.}", dot)).expect("static regex")
}

static OPENING: LazyLock<Regex> = LazyLock::new(|| pattern("^{s}*(`{3,}|~{3,})({.}*)$"));
static HEADER: LazyLock<Regex> =
    LazyLock::new(|| pattern("^(?:graph|flowchart)(?:{s}+(TD|TB|BT|RL|LR))?{s}*;?$"));
static PLAIN_ARROW: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^{s}*-->{s}*(?:\|([^|]*)\|{s}*)?"));
static TEXT_ARROW: LazyLock<Regex> = LazyLock::new(|| pattern("^{s}*--{s}+([^-]{.}*?){s}+-->{s}*"));

struct Node<'a> {
    id: &'a str,
    label: Option<&'a str>,
}

/// The node at `at` and where it ends.
fn node(text: &str, at: usize) -> Option<(Node<'_>, usize)> {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/');
    let rest = &text[at..];
    let length = rest.find(|c| !word(c)).unwrap_or(rest.len());
    if length == 0 {
        return None;
    }
    let (id, mut end) = (&rest[..length], at + length);
    let shape = SHAPES
        .iter()
        .find(|(open, _)| text[end..].starts_with(open));
    let Some((open, close)) = shape else {
        return Some((Node { id, label: None }, end));
    };
    let mut start = end + open.len();
    let stop;
    if text[start..].starts_with('"') {
        start += 1;
        stop = start + text[start..].find('"')?;
        if !text[stop + 1..].starts_with(close) {
            return None;
        }
        end = stop + 1 + close.len();
    } else {
        stop = start + text[start..].find(close)?;
        end = stop + close.len();
    }
    let label = Some(js_trim(&text[start..stop]));
    Some((Node { id, label }, end))
}

/// One statement: a node, or a chain of nodes joined by arrows with optional labels.
fn statement(text: &str) -> Option<(Vec<Node<'_>>, Vec<Option<&str>>)> {
    let (mut nodes, mut labels) = (Vec::new(), Vec::new());
    let mut at = 0;
    loop {
        let (found, end) = node(text, at)?;
        nodes.push(found);
        at = end;
        if at == text.len() {
            return Some((nodes, labels));
        }
        let rest = &text[at..];
        let arrow = PLAIN_ARROW
            .captures(rest)
            .or_else(|| TEXT_ARROW.captures(rest))?;
        at += arrow.get(0).map_or(0, |m| m.end());
        labels.push(
            arrow
                .get(1)
                .map(|m| js_trim(m.as_str()))
                .filter(|label| !label.is_empty()),
        );
    }
}

/// Whether `line` closes a fence of at least `length` of `marker`.
fn closes(line: &str, marker: char, length: usize) -> bool {
    let fence = line.trim_matches(is_js_space);
    fence.len() >= length && fence.chars().all(|c| c == marker)
}

// @topic mermaid-diagram-checking
pub fn read_mermaid(markdown: &str) -> Vec<MermaidBlock> {
    // `split(/\r?\n/)`: a `\r` with no `\n` after it stays.
    let mut lines: Vec<&str> = markdown.split('\n').collect();
    let last = lines.len() - 1;
    for line in &mut lines[..last] {
        *line = line.strip_suffix('\r').unwrap_or(*line);
    }
    let mut blocks = Vec::new();
    let mut numbered = lines.into_iter().zip(1u32..);
    while let Some((line, number)) = numbered.next() {
        let Some(opening) = OPENING.captures(line) else {
            continue;
        };
        let (fence, info) = (&opening[1], js_trim(&opening[2]));
        let marker = if fence.starts_with('`') { '`' } else { '~' };
        if marker == '`' && info.contains('`') {
            continue;
        }
        let mut body = numbered
            .by_ref()
            .take_while(|(line, _)| !closes(line, marker, fence.len()));
        if info == "mermaid" {
            blocks.push(read_block(number, &mut body));
        }
        // Consumes what is left of the block, up to and with its closing fence.
        body.for_each(drop);
    }
    blocks
}

fn read_block<'a>(line: u32, body: &mut impl Iterator<Item = (&'a str, u32)>) -> MermaidBlock {
    let mut block = MermaidBlock {
        line,
        direction: None,
        boxes: Vec::new(),
        arrows: Vec::new(),
        not_read: Vec::new(),
    };
    let mut boxes: IndexMap<&str, MermaidBox> = IndexMap::new();
    let mut statements = body
        .map(|(text, line)| {
            let text = js_trim(text);
            (text.strip_suffix(';').unwrap_or(text), line)
        })
        .filter(|(text, _)| !text.is_empty() && !text.starts_with("%%"));
    let Some(header) = statements
        .next()
        .and_then(|(text, _)| HEADER.captures(text))
    else {
        return block;
    };
    block.direction = Some(header.get(1).map_or("TB", |m| m.as_str()).to_string());
    for (text, line) in statements {
        let parsed = if text == "end" { None } else { statement(text) };
        let Some((nodes, labels)) = parsed else {
            block.not_read.push(NotRead {
                line,
                text: text.to_string(),
            });
            continue;
        };
        for n in &nodes {
            let entry = boxes.entry(n.id);
            match entry {
                indexmap::map::Entry::Vacant(vacant) => {
                    vacant.insert(MermaidBox {
                        id: n.id.to_string(),
                        label: n.label.unwrap_or(n.id).to_string(),
                        line,
                    });
                }
                indexmap::map::Entry::Occupied(mut occupied) => {
                    let known = occupied.get_mut();
                    if let Some(label) = n.label.filter(|l| !l.is_empty())
                        && known.label == known.id
                    {
                        known.label = label.to_string();
                    }
                }
            }
        }
        for (pair, label) in nodes.windows(2).zip(labels) {
            block.arrows.push(MermaidArrow {
                from: pair[0].id.to_string(),
                to: pair[1].id.to_string(),
                label: label.map(str::to_string),
                line,
            });
        }
    }
    block.boxes = boxes.into_values().collect();
    block
}

#[cfg(test)]
mod tests {
    //! `mermaid_case.json` holds what `dist` of `src/diagram/mermaid.ts` reads from its text.
    use super::*;
    use serde_json::Value;

    #[test]
    fn blocks_are_read_as_typescript_reads_them() {
        let case: Value = serde_json::from_str(include_str!("mermaid_case.json")).unwrap();
        let blocks = read_mermaid(case["markdown"].as_str().unwrap());
        assert_eq!(serde_json::to_value(blocks).unwrap(), case["blocks"]);
    }
}
