//! arch-engine `engine/{rust-provider,normalise-rust*}`. Call relations are syntactic and scope-resolved.

mod architecture;
mod calls;
mod cargo;
mod emit;
mod entries;
mod items;
mod modules;
mod sites;
mod syntax;
mod uses;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(test)]
use serde_json::{Value, json};
use tree_sitter::{Parser, Tree};

use crate::rust::cargo_facts::cargo_facts;
use archlens_engine::graph::value_file_filter;
use archlens_engine::snapshot::js_cmp;
use archlens_types::EngineSnapshot;
use archlens_types::graph::{
    Provider, ProviderError, ProviderOutput, ValueIndex, ValueQuery, ValueRequest,
};

use architecture::{ALL_FAMILIES, Facts};
use cargo::CARGO_FAMILIES;
use emit::{Graph, PROVIDER, at_line, entity, id_of};
use syntax::Src;

const EXCLUDED: [&str; 2] = ["dist", "target"];
/// The recursion depth a file's syntax tree may reach; deeper ones fail the collection.
const MAX_DEPTH: usize = 20_000;
const STACK_BYTES: usize = 256 << 20;
/// Threads for the work done file by file; the machine is shared.
const WORKERS: usize = 8;

// @topic rust-cargo-analysis
#[derive(Default)]
pub struct RustProvider;

impl RustProvider {
    pub fn new() -> Self {
        Self
    }
}

impl Provider for RustProvider {
    fn name(&self) -> &str {
        PROVIDER
    }

    fn source_globs(&self) -> Vec<String> {
        vec!["**/*.rs".to_string()]
    }

    fn excluded_directories(&self) -> Vec<String> {
        EXCLUDED.map(str::to_string).to_vec()
    }

    fn sources(&self, snapshot: &EngineSnapshot) -> Vec<String> {
        let uncaptured = snapshot.uncaptured.iter().map(|entry| &entry.path);
        let paths: BTreeSet<&String> = snapshot.files.keys().chain(uncaptured).collect();
        let mut sources: Vec<String> = paths
            .into_iter()
            .filter(|path| is_source(path))
            .cloned()
            .collect();
        sources.sort_by(|a, b| js_cmp(a, b));
        sources
    }

    fn collect(&mut self, snapshot: &EngineSnapshot) -> Result<ProviderOutput, ProviderError> {
        self.collect_with_values(snapshot, &[])
    }

    fn collect_with_values(
        &mut self,
        snapshot: &EngineSnapshot,
        requests: &[ValueRequest],
    ) -> Result<ProviderOutput, ProviderError> {
        let universe = self.sources(snapshot);
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .stack_size(STACK_BYTES)
                .spawn_scoped(scope, || collect(snapshot, universe, requests))
                .map_err(|error| ProviderError::Failed(error.to_string()))?
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        })
    }
}

impl RustProvider {
    pub fn collect_targeted_modules(
        &mut self,
        snapshot: &EngineSnapshot,
        paths: &[String],
    ) -> Result<ProviderOutput, ProviderError> {
        let universe = self.sources(snapshot);
        let requested: BTreeSet<&str> = paths.iter().map(String::as_str).collect();
        let sources: Vec<String> = universe
            .iter()
            .filter(|path| requested.contains(path.as_str()) && snapshot.files.contains_key(*path))
            .cloned()
            .collect();
        let trees = parse(snapshot, &sources)?;
        let mut output = ProviderOutput {
            provider: PROVIDER.into(),
            universe,
            ..ProviderOutput::default()
        };
        let request = ValueRequest {
            query: ValueQuery::RustModules,
            globs: None,
        };
        collect_values(snapshot, &trees, &[request], &mut output.values);
        Ok(output)
    }
}

fn is_source(path: &str) -> bool {
    let extension = path.len().checked_sub(3).and_then(|at| path.get(at..));
    extension.is_some_and(|tail| tail.eq_ignore_ascii_case(".rs"))
        && !EXCLUDED.iter().any(|directory| {
            path.strip_prefix(directory)
                .is_some_and(|rest| rest.starts_with('/'))
        })
}

fn depth_within(tree: &Tree, limit: usize) -> bool {
    let mut cursor = tree.walk();
    let mut depth = 0;
    loop {
        if cursor.goto_first_child() {
            depth += 1;
            if depth > limit {
                return false;
            }
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return true;
            }
            depth -= 1;
        }
    }
}

