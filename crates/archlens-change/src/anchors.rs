//! Mirrors `src/review/anchors.ts`: resolves what an author points at against one captured side.

use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;

use archlens_core::js::js_trim;
use archlens_core::model::{
    AuthoredAnchorSpec, FlowInspectTarget, FlowLocation, FlowSide, Location, NodeDelta,
    ReviewViewsData, SourceNode,
};

// @topic anchor-resolution
pub fn side_node(node: &NodeDelta, side: FlowSide) -> Option<&SourceNode> {
    match side {
        FlowSide::Base => node.before.as_ref(),
        FlowSide::Head => node.after.as_ref(),
    }
}

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLocation {
    pub side: FlowSide,
    pub file: String,
    pub line: u32,
    pub end_line: Option<u32>,
    /// The source text of the location.
    pub text: String,
}

// @topic anchor-resolution
/// The error is the reason.
pub fn resolve_location(
    data: &ReviewViewsData,
    side: FlowSide,
    file: &str,
    line: Option<u32>,
    end_line: Option<u32>,
) -> Result<ResolvedLocation, String> {
    let side_name = side.as_str();
    let sources = match side {
        FlowSide::Base => &data.review.sources.base,
        FlowSide::Head => &data.review.sources.head,
    };
    let Some(raw) = sources.get(file) else {
        return Err(format!(
            "Source file \"{file}\" not captured on {side_name} revision"
        ));
    };
    // `split(/\r?\n/)`: a final newline leaves an empty last line, and a lone `\r` stays.
    let mut lines: Vec<&str> = raw.split('\n').collect();
    let last = lines.len() - 1;
    for text in &mut lines[..last] {
        *text = text.strip_suffix('\r').unwrap_or(text);
    }
    let start = line.unwrap_or(1);
    let end = end_line.unwrap_or(start);
    let count = lines.len();
    if start < 1 || start as usize > count || end < start || end as usize > count {
        let out = if end as usize > count { end } else { start };
        return Err(format!(
            "Line {out} out of bounds for {side_name}:{file} (1..{count})"
        ));
    }
    Ok(ResolvedLocation {
        side,
        file: file.to_owned(),
        line: start,
        end_line: Some(end),
        text: js_trim(&lines[start as usize - 1..end as usize].join("\n")).to_owned(),
    })
}

// @topic anchor-resolution
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SymbolNodeFailure {
    NotFound,
    Ambiguous,
}

// @topic anchor-resolution
/// The error carries the reason.
pub fn resolve_symbol_node<'a>(
    nodes: &'a [NodeDelta],
    side: FlowSide,
    symbol: &str,
    file: Option<&str>,
) -> Result<&'a NodeDelta, (SymbolNodeFailure, String)> {
    // An empty file name filters nothing, as any falsy value does in the source.
    let file = file.filter(|file| !file.is_empty());
    let on_side: Vec<(&NodeDelta, &SourceNode)> = nodes
        .iter()
        .filter_map(|n| side_node(n, side).map(|s| (n, s)))
        .filter(|(n, s)| {
            n.node.kind != "package"
                && n.node.kind != "unresolved"
                && file.is_none_or(|file| s.file == file || n.node.file == file)
        })
        .collect();
    let mut pool: Vec<_> = on_side
        .iter()
        .filter(|(n, _)| n.node.id == symbol)
        .collect();
    if pool.is_empty() {
        let suffix = format!("#{symbol}");
        pool = on_side
            .iter()
            .filter(|(n, s)| {
                s.qualified_name == symbol || s.name == symbol || n.node.id.ends_with(&suffix)
            })
            .collect();
    }
    let side_name = side.as_str();
    let Some(&&(first, _)) = pool.first() else {
        return Err((
            SymbolNodeFailure::NotFound,
            format!("Symbol \"{symbol}\" not found on {side_name} revision"),
        ));
    };
    let files: IndexSet<&str> = pool.iter().map(|(_, s)| s.file.as_str()).collect();
    if files.len() > 1 {
        let files: Vec<&str> = files.into_iter().collect();
        return Err((
            SymbolNodeFailure::Ambiguous,
            format!(
                "Ambiguous symbol \"{symbol}\" across multiple files on {side_name} revision ({})",
                files.join(", ")
            ),
        ));
    }
    Ok(pool
        .iter()
        .find(|(n, _)| n.node.kind != "file")
        .map_or(first, |&&(n, _)| n))
}

