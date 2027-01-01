use std::collections::{HashMap, HashSet};

use archlens_types::Snapshot;
use indexmap::{IndexMap, IndexSet};

use crate::diagram::links::read_links;
use crate::diagram::model::{
    DiagramConfig, DiagramLinks, DiagramPremises, DiagramScope, DiagramsData, FileOverlap,
    HelperUse, LinksFile, LinksSource, MermaidBlock, ResolvedBox, ResolvedDiagram,
    ResolvedHelperFolds, TopDeclaration,
};
use crate::glob_set::{
    GLOB_SET_IDENTITY, GlobSet, MAX_NEGATION_COPIES, RefusedPattern, over_copy_budget,
};
use crate::js::{js_cmp, locale_compare};
use crate::model::{Analysis, ExecutionSnapshot, FileInfo, Location, SourceNode};
use crate::util::{hash, is_source};

use super::arrows::{check_arrows, omitted_links};
use super::assignment::{Assignment, Context, ContextInput, choose_block};
use super::boxes::{box_edges, declaration_overlaps, resolve_boxes, resolve_symbols};

// The budget may run out at a small entry, so its refusal is about the file.
fn pattern_refusal(source: &LinksSource, refused: RefusedPattern) -> String {
    if refused.reason != over_copy_budget() {
        return refused.to_string();
    }
    format!(
        "Links file {}: the patterns of its boxes and moduleScope together expand to more than \
         {MAX_NEGATION_COPIES} parts (reached at {}); use fewer !(…) groups in one path segment",
        source.path, refused.pattern
    )
}

fn file_assignments<'a>(
    ctx: &Context<'a>,
    boxes: &[ResolvedBox],
    source: &LinksSource,
    copies: &mut usize,
) -> Result<(HashMap<&'a str, String>, Vec<FileOverlap>), String> {
    let mut file_box = HashMap::new();
    let mut overlaps = Vec::new();
    let matchers = boxes
        .iter()
        .filter(|b| !b.patterns.is_empty())
        .map(|b| GlobSet::within(&b.patterns, copies).map(|set| (b.id.clone(), set)))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|refused| pattern_refusal(source, refused))?;
    for f in ctx.files() {
        let hits: Vec<&String> = matchers
            .iter()
            .filter(|(_, set)| set.matches(&f.path))
            .map(|(id, _)| id)
            .collect();
        match hits[..] {
            [] => {}
            [one] => {
                file_box.insert(f.path.as_str(), one.clone());
            }
            _ => overlaps.push(FileOverlap {
                file: f.path.clone(),
                boxes: hits.iter().map(|&id| id.clone()).collect(),
            }),
        }
    }
    Ok((file_box, overlaps))
}

fn package_assignments(
    boxes: &[ResolvedBox],
    overlaps: &mut Vec<FileOverlap>,
) -> HashMap<String, String> {
    let mut package_claimants: IndexMap<&String, IndexSet<&String>> = IndexMap::new();
    for b in boxes {
        for name in &b.packages {
            package_claimants.entry(name).or_default().insert(&b.id);
        }
    }
    let mut package_box = HashMap::new();
    for (name, owners) in package_claimants {
        if owners.len() == 1 {
            package_box.insert(name.clone(), owners[0].clone());
        } else {
            let mut sorted: Vec<String> = owners.into_iter().cloned().collect();
            sorted.sort_by(|a, b| js_cmp(a, b)); // .sort()
            overlaps.push(FileOverlap {
                file: format!("pkg:{name}"),
                boxes: sorted,
            });
        }
    }
    package_box
}