/// `map` over every item on a few threads, each with a `state` of its own, and the results in the
/// order of the items. The threads have the stack that walking a deep syntax tree needs.
fn in_parallel<T: Sync, S, R: Send>(
    items: &[T],
    state: impl Fn() -> S + Sync,
    map: impl Fn(&mut S, &T) -> R + Sync,
) -> Result<Vec<R>, ProviderError> {
    let workers = std::thread::available_parallelism()
        .map_or(1, NonZeroUsize::get)
        .min(WORKERS)
        .min(items.len());
    let next = AtomicUsize::new(0);
    let work = || {
        let mut own = state();
        let mut done = Vec::new();
        loop {
            let at = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(at) else {
                return done;
            };
            done.push((at, map(&mut own, item)));
        }
    };
    let mut done = std::thread::scope(|scope| {
        let threads = (0..workers)
            .map(|_| {
                std::thread::Builder::new()
                    .stack_size(STACK_BYTES)
                    .spawn_scoped(scope, work)
            })
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|error| ProviderError::Failed(error.to_string()))?;
        Ok::<_, ProviderError>(
            threads
                .into_iter()
                .flat_map(|thread| {
                    thread
                        .join()
                        .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
                })
                .collect::<Vec<_>>(),
        )
    })?;
    done.sort_unstable_by_key(|(at, _)| *at);
    Ok(done.into_iter().map(|(_, result)| result).collect())
}

fn parse(
    snapshot: &EngineSnapshot,
    sources: &[String],
) -> Result<BTreeMap<String, Tree>, ProviderError> {
    let parser = || {
        let mut parser = Parser::new();
        parser
            .set_language(&tree_sitter_rust::LANGUAGE.into())
            .map(|()| parser)
    };
    let parsed = in_parallel(sources, parser, |parser, file| {
        let parser = parser
            .as_mut()
            .map_err(|error| ProviderError::Unavailable(error.to_string()))?;
        let tree = parser.parse(&snapshot.files[file], None).ok_or_else(|| {
            ProviderError::Failed(format!("Rust source {file} did not parse cleanly."))
        })?;
        if !depth_within(&tree, MAX_DEPTH) {
            return Err(ProviderError::Failed(
                "Maximum call stack size exceeded".to_string(),
            ));
        }
        Ok((file.clone(), tree))
    })?;
    // the first failure in file order, whichever thread met one first
    parsed.into_iter().collect()
}

fn collect(
    snapshot: &EngineSnapshot,
    universe: Vec<String>,
    requests: &[ValueRequest],
) -> Result<ProviderOutput, ProviderError> {
    let sources: Vec<String> = universe
        .iter()
        .filter(|path| snapshot.files.contains_key(*path))
        .cloned()
        .collect();
    let trees = parse(snapshot, &sources)?;
    let cargo = cargo_facts(snapshot).map_err(ProviderError::Failed)?;
    let loaded = modules::load_modules(snapshot, &sources, &trees, &cargo.crates);
    let resolved = uses::resolve_uses(snapshot, &trees, &loaded, &cargo);
    let analysed = in_parallel(
        &sources,
        || (),
        |_, file| {
            let src = Src {
                file,
                text: &snapshot.files[file],
            };
            architecture::facts(src, trees[file].root_node())
        },
    )?;
    let facts: Vec<(&String, Facts)> = sources.iter().zip(analysed).collect();

    let mut graph = Graph::default();
    sites::emit_module_and_syntax_sites(&mut graph, snapshot, &trees, &loaded, &sources, &resolved);
    items::emit_architecture(&mut graph, &loaded, &facts);
    sites::emit_parse_limits(&mut graph, &sources, &trees, loaded.limits);
    sites::emit_use_limits(&mut graph, &resolved);
    cargo::emit_cargo(&mut graph, &cargo);
    let relations = calls::build_call_relations(graph.entities(), &resolved);
    graph.extend_relations(relations);

    let collected = [
        "module",
        "declaration",
        "imports",
        "rust:module",
        "site:use",
        "site:literal",
        "site:test-module",
        "relation:calls",
        "rust:module-path",
    ]
    .iter()
    .chain(&ALL_FAMILIES)
    .chain(&CARGO_FAMILIES)
    .map(|family| family.to_string())
    .collect();
    let mut output = graph.into_output(collected, universe, &EXCLUDED);
    collect_values(snapshot, &trees, requests, &mut output.values);
    Ok(output)
}

fn collect_values(
    snapshot: &EngineSnapshot,
    trees: &BTreeMap<String, Tree>,
    requests: &[ValueRequest],
    values: &mut ValueIndex,
) {
    for request in requests {
        if request.query != ValueQuery::RustModules {
            continue;
        }
        let selected = value_file_filter(request);
        let by_file = values.entry(ValueQuery::RustModules).or_default();
        for (file, tree) in trees {
            if by_file.contains_key(file) || !selected(file) {
                continue;
            }
            let src = Src {
                file,
                text: &snapshot.files[file],
            };
            let mut facts = entries::collect(src, tree.root_node());
            facts.source = Some(Box::new(entity(
                "file",
                None,
                id_of("file", file, "<file>", 1, 1),
                at_line(file, 1, 1),
                serde_json::Map::new(),
            )));
            by_file.insert(file.clone(), facts);
        }
    }
}