// @topic anchor-resolution
pub fn to_core_loc(loc: &FlowLocation) -> Location {
    Location {
        file: loc.file.clone(),
        line: loc.line,
        end_line: loc.end_line.unwrap_or(loc.line),
        column: 1,
        end_column: None,
        start: None,
        end: None,
    }
}

// @topic anchor-resolution
pub fn to_flow_loc(side: FlowSide, loc: &Location) -> FlowLocation {
    FlowLocation {
        side,
        file: loc.file.clone(),
        line: loc.line,
        end_line: Some(loc.line.max(loc.end_line)),
    }
}

// @topic anchor-resolution
pub fn dec_inspect(side: FlowSide, id: &str, label: &str, loc: &Location) -> FlowInspectTarget {
    let at = |wanted| (side == wanted).then(|| loc.clone());
    FlowInspectTarget::DecisionEvidence {
        id: id.to_owned(),
        label: label.to_owned(),
        before: at(FlowSide::Base),
        after: at(FlowSide::Head),
    }
}

// @topic anchor-resolution
pub fn line_matches(loc: &Location, target: &FlowLocation) -> bool {
    loc.file == target.file
        && loc.line <= target.end_line.unwrap_or(target.line)
        && loc.line.max(loc.end_line) >= target.line
}

// `.` of JavaScript stops at its four line ends, and `\d` is ASCII.
static FILE_AND_LINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([^\n\r\u{2028}\u{2029}]*):([0-9]+)(?:-([0-9]+))?$").expect("a fixed pattern")
});

static SOURCE_EXTENSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(?:[cm]?[tj]sx?|py|rs|go|rb|wgsl|md|json|ya?ml|css|html|txt|sh)$")
        .expect("a fixed pattern")
});

// @topic anchor-resolution
/// An anchor written as one string: `file:line[-end]`, a file, or a symbol.
pub fn parse_anchor_string(
    raw: &str,
    has_source_file: impl Fn(&str) -> bool,
) -> AuthoredAnchorSpec {
    let mut spec = AuthoredAnchorSpec {
        label: Some(raw.to_owned()),
        symbol: None,
        file: None,
        line: None,
        end_line: None,
    };
    if let Some(found) = FILE_AND_LINE.captures(raw) {
        // No source file has more lines than `u32` holds, so a larger number saturates.
        let number = |digits: &str| digits.parse::<u32>().unwrap_or(u32::MAX);
        let line = number(&found[2]);
        spec.file = Some(found[1].to_owned());
        spec.line = Some(line);
        spec.end_line = found
            .get(3)
            .map(|end| number(end.as_str()))
            .filter(|&end| end >= line);
    } else if has_source_file(raw)
        || raw.contains('/')
        || SOURCE_EXTENSION.is_match(&raw.to_ascii_lowercase())
    {
        spec.file = Some(raw.to_owned());
    } else {
        spec.symbol = Some(raw.to_owned());
    }
    spec
}

