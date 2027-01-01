//! @feature unified-query-engine-cross-source-queries
//! The one fact graph the report queries, joined from providers over an immutable snapshot
//! (arch-engine 0.2.5 `engine/{open,store}`). Entity ids, order, attrs and certainty match it.

use std::collections::{BTreeMap, HashMap, hash_map::Entry};
use std::sync::LazyLock;

use archlens_types::graph::{
    LimitScope, ProviderCoverage, ProviderOutput, SnapshotFacts, SourceTreeFacts, ValueFacts,
    ValueIndex, ValueQuery, ValueRequest, WgslFacts, attach,
};
use archlens_types::ts_types::{
    EngineEntity, EngineLimit, EngineRelation, ImportGap, UncertainImportSite,
};

pub mod components;
pub mod limits;
pub mod unavailable;

// @topic glob-matching
/// Compile the opening files selection once per request, using the query's glob semantics.
pub fn value_file_filter(request: &ValueRequest) -> impl Fn(&str) -> bool {
    let patterns = request.globs.as_ref().map(|globs| {
        globs
            .iter()
            .filter_map(|g| crate::source_glob(g))
            .collect::<Vec<_>>()
    });
    move |file| {
        patterns
            .as_ref()
            .is_none_or(|p| p.iter().any(|g| g.is_match(file)))
    }
}

type Relations =
    LazyLock<Vec<EngineRelation>, Box<dyn FnOnce() -> Vec<EngineRelation> + Send + Sync>>;

// Entity-only queries never traverse relations. Keep the providers' vectors intact until
// a reader asks for the stable first-seen order across all providers.
fn grouped_relations(batches: Vec<Vec<EngineRelation>>) -> Vec<EngineRelation> {
    let mut from_order = HashMap::new();
    let mut outgoing = Vec::new();
    for relation in batches.into_iter().flatten() {
        let slot = *from_order.entry(relation.from.clone()).or_insert_with(|| {
            outgoing.push(Vec::new());
            outgoing.len() - 1
        });
        outgoing[slot].push(relation);
    }
    outgoing.into_iter().flatten().collect()
}

// @topic query-engine-evaluation
#[derive(Debug, Default)]
pub struct Engine {
    /// Provider order; the first entity of an id wins.
    entities: Vec<EngineEntity>,
    by_id: HashMap<String, usize>,
    /// Grouped by `from` in the order each was first seen.
    relations: Option<Relations>,
    limits: Vec<EngineLimit>,
    uncertain_import_sites: HashMap<String, UncertainImportSite>,
    values: ValueIndex,
    /// Both keyed by index into `limits`.
    limit_families: BTreeMap<usize, Vec<String>>,
    limit_scopes: BTreeMap<usize, LimitScope>,
    families: Vec<attach::Family>,
    providers: Vec<ProviderCoverage>,
    repository_files: Option<Vec<EngineEntity>>,
    dependency_types_off: bool,
    source_tree: Vec<SourceTreeFacts>,
    wgsl: Vec<WgslFacts>,
}

impl Engine {
    /// Include every known family, even if its input is absent from this capture.
    pub fn with_families(mut self, families: impl IntoIterator<Item = attach::Family>) -> Self {
        self.families = families.into_iter().collect();
        self
    }

