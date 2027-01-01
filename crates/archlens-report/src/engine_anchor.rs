//! Port of `src/report/engine-anchor.ts`.
//!
//! Native providers are built in; options select enabled parsers and may cache full TypeScript
//! provider output through a host callback.

use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use crate::engine_access::is_source_file;
use archlens_core::ReviewViewsData;
use archlens_core::review_bundle::stored_review_snapshot;
use archlens_engine::graph::Engine;
use archlens_engine::graph::limits::snapshot_facts;
use archlens_engine::snapshot::resolve_snapshot_tsconfig;
use archlens_types::graph::ProviderOutput;
use archlens_types::languages::{Collector, anchor_language, native_anchor_collector};
use archlens_types::snapshot::{Config, EngineSnapshot};

use crate::anchor_visit::{Visit, visit_root};
pub use crate::engine_access::TypeScriptOutputCache;
pub use crate::engine_access::{
    EnabledParsers, OpenEngine, QuerySides, ReportCheckOptions, ReportEngines, ResolvedQueryAnchor,
    ResolvedQueryEntity, SideEngines, resolve_query_anchor,
};
use crate::ts_scope::{NoCompiler, ReportCompiler, ReportQuery, with_report_compiler};
use archlens_report_model::doc::{Raw, ReportDocument};
use archlens_report_model::records::FlowSide;

mod providers;
use providers::code_outputs_for_side;
pub use providers::{code_outputs, rust_modules_output};

fn capture(data: &ReviewViewsData, side: FlowSide) -> EngineSnapshot {
    let mut snapshot = stored_review_snapshot(data, side, &Config::default());
    snapshot.label = side.as_str().to_string();
    snapshot
}

// @topic query-engine-evaluation
/// Opens the engine for one review side with the providers its files call for.
pub fn open_report_engine(
    data: &ReviewViewsData,
    side: FlowSide,
    options: Option<&ReportCheckOptions>,
) -> Option<Rc<Engine>> {
    let snapshot = capture(data, side);
    with_report_compiler(
        &snapshot,
        side,
        options.and_then(|o| o.tsconfig.as_deref()),
        options.and_then(|o| o.include_type_script),
        |compiler| report_graph(side, data, &compiler, options),
    )
}

struct Engines<'a> {
    data: &'a ReviewViewsData,
    options: Option<&'a ReportCheckOptions>,
    base: Option<&'a ReportCompiler<'a>>,
    head: Option<&'a ReportCompiler<'a>>,
    /// The two sides can reuse the same graph, including any host evidence.
    shared: bool,
    built: [OnceCell<Option<Rc<Engine>>>; 2],
}

impl Engines<'_> {
    fn compiler(&self, side: FlowSide) -> Option<&ReportCompiler<'_>> {
        match side {
            FlowSide::Base => self.base,
            FlowSide::Head => self.head,
        }
    }
}

impl ReportEngines for Engines<'_> {
    fn engine_for(&self, side: FlowSide) -> Option<Rc<Engine>> {
        if let Some(provided) = self.options.and_then(|o| o.engines.get(side)) {
            return Some(Rc::clone(provided));
        }
        let key = if self.shared { FlowSide::Head } else { side };
        self.built[usize::from(key == FlowSide::Head)]
            .get_or_init(|| match self.compiler(side) {
                Some(compiler) => report_graph(side, self.data, compiler, self.options),
                None => {
                    let mut syntactic = self.options.cloned().unwrap_or_default();
                    syntactic.include_type_script = Some(false);
                    open_report_engine(self.data, side, Some(&syntactic))
                }
            })
            .clone()
    }

    fn query_for(&self, side: FlowSide) -> ReportQuery<'_> {
        match self.compiler(side) {
            Some(compiler) => compiler.query(),
            None => ReportQuery::NotChecked {
                reason: NoCompiler::CompilerUnavailable,
                detail: "TypeScript disabled".to_string(),
            },
        }
    }
}