// @topic anchor-resolution
/// The declaration or function around a location, to open beside it.
pub fn build_inspect_target(
    data: &ReviewViewsData,
    nodes_by_id: &IndexMap<&str, &NodeDelta>,
    side: FlowSide,
    loc: Option<&FlowLocation>,
    label: Option<&str>,
) -> Option<FlowInspectTarget> {
    let loc = loc?;
    let holds = |at: &Location| at.line <= loc.line && at.end_line >= loc.line;
    let node = nodes_by_id.values().find(|n| {
        n.node.kind != "file"
            && side_node(n, side).is_some_and(|s| s.file == loc.file && holds(&s.location))
    });
    let function = data.decisions.as_ref().and_then(|decisions| {
        let snapshot = match side {
            FlowSide::Base => &decisions.base,
            FlowSide::Head => &decisions.head,
        };
        snapshot
            .functions
            .values()
            .find(|f| f.location.file == loc.file && holds(&f.location))
    });
    let id = node
        .map(|n| &n.node.id)
        .or(function.map(|f| &f.id))
        .unwrap_or(&loc.file);
    let label = label.unwrap_or_else(|| {
        node.map(|n| &n.node.qualified_name)
            .or(function.map(|f| &f.name))
            .unwrap_or(&loc.file)
    });
    Some(dec_inspect(side, id, label, &to_core_loc(loc)))
}

// @topic anchor-resolution
/// What an authored box or anchor names.
pub struct AnchorSite<'a> {
    pub symbol: Option<&'a str>,
    pub file: Option<&'a str>,
    pub line: Option<u32>,
    pub end_line: Option<u32>,
    pub label: &'a str,
}

// @topic anchor-resolution
pub struct AnchorTarget<'a> {
    pub node: Option<&'a NodeDelta>,
    /// The node on the side asked for.
    pub source_node: Option<&'a SourceNode>,
    /// A declaration other than a file, found with nothing wrong.
    pub is_symbol: bool,
    pub location: Option<FlowLocation>,
    /// The text of a line that was asked for by number.
    pub source_line: Option<String>,
    pub unresolved_reason: Option<String>,
    pub inspect: Option<FlowInspectTarget>,
}

// @topic anchor-resolution
pub fn resolve_anchor_target<'a>(
    data: &'a ReviewViewsData,
    nodes_by_id: &IndexMap<&str, &NodeDelta>,
    side: FlowSide,
    site: &AnchorSite,
) -> AnchorTarget<'a> {
    let mut node = None;
    let mut unresolved_reason: Option<String> = None;
    let mut location = None;
    let mut source_line = None;
    let symbol = site.symbol.filter(|symbol| !symbol.is_empty());
    let at = |file: &str, line, end_line| {
        resolve_location(data, side, file, line, end_line).map(|found| {
            let location = FlowLocation {
                side,
                file: found.file,
                line: found.line,
                end_line: found.end_line,
            };
            (location, found.text)
        })
    };

    if let Some(symbol) = symbol {
        match resolve_symbol_node(&data.review.nodes, side, symbol, site.file) {
            Ok(found) => node = Some(found),
            Err((_, reason)) => unresolved_reason = Some(reason),
        }
    }
    if let Some(file) = site.file {
        match at(file, site.line, site.end_line) {
            Ok((found, text)) => {
                location = Some(found);
                source_line = Some(text).filter(|text| !text.is_empty());
            }
            Err(reason) => {
                unresolved_reason = Some(match unresolved_reason {
                    Some(first) => format!("{first}; {reason}"),
                    None => reason,
                });
            }
        }
    } else if symbol.is_none() {
        unresolved_reason = Some("Anchor specifies neither symbol nor file:line".to_owned());
    }

    let source_node = node.and_then(|n| side_node(n, side));
    let is_symbol = node.is_some_and(|n| n.node.kind != "file") && unresolved_reason.is_none();
    if is_symbol && let Some(s) = source_node {
        let own = at(&s.file, Some(s.location.line), Some(s.location.end_line));
        location = Some(own.map_or_else(|_| to_flow_loc(side, &s.location), |(found, _)| found));
    }
    let inspect = match node {
        Some(n) if is_symbol => Some(FlowInspectTarget::ChangeNode {
            id: n.node.id.clone(),
        }),
        _ if unresolved_reason.is_none() => {
            build_inspect_target(data, nodes_by_id, side, location.as_ref(), Some(site.label))
        }
        _ => None,
    };
    let show_line = !is_symbol && unresolved_reason.is_none() && site.line.is_some();
    AnchorTarget {
        node,
        source_node,
        is_symbol,
        location,
        source_line: source_line.filter(|_| show_line),
        unresolved_reason,
        inspect,
    }
}

