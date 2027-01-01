use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use crate::diagram::model::{BoxSymbol, FileOverlap, LinksFile, MermaidBlock, ResolvedBox};
use crate::js::js_cmp;
use crate::model::SourceNode;

use super::assignment::{Assignment, Context, Declared, Pairs, within};
use super::copies::{Link, UNMAPPED_GROUP, site};

pub(super) fn resolve_boxes(links: &LinksFile, mermaid: &MermaidBlock) -> Vec<ResolvedBox> {
    let claims: HashMap<&str, _> = links.boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    mermaid
        .boxes
        .iter()
        .map(|m| {
            let claim = claims.get(m.id.as_str());
            let kind = match claim {
                None => "unlinked",
                Some(c) if !c.files.is_empty() => "files",
                Some(c) if !c.packages.is_empty() => "package",
                Some(c) if !c.symbols.is_empty() => "declarations",
                Some(_) => "concept",
            };
            ResolvedBox {
                id: m.id.clone(),
                label: m.label.clone(),
                kind: kind.to_string(),
                patterns: claim.map(|c| c.files.clone()).unwrap_or_default(),
                packages: claim.map(|c| c.packages.clone()).unwrap_or_default(),
                note: claim.and_then(|c| c.note.clone()),
                files: Vec::new(),
                tests: 0,
                generated: 0,
                symbols: Vec::new(),
                top: Vec::new(),
                unresolved_calls: 0,
            }
        })
        .collect()
}

/// Looks up each box's symbols and returns the declarations that `declarations` boxes claim.
pub(super) fn resolve_symbols<'a>(
    ctx: &Context<'a>,
    links: &LinksFile,
    boxes: &mut [ResolvedBox],
    file_box: &HashMap<&str, String>,
) -> Vec<Declared<'a>> {
    let claims: HashMap<&str, _> = links.boxes.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut declared = Vec::new();
    for b in boxes {
        let symbols = claims.get(b.id.as_str()).map(|c| c.symbols.as_slice());
        for symbol in symbols.unwrap_or_default() {
            // `split('#', 2)` drops what follows a second `#`; an empty file names none.
            let mut pieces = symbol.split('#');
            let first = pieces.next().unwrap_or_default();
            let (file, name) = match pieces.next() {
                Some(name) => (Some(first).filter(|f| !f.is_empty()), name),
                None => (None, symbol.as_str()),
            };
            let found: Vec<&SourceNode> = ctx
                .by_name()
                .get(name)
                .into_iter()
                .flatten()
                .copied()
                .filter(|n| {
                    !n.test
                        && !n.generated
                        && file.is_none_or(|f| n.file == f)
                        && (b.kind != "files" || file_box.get(n.file.as_str()) == Some(&b.id))
                })
                .collect();
            // Merged declarations (an interface and a class of one name) share a file and stay
            // one symbol.
            let one_file = found.windows(2).all(|pair| pair[0].file == pair[1].file);
            let first = found.iter().copied().reduce(|x, y| {
                if y.location.line < x.location.line {
                    y
                } else {
                    x
                }
            });
            let status = match first {
                None => "missing",
                Some(_) if !one_file => "ambiguous",
                Some(_) => "found",
            };
            let found_site = first.filter(|_| one_file).map(|n| site(&n.location));
            if one_file && b.kind == "declarations" {
                declared.extend(
                    found
                        .iter()
                        .map(|&node| Declared::new(node, name.to_string(), b.id.clone())),
                );
            }
            b.symbols.push(BoxSymbol {
                name: symbol.clone(),
                status: status.to_string(),
                site: found_site,
            });
        }
    }
    declared
}

/// Declarations that several boxes claim are assigned to none of them.
pub(super) fn declaration_overlaps(
    ctx: &Context,
    declared: &[Declared],
    boxes: &mut [ResolvedBox],
    overlaps: &mut Vec<FileOverlap>,
) {
    let mut claimants: IndexMap<(&str, &str), IndexSet<&str>> = IndexMap::new();
    for d in declared {
        for (&name, nodes) in ctx.by_name() {
            let holds = |n: &&SourceNode| {
                let at = &n.location;
                d.contains(&at.file, at.line, at.start, at.end)
            };
            if within(name, d.name()) && nodes.iter().any(holds) {
                claimants
                    .entry((d.node().file.as_str(), name))
                    .or_default()
                    .insert(d.owner());
            }
        }
    }
    for ((file, name), owners) in claimants {
        if owners.len() < 2 {
            continue;
        }
        let mut sorted: Vec<String> = owners.iter().map(|o| o.to_string()).collect();
        sorted.sort_by(|a, b| js_cmp(a, b)); // .sort()
        overlaps.push(FileOverlap {
            file: format!("decl:{file}#{name}"),
            boxes: sorted,
        });
        let qualified = format!("#{name}");
        for b in boxes.iter_mut().filter(|b| owners.contains(b.id.as_str())) {
            for symbol in &mut b.symbols {
                if symbol.status == "found"
                    && symbol.site.as_ref().is_some_and(|s| s.file == file)
                    && (symbol.name == name || symbol.name.ends_with(&qualified))
                {
                    symbol.status = "ambiguous".to_string();
                }
            }
        }
    }
}

/// Edges from a box into another, per box pair, and into helper folds; `incoming` counts the
/// declarations other boxes use.
pub(super) fn box_edges<'a>(
    assignment: &mut Assignment<'a, '_>,
) -> (Pairs<'a>, IndexMap<String, u64>, IndexMap<&'a str, u64>) {
    let ctx = assignment.context();
    let mut pairs: Pairs = IndexMap::new();
    let mut helpers: IndexMap<String, u64> = IndexMap::new();
    let mut incoming: IndexMap<&str, u64> = IndexMap::new();
    for edge in &ctx.analysis().edges {
        let (Some(&s), Some(&t)) = (
            ctx.nodes().get(edge.source.as_str()),
            ctx.nodes().get(edge.target.as_str()),
        ) else {
            continue;
        };
        if s.test || s.generated {
            continue;
        }
        let Some(from) = assignment.box_of(s).0 else {
            continue;
        };
        let (to, via) = assignment.box_of(t);
        let Some(to) = to else {
            let package = t
                .package_name
                .as_ref()
                .filter(|p| t.kind == "package" && ctx.helper_packages().contains(p));
            let helper = if let Some(package) = package {
                Some(format!("pkg:{package}"))
            } else if ctx.copy_is_unmapped(t.file.as_str()) {
                Some(UNMAPPED_GROUP.to_string())
            } else {
                ctx.helper_files()
                    .iter()
                    .find(|(_, set)| !t.file.is_empty() && set.matches(&t.file))
                    .map(|(pattern, _)| pattern.to_string())
            };
            if let Some(helper) = helper.filter(|h| !h.is_empty()) {
                *helpers.entry(helper).or_default() += 1;
            }
            continue;
        };
        if to == from {
            continue;
        }
        pairs
            .entry((from, to))
            .or_default()
            .push(Link::new(edge, via));
        if !via && t.kind != "file" && t.kind != "package" {
            *incoming.entry(&t.id).or_default() += 1;
        }
    }
    (pairs, helpers, incoming)
}