    pub fn new(outputs: Vec<ProviderOutput>, snapshot: SnapshotFacts) -> Self {
        let count = outputs.iter().map(|output| output.entities.len()).sum();
        let mut engine = Self {
            entities: Vec::with_capacity(count),
            by_id: HashMap::with_capacity(count),
            repository_files: snapshot.repository_files,
            dependency_types_off: snapshot.dependency_types_off,
            ..Self::default()
        };
        let mut batches = Vec::with_capacity(outputs.len());
        for output in outputs {
            let offset = engine.limits.len();
            engine.limits.extend(output.limits);
            for (index, families) in output.limit_families {
                engine.limit_families.insert(offset + index, families);
            }
            for (index, scope) in output.limit_scopes {
                engine.limit_scopes.insert(offset + index, scope);
            }
            engine
                .uncertain_import_sites
                .extend(output.uncertain_import_sites);
            engine.values.extend(output.values);
            for entity in output.entities {
                if let Entry::Vacant(slot) = engine.by_id.entry(entity.id.clone()) {
                    slot.insert(engine.entities.len());
                    engine.entities.push(entity);
                }
            }
            batches.push(output.relations);
            engine.providers.push(ProviderCoverage {
                provider: output.provider,
                collected: output.collected,
                universe: output.universe,
                source_globs: output.source_globs,
                excluded_directories: output.excluded_directories,
            });
            engine.source_tree.extend(output.source_tree);
            engine.wgsl.extend(output.wgsl);
        }
        engine.limits.extend(snapshot.uncaptured);
        engine.relations = Some(Relations::new(Box::new(move || grouped_relations(batches))));
        engine
    }

    pub fn all_entities(&self) -> &[EngineEntity] {
        &self.entities
    }

    pub fn all_relations(&self) -> &[EngineRelation] {
        self.relations.as_deref().map_or(&[], Vec::as_slice)
    }

    pub fn value_facts(&self, query: &ValueQuery, file: &str) -> Option<&ValueFacts> {
        self.values.get(query)?.get(file)
    }

    pub fn value_sources(&self, query: &ValueQuery) -> impl Iterator<Item = &EngineEntity> {
        self.values
            .get(query)
            .into_iter()
            .flat_map(|files| files.values())
            .filter_map(|facts| facts.source.as_deref())
    }

    pub fn uncertain_import_site(&self, site: &str) -> Option<&UncertainImportSite> {
        self.uncertain_import_sites.get(site)
    }

    pub fn uncertain_import_for_gap(&self, gap: &ImportGap) -> Option<&UncertainImportSite> {
        self.uncertain_import_sites
            .values()
            .find(|site| site.gap.location == gap.location && site.gap.specifier == gap.specifier)
    }

    pub fn entities<'a>(&'a self, kind: &str) -> impl Iterator<Item = &'a EngineEntity> {
        self.entities
            .iter()
            .filter(move |entity| entity.kind == kind)
    }

    pub fn relations<'a, 'k>(
        &'a self,
        kinds: &'k [&'k str],
    ) -> impl Iterator<Item = &'a EngineRelation> {
        self.all_relations()
            .iter()
            .filter(move |relation| kinds.contains(&relation.kind.as_str()))
    }

    pub fn entity(&self, id: &str) -> Option<&EngineEntity> {
        self.by_id.get(id).map(|&index| &self.entities[index])
    }

    /// `readLimits(engine, provider?)`.
    pub fn read_limits<'a>(
        &'a self,
        provider: Option<&str>,
    ) -> impl Iterator<Item = &'a EngineLimit> {
        self.limits
            .iter()
            .filter(move |limit| provider.is_none_or(|name| limit.provider == name))
    }

    pub fn limit_families(&self, index: usize) -> Option<&[String]> {
        self.limit_families.get(&index).map(Vec::as_slice)
    }

    pub fn limit_scope(&self, index: usize) -> Option<&LimitScope> {
        self.limit_scopes.get(&index)
    }

    pub fn families(&self) -> &[attach::Family] {
        &self.families
    }

    pub fn providers(&self) -> &[ProviderCoverage] {
        &self.providers
    }

    pub fn repository_files(&self) -> Option<&[EngineEntity]> {
        self.repository_files.as_deref()
    }

    pub fn dependency_types_off(&self) -> bool {
        self.dependency_types_off
    }

    /// `facts(sourceTreeFactsKey)`.
    pub fn source_tree_facts(&self) -> &[SourceTreeFacts] {
        &self.source_tree
    }

    /// `facts(wgslFactsKey)`.
    pub fn wgsl_facts(&self) -> &[WgslFacts] {
        &self.wgsl
    }
}