#[cfg(test)]
mod before_m13_tests;

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn nodes() -> Vec<NodeDelta> {
        let node = |id: &str, kind: &str, name: &str, file: &str| {
            let source = json!({"id": id, "file": file, "name": name,
                "qualifiedName": format!("q.{name}"), "kind": kind,
                "location": {"file": file, "line": 1, "endLine": 1, "column": 1},
                "fingerprint": "", "signature": "", "exported": false, "test": false,
                "generated": false});
            let mut delta = source.clone();
            delta["after"] = source;
            delta["status"] = Value::from("unchanged");
            delta["impact"] = Value::from(false);
            serde_json::from_value(delta).unwrap()
        };
        vec![
            node("a.ts#file:f", "file", "f", "a.ts"),
            node("a.ts#function:f", "function", "f", "a.ts"),
            node("b.ts#function:g", "function", "g", "b.ts"),
            node("c.ts#function:g", "function", "g", "c.ts"),
            node("pkg", "package", "p", "p"),
        ]
    }

    #[test]
    fn anchors_resolve_symbols_to_one_file() {
        let nodes = nodes();
        let find = |symbol: &str, file: Option<&str>| match resolve_symbol_node(
            &nodes,
            FlowSide::Head,
            symbol,
            file,
        ) {
            Ok(node) => node.node.id.clone(),
            Err((_, reason)) => reason,
        };
        let ambiguous = |symbol: &str| {
            format!(
                "Ambiguous symbol \"{symbol}\" across multiple files on head revision (b.ts, c.ts)"
            )
        };
        assert_eq!(find("f", None), "a.ts#function:f");
        assert_eq!(find("q.g", None), ambiguous("q.g"));
        assert_eq!(find("g", Some("c.ts")), "c.ts#function:g");
        assert_eq!(find("g", Some("")), ambiguous("g"));
        assert_eq!(find("p", None), "Symbol \"p\" not found on head revision");
    }

    #[test]
    fn anchors_split_lines_and_bound_ranges_as_the_source_does() {
        let mut data: ReviewViewsData = serde_json::from_value(json!({
            "schemaVersion": 3, "title": "", "note": "", "inventoryComplete": false,
            "artifacts": [],
            "review": {"schemaVersion": 1, "toolVersion": "", "title": "", "fingerprint": "",
                "base": {"label": "", "diagnostics": [], "scope": "", "inventory": [],
                    "metrics": {"files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0}},
                "head": {"label": "", "diagnostics": [], "scope": "", "inventory": [],
                    "metrics": {"files": 0, "nodes": 0, "edges": 0, "calls": 0, "resolvedCalls": 0}},
                "nodes": [], "edges": [], "files": [], "findings": [],
                "unknowns": {"base": [], "head": []}, "sources": {"base": {}, "head": {}},
                "summary": {"changedFiles": 0, "formattingOnly": 0, "changedSymbols": 0,
                    "addedEdges": 0, "removedEdges": 0, "impactedUnchanged": 0},
                "limitations": []}
        }))
        .unwrap();
        data.review
            .sources
            .head
            .insert("a.ts".into(), "one\r\n  two \rx\r\nthree\n".into());
        let at = |line, end| {
            resolve_location(&data, FlowSide::Head, "a.ts", line, end).map(|found| found.text)
        };
        let out = |line| Err(format!("Line {line} out of bounds for head:a.ts (1..4)"));
        assert_eq!(at(None, None), Ok("one".into()));
        assert_eq!(at(Some(2), Some(3)), Ok("two \rx\nthree".into()));
        assert_eq!(at(Some(4), None), Ok(String::new()));
        assert_eq!(at(Some(2), Some(9)), out(9));
        assert_eq!(at(Some(3), Some(2)), out(3));
        assert_eq!(at(Some(0), None), out(0));
    }
}