// @topic query-engine-evaluation
pub fn with_report_engines<T>(
    doc: &ReportDocument,
    data: &ReviewViewsData,
    options: Option<&ReportCheckOptions>,
    run: impl FnOnce(&dyn ReportEngines) -> T,
) -> T {
    let review = &data.review;
    let tsconfig = options.and_then(|o| o.tsconfig.as_deref());
    let needs = |side| {
        options
            .and_then(|o| o.include_type_script)
            .unwrap_or_else(|| {
                options.is_some_and(|o| match side {
                    FlowSide::Base => o.extra_type_script.base,
                    FlowSide::Head => o.extra_type_script.head,
                }) || report_needs_type_script(doc, data, side)
            })
    };
    let shared_sources = review.sources_shared && review.base.revision == review.head.revision;
    let base = needs(FlowSide::Base);
    let head = needs(FlowSide::Head);
    let before = (base || (shared_sources && head)).then(|| capture(data, FlowSide::Base));
    let after = (head || (shared_sources && base)).then(|| capture(data, FlowSide::Head));
    let check =
        |left: Option<&ReportCompiler<'_>>, right: Option<&ReportCompiler<'_>>, shared: bool| {
            run(&Engines {
                data,
                options,
                base: left,
                head: right,
                // Measurements can differ even when the compiler sees identical files.
                shared: shared && options.and_then(|o| o.open_engine.as_ref()).is_none(),
                built: Default::default(),
            })
        };
    let compile = |snapshot: &EngineSnapshot, side, run: &mut dyn FnMut(&ReportCompiler<'_>)| {
        with_report_compiler(snapshot, side, tsconfig, None, |compiler| run(&compiler));
    };
    // `check` runs once, inside however many compilers are open.
    let mut check = Some(check);
    let mut result = None;
    let mut finish =
        |left: Option<&ReportCompiler<'_>>, right: Option<&ReportCompiler<'_>>, shared: bool| {
            result = check.take().map(|check| check(left, right, shared));
        };
    // An injected graph has no live checker. Only identical captures may share one program.
    let identical = before
        .as_ref()
        .zip(after.as_ref())
        .filter(|(before, after)| {
            let config = Config {
                tsconfig: tsconfig.map(str::to_string),
                ..Config::default()
            };
            before.revision == after.revision
                && before.fingerprint == after.fingerprint
                && resolve_snapshot_tsconfig(after, &config).1
        });
    if let Some((_, after)) = identical {
        compile(after, FlowSide::Head, &mut |compiler| {
            finish(Some(compiler), Some(compiler), true)
        });
    } else {
        let mut with_head = |left: Option<&ReportCompiler<'_>>| match &after {
            Some(after) if head => compile(after, FlowSide::Head, &mut |right| {
                finish(left, Some(right), false)
            }),
            _ => finish(left, None, false),
        };
        match &before {
            Some(before) if base => {
                compile(before, FlowSide::Base, &mut |left| with_head(Some(left)))
            }
            _ => with_head(None),
        }
    }
    result.expect("every branch runs the check once")
}

fn report_graph(
    side: FlowSide,
    data: &ReviewViewsData,
    compiler: &ReportCompiler<'_>,
    options: Option<&ReportCheckOptions>,
) -> Option<Rc<Engine>> {
    let code = code_outputs_for_side(side, data.wgsl_config.as_ref(), compiler, options);
    match options.and_then(|options| options.open_engine.as_ref()) {
        Some(open) => open(side, data, compiler.files, code),
        None => plain_engine(compiler.files, code),
    }
    .map(Rc::new)
}

fn plain_engine(snapshot: &EngineSnapshot, code: Vec<ProviderOutput>) -> Option<Engine> {
    (!code.is_empty()).then(|| {
        let facts = snapshot_facts(snapshot, &code);
        Engine::new(code, facts)
    })
}

fn visit_report_anchors<'a>(doc: &'a ReportDocument, on: &mut dyn FnMut(Visit<'a>)) {
    let root = &doc.root;
    let mut anchors = visit_root(root, on);
    crate::sections::anchors(root, &mut anchors);
}

// @topic anchor-resolution
/// Anchor queries on one capture, including the side inherited from the enclosing element.
pub fn anchor_queries(doc: &ReportDocument, side: FlowSide) -> Vec<serde_json::Value> {
    let mut queries = Vec::new();
    visit_report_anchors(doc, &mut |visit| {
        if let Visit::Anchor(anchor, Some(at)) = visit
            && at == side
            && let Some(query) = anchor
                .get("query")
                .and_then(|q| serde_json::to_value(q).ok())
        {
            queries.push(query);
        }
    });
    queries
}