fn populate_box_files<'a>(
    ctx: &Context<'a>,
    assignment: &mut Assignment<'a, '_>,
    boxes: &mut [ResolvedBox],
    incoming: &IndexMap<&'a str, u64>,
) {
    let by_id: HashMap<String, usize> = boxes
        .iter()
        .enumerate()
        .map(|(i, b)| (b.id.clone(), i))
        .collect();
    for f in ctx.files() {
        let owner = assignment.file_box().get(f.path.as_str());
        let Some(&i) = owner.and_then(|id| by_id.get(id)) else {
            continue;
        };
        if f.test {
            boxes[i].tests += 1;
        } else if f.generated {
            boxes[i].generated += 1;
        } else {
            boxes[i].files.push(f.path.clone());
        }
    }
    for d in assignment.declared() {
        if let Some(&i) = by_id.get(d.owner())
            && !boxes[i].files.contains(&d.node().file)
        {
            boxes[i].files.push(d.node().file.clone());
        }
    }
    for u in ctx.unresolved() {
        if !ctx.is_production(u.file.as_str()) {
            continue;
        }
        let location = Location {
            file: u.file.clone(),
            line: u.line,
            end_line: u.line,
            column: 1,
            end_column: None,
            start: None,
            end: None,
        };
        let owner = assignment.box_at(&location, &u.file);
        if let Some(&i) = owner.as_ref().and_then(|id| by_id.get(id)) {
            boxes[i].unresolved_calls += 1;
        }
    }
    let used: Vec<(&SourceNode, u64, Option<String>)> = incoming
        .iter()
        .filter_map(|(id, &n)| Some((*ctx.nodes().get(id)?, n)))
        .map(|(node, n)| (node, n, assignment.box_of(node).0))
        .collect();
    for b in boxes {
        let mut top: Vec<_> = used
            .iter()
            .filter(|(_, _, owner)| owner.as_ref() == Some(&b.id))
            .collect();
        top.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| locale_compare(&x.0.id, &y.0.id))); // localeCompare
        b.top = top
            .into_iter()
            .take(5)
            .map(|&(node, incoming, _)| TopDeclaration {
                name: node.qualified_name.clone(),
                file: node.file.clone(),
                incoming,
            })
            .collect();
    }
}

fn resolve_scope<'a>(
    ctx: &Context<'a>,
    links: &LinksFile,
    assignment: &Assignment<'a, '_>,
    overlaps: &[FileOverlap],
    source: &LinksSource,
    copies: &mut usize,
    problems: &mut Vec<String>,
) -> Result<(u64, Vec<String>), String> {
    let in_scope = GlobSet::within(&links.scope, copies)
        .map_err(|refused| pattern_refusal(source, refused))?;
    let scoped: Vec<&&FileInfo> = ctx
        .files()
        .iter()
        .filter(|f| !f.test && !f.generated && in_scope.matches(&f.path))
        .collect();
    if links.scope.is_empty() {
        problems.push("moduleScope not set: files no box covers are not counted".to_string());
    }
    let mut covered: HashSet<&str> = assignment.file_box().keys().copied().collect();
    covered.extend(assignment.declared().iter().map(|d| d.node().file.as_str()));
    covered.extend(overlaps.iter().map(|o| o.file.as_str()));
    let uncovered = scoped
        .iter()
        .filter(|f| !covered.contains(f.path.as_str()))
        .map(|f| f.path.clone())
        .collect();
    Ok((scoped.len() as u64, uncovered))
}

fn resolve_one(
    ctx: &Context<'_>,
    source: &LinksSource,
    id: String,
) -> Result<ResolvedDiagram, String> {
    let links = read_links(&source.text);
    let mut problems = links.problems.clone();
    let picked = choose_block(ctx, links.diagram.as_deref(), links.block, &mut problems);
    let (mermaid, doc) = match picked {
        Some((mermaid, doc)) => (mermaid, Some(doc)),
        None => {
            let empty = MermaidBlock {
                line: 0,
                direction: None,
                boxes: Vec::new(),
                arrows: Vec::new(),
                not_read: Vec::new(),
            };
            (empty, None)
        }
    };
    for b in &links.boxes {
        if !mermaid.boxes.iter().any(|m| m.id == b.id) {
            problems.push(format!("boxes.{} is not drawn in the diagram", b.id));
        }
    }
    let mut boxes = resolve_boxes(&links, &mermaid);
    // The boxes and the scope of one links file share this.
    let mut copies = MAX_NEGATION_COPIES;
    let (file_box, mut overlaps) = file_assignments(ctx, &boxes, source, &mut copies)?;
    let package_box = package_assignments(&boxes, &mut overlaps);
    let declared = resolve_symbols(ctx, &links, &mut boxes, &file_box);
    declaration_overlaps(ctx, &declared, &mut boxes, &mut overlaps);
    let mut assignment = Assignment::new(ctx, declared, file_box, package_box);
    let (pairs, helpers, incoming) = box_edges(&mut assignment);
    let arrows = check_arrows(&assignment, &links, &mermaid, &boxes, &pairs);
    for c in &links.arrows {
        if !mermaid
            .arrows
            .iter()
            .any(|a| a.from == c.from && a.to == c.to)
        {
            problems.push(format!(
                "arrows.{} -> {} is not drawn in the diagram",
                c.from, c.to
            ));
        }
    }
    let omitted = omitted_links(&mermaid, &links, &pairs);
    populate_box_files(ctx, &mut assignment, &mut boxes, &incoming);
    let (scope_files, uncovered) = resolve_scope(
        ctx,
        &links,
        &assignment,
        &overlaps,
        source,
        &mut copies,
        &mut problems,
    )?;
    let mut helpers: Vec<HelperUse> = helpers
        .into_iter()
        .map(|(target, edges)| HelperUse { target, edges })
        .collect();
    helpers.sort_by_key(|h| std::cmp::Reverse(h.edges)); // by number only: equal counts keep their order
    Ok(ResolvedDiagram {
        id,
        links: DiagramLinks {
            path: source.path.clone(),
            origin: source.origin.clone(),
            hash: format!("sha256:{}", hash(&source.text)),
        },
        doc,
        scope: DiagramScope {
            patterns: links.scope.clone(),
            files: scope_files,
            uncovered,
        },
        boxes,
        arrows,
        omitted,
        overlaps,
        helpers,
        not_read: mermaid.not_read,
        problems,
    })
}