// @topic anchor-resolution
pub fn report_query_anchor_sides(doc: &ReportDocument) -> QuerySides {
    let mut sides = QuerySides::default();
    visit_report_anchors(doc, &mut |visit| {
        if let Visit::Anchor(anchor, Some(side)) = visit
            && anchor.contains_key("query")
        {
            match side {
                FlowSide::Base => sides.base = true,
                FlowSide::Head => sides.head = true,
            }
        }
    });
    sides
}

fn side_paths(data: &ReviewViewsData, side: FlowSide) -> impl Iterator<Item = &str> {
    let review = &data.review;
    let (sources, meta) = match side {
        FlowSide::Base => (&review.sources.base, &review.base),
        FlowSide::Head => (&review.sources.head, &review.head),
    };
    sources
        .keys()
        .chain(meta.inventory.iter())
        .map(String::as_str)
}

fn query_targets_only_non_ts(query: &Raw) -> bool {
    let Some(first) = query
        .as_list()
        .and_then(|steps| steps.items.first())
        .and_then(Raw::as_list)
    else {
        return false;
    };
    if first.items.first().and_then(Raw::as_str) != Some("files") {
        return false;
    }
    let patterns = match first.items.get(1) {
        Some(Raw::List(patterns)) => patterns.items.as_slice(),
        Some(pattern @ Raw::Str(_)) => std::slice::from_ref(pattern),
        _ => &[],
    };
    !patterns.is_empty()
        && patterns.iter().all(|pattern| {
            pattern.as_str().is_some_and(|pattern| {
                native_anchor_collector(&pattern.to_ascii_lowercase()).is_some()
            })
        })
}

// @topic ts-compiler-adapter
/// True when checking `doc` on `side` touches any TypeScript or JavaScript source, symbol,
/// query or arrow kind that needs the compiler.
pub fn report_needs_type_script(
    doc: &ReportDocument,
    data: &ReviewViewsData,
    side: FlowSide,
) -> bool {
    let node_files: HashMap<&str, &str> = data
        .review
        .nodes
        .iter()
        .filter_map(|delta| {
            let version = match side {
                FlowSide::Head => delta
                    .after
                    .as_ref()
                    .or((delta.status != "removed").then_some(&delta.node)),
                FlowSide::Base => delta
                    .before
                    .as_ref()
                    .or((delta.status != "added").then_some(&delta.node)),
            };
            version.map(|version| (delta.node.id.as_str(), version.file.as_str()))
        })
        .collect();
    let mut needed = false;
    visit_report_anchors(doc, &mut |visit| match visit {
        Visit::Anchor(anchor, anchor_side) if anchor_side == Some(side) => {
            if anchor
                .get("file")
                .and_then(Raw::as_str)
                .is_some_and(is_source_file)
            {
                needed = true;
            }
            if let Some(symbol) = anchor.get("symbol").and_then(Raw::as_str) {
                let file = node_files
                    .get(symbol)
                    .copied()
                    .unwrap_or_else(|| symbol.split('#').next().unwrap_or(""));
                needed |= native_anchor_collector(file).is_none();
            }
            if anchor
                .get("query")
                .is_some_and(|query| !query_targets_only_non_ts(query))
            {
                needed = true;
            }
        }
        Visit::Anchor(..) => {}
        Visit::TypeKind(kind) => needed |= kind.and_then(Raw::as_str) == Some("ts"),
        Visit::ArrowKind(kind, arrow_side) => {
            needed |= matches!(kind.and_then(Raw::as_str), Some("render" | "channel"))
                && arrow_side == Some(side);
        }
    });
    needed
}

// @topic rust-cargo-analysis
pub fn side_has_rust_sources(data: &ReviewViewsData, side: FlowSide) -> bool {
    side_paths(data, side)
        .filter_map(anchor_language)
        .any(|entry| entry.collector == Collector::Rust)
}

// @topic wgsl-shader-analysis
pub fn side_has_wgsl_sources(data: &ReviewViewsData, side: FlowSide) -> bool {
    side_paths(data, side)
        .filter_map(anchor_language)
        .any(|entry| entry.collector == Collector::Wgsl)
}

// @topic syntax-tree-extraction
/// Sorted, unique.
pub fn side_tree_sitter_languages(data: &ReviewViewsData, side: FlowSide) -> Vec<String> {
    side_paths(data, side)
        .filter_map(anchor_language)
        .filter(|entry| entry.tree_sitter.is_some())
        .map(|entry| entry.id.to_string())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests;