/// The name of a links file without its `.links.yaml`, `.yaml` or `.yml` ending.
fn stem(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    let Some(rest) = name
        .strip_suffix(".yaml")
        .or_else(|| name.strip_suffix(".yml"))
    else {
        return name;
    };
    rest.strip_suffix(".links").unwrap_or(rest)
}

// @topic mermaid-diagram-checking
/// Checks the links files found in the capture and the reviewer's `local` ones. Fails only on a
/// path pattern that cannot be used.
pub fn resolve_diagrams(
    analysis: &Analysis,
    snapshot: &Snapshot,
    execution: Option<&ExecutionSnapshot>,
    config: &DiagramConfig,
    local: &[LinksSource],
) -> Result<DiagramsData, String> {
    let files: Vec<&FileInfo> = analysis
        .files
        .iter()
        .filter(|f| is_source(&f.path))
        .collect();
    let code: IndexSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let generated: HashSet<&str> = files
        .iter()
        .filter(|f| f.generated)
        .map(|f| f.path.as_str())
        .collect();
    let mut by_name: IndexMap<&str, Vec<&SourceNode>> = IndexMap::new();
    for n in &analysis.nodes {
        if !matches!(n.kind.as_str(), "file" | "package" | "unresolved") {
            by_name.entry(&n.qualified_name).or_default().push(n);
        }
    }
    let folds = config.helper_folds.as_ref();
    let helper_folds = ResolvedHelperFolds {
        packages: folds.and_then(|h| h.packages.clone()).unwrap_or_default(),
        files: folds.and_then(|h| h.files.clone()).unwrap_or_default(),
    };
    let ctx = Context::new(ContextInput {
        analysis,
        snapshot,
        execution,
        by_name,
        files,
        code: &code,
        generated: &generated,
        worker_copy_premises: config.worker_copies.as_deref().unwrap_or_default(),
        helper_folds: &helper_folds,
    })?;
    let is_links = GlobSet::new(config.links.as_deref().unwrap_or_default())?;
    let mut captured: Vec<(&String, &String)> = snapshot
        .files
        .iter()
        .filter(|(path, _)| is_links.matches(path))
        .collect();
    captured.sort_by(|a, b| js_cmp(a.0, b.0)); // .sort()
    let sources: Vec<LinksSource> = captured
        .into_iter()
        .map(|(path, text)| LinksSource {
            path: path.clone(),
            text: text.clone(),
            origin: "capture".to_string(),
        })
        .chain(local.iter().cloned())
        .collect();
    let mut used = HashSet::new();
    let mut diagrams = Vec::new();
    for source in &sources {
        let stem = stem(&source.path);
        let mut id = stem.to_string();
        let mut n = 2;
        while used.contains(&id) {
            id = format!("{stem}-{n}");
            n += 1;
        }
        used.insert(id.clone());
        diagrams.push(resolve_one(&ctx, source, id)?);
    }
    Ok(DiagramsData {
        schema_version: 1,
        label: snapshot.label.clone(),
        revision: snapshot.revision.clone(),
        matcher: GLOB_SET_IDENTITY.to_string(),
        premises: DiagramPremises {
            worker_copies: ctx.into_worker_copy_results(),
            helper_folds: helper_folds.clone(),
        },
        diagrams,
    })
}
