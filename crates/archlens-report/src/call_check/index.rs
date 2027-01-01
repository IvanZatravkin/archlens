use archlens_engine::graph::Engine;
use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineLocation, EngineRelation};
use indexmap::{IndexMap, IndexSet};

use archlens_report_model::records::{FlowSide, ResolvedAnchor};

pub(super) const CONTAINER_SUBKINDS: &[&str] = &["class", "interface", "namespace", "enum"];
pub(super) const CONCRETE_CALLABLE_SUBKINDS: &[&str] = &["function", "constructor", "method"];
pub(super) const NON_CONCRETE_PARENT_SUBKINDS: &[&str] = &["interface", "type"];

/// `Number.MAX_SAFE_INTEGER`, the column of a span with no end.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

// @topic report-claim-checking
/// One side of the graph, indexed by file and by containment. Entity maps are keyed by id.
pub struct CallSideIndex<'e> {
    pub side: FlowSide,
    pub entities_by_id: IndexMap<&'e str, &'e EngineEntity>,
    pub modules_by_file: IndexMap<&'e str, &'e EngineEntity>,
    pub declarations_by_file: IndexMap<&'e str, Vec<&'e EngineEntity>>,
    pub sites_by_file: IndexMap<&'e str, Vec<&'e EngineEntity>>,
    pub contains_parent: IndexMap<&'e str, &'e str>,
    pub contains_children: IndexMap<&'e str, Vec<&'e str>>,
    pub enclosing_callable_by_entity: IndexMap<&'e str, &'e str>,
    pub abstract_class_ids: IndexSet<&'e str>,
    pub all_call_relations: Vec<&'e EngineRelation>,
    pub call_relations_by_file: IndexMap<&'e str, Vec<&'e EngineRelation>>,
    pub render_relations_by_file: IndexMap<&'e str, Vec<&'e EngineRelation>>,
    pub references_by_file: IndexMap<&'e str, Vec<&'e EngineRelation>>,
    pub limits: Vec<&'e EngineLimit>,
    pub limits_by_file: IndexMap<&'e str, Vec<&'e EngineLimit>>,
    pub limits_by_provider: IndexMap<&'e str, Vec<&'e EngineLimit>>,
    pub global_limits: Vec<&'e EngineLimit>,
    pub uncaptured_files: IndexSet<&'e str>,
}

pub fn span_end_line(line: u32, end_line: Option<u32>) -> u32 {
    end_line.unwrap_or(line)
}

pub fn spans_overlap_lines(a_start: u32, a_end: u32, b_start: u32, b_end: u32) -> bool {
    a_start <= b_end && b_start <= a_end
}

pub(super) fn end_line_of(location: &EngineLocation) -> u32 {
    span_end_line(location.line, location.end_line)
}

pub(super) fn overlaps_anchor(location: &EngineLocation, anchor: &ResolvedAnchor) -> bool {
    spans_overlap_lines(
        location.line,
        end_line_of(location),
        anchor.line,
        anchor.end_line,
    )
}

pub(super) fn span_size(location: &EngineLocation) -> (i64, i64) {
    let lines = i64::from(end_line_of(location)) - i64::from(location.line);
    let end_column = location.end_column.map_or(MAX_SAFE_INTEGER, i64::from);
    (lines, end_column - i64::from(location.column))
}

pub(super) fn position_in_span(outer: &EngineLocation, inner: &EngineLocation) -> bool {
    let (outer_end, inner_end) = (end_line_of(outer), end_line_of(inner));
    if inner.line < outer.line || inner_end > outer_end {
        return false;
    }
    if inner.line == outer.line && inner.column < outer.column {
        return false;
    }
    !(inner_end == outer_end
        && matches!(
            (outer.end_column, inner.end_column),
            (Some(outer), Some(inner)) if inner > outer
        ))
}

pub(super) fn subkind(entity: &EngineEntity) -> &str {
    entity.subkind.as_deref().unwrap_or_default()
}

pub(super) fn attr<'a>(relation: &'a EngineRelation, key: &str) -> Option<&'a str> {
    relation.attrs.as_ref()?.get(key)?.as_str()
}

pub(super) fn collect_descendants<'e>(
    root: &'e str,
    contains_children: &IndexMap<&'e str, Vec<&'e str>>,
) -> IndexSet<&'e str> {
    let mut result = IndexSet::from([root]);
    let mut next = 0;
    while next < result.len() {
        let children = contains_children.get(result[next]);
        result.extend(children.into_iter().flatten().copied());
        next += 1;
    }
    result
}

fn by_file<'e>(
    relations: impl Iterator<Item = &'e EngineRelation>,
) -> IndexMap<&'e str, Vec<&'e EngineRelation>> {
    let mut map: IndexMap<&str, Vec<&EngineRelation>> = IndexMap::new();
    for relation in relations {
        map.entry(relation.location.file.as_str())
            .or_default()
            .push(relation);
    }
    map
}

pub(super) fn limit_file(limit: &EngineLimit) -> Option<&str> {
    limit
        .location
        .as_ref()
        .map(|location| location.file.as_str())
        .filter(|file| !file.is_empty())
}

struct LimitIndex<'e> {
    limits: Vec<&'e EngineLimit>,
    limits_by_file: IndexMap<&'e str, Vec<&'e EngineLimit>>,
    limits_by_provider: IndexMap<&'e str, Vec<&'e EngineLimit>>,
    global_limits: Vec<&'e EngineLimit>,
    uncaptured_files: IndexSet<&'e str>,
}

fn index_limits<'e>(engine: &'e Engine) -> LimitIndex<'e> {
    let limits: Vec<&EngineLimit> = engine.read_limits(None).collect();
    let mut limits_by_file: IndexMap<&str, Vec<&EngineLimit>> = IndexMap::new();
    let mut limits_by_provider: IndexMap<&str, Vec<&EngineLimit>> = IndexMap::new();
    let mut global_limits = Vec::new();
    let mut uncaptured_files = IndexSet::new();
    for &limit in &limits {
        if !limit.provider.is_empty() {
            limits_by_provider
                .entry(limit.provider.as_str())
                .or_default()
                .push(limit);
        }
        let file = limit_file(limit);
        match file {
            Some(file) => limits_by_file.entry(file).or_default().push(limit),
            None => global_limits.push(limit),
        }
        if let Some(target) = limit
            .target_file
            .as_deref()
            .filter(|target| !target.is_empty())
            && Some(target) != file
        {
            limits_by_file.entry(target).or_default().push(limit);
        }
        if limit.kind == "uncaptured"
            && let Some(uncaptured) = limit
                .target_file
                .as_deref()
                .or(file)
                .filter(|target| !target.is_empty())
        {
            uncaptured_files.insert(uncaptured);
        }
    }

    LimitIndex {
        limits,
        limits_by_file,
        limits_by_provider,
        global_limits,
        uncaptured_files,
    }
}

// @topic report-claim-checking
pub fn build_call_side_index(engine: &Engine, side: FlowSide) -> CallSideIndex<'_> {
    let mut entities_by_id = IndexMap::new();
    let mut modules_by_file = IndexMap::new();
    let mut declarations_by_file: IndexMap<&str, Vec<&EngineEntity>> = IndexMap::new();
    let mut sites_by_file: IndexMap<&str, Vec<&EngineEntity>> = IndexMap::new();

    for module in engine.entities("module") {
        entities_by_id.insert(module.id.as_str(), module);
        modules_by_file
            .entry(module.location.file.as_str())
            .or_insert(module);
    }
    for entity in engine
        .entities("declaration")
        .chain(engine.entities("member"))
    {
        entities_by_id.insert(entity.id.as_str(), entity);
        declarations_by_file
            .entry(entity.location.file.as_str())
            .or_default()
            .push(entity);
    }
    for site in engine.entities("site") {
        entities_by_id.insert(site.id.as_str(), site);
        sites_by_file
            .entry(site.location.file.as_str())
            .or_default()
            .push(site);
    }

    let mut contains_parent: IndexMap<&str, &str> = IndexMap::new();
    let mut contains_children: IndexMap<&str, Vec<&str>> = IndexMap::new();
    for relation in engine.relations(&["contains"]) {
        let Some(to) = relation.to.as_deref() else {
            continue;
        };
        contains_parent.insert(to, relation.from.as_str());
        contains_children
            .entry(relation.from.as_str())
            .or_default()
            .push(to);
    }

    let mut enclosing_callable_by_entity = IndexMap::new();
    for &entity in entities_by_id.values() {
        let mut current = Some(entity.id.as_str());
        let mut visited = IndexSet::new();
        while let Some(id) = current {
            if !visited.insert(id) {
                break;
            }
            if let Some(found) = entities_by_id.get(id).filter(|found| {
                found.kind == "module"
                    || (matches!(found.kind.as_str(), "declaration" | "member")
                        && CONCRETE_CALLABLE_SUBKINDS.contains(&subkind(found)))
            }) {
                enclosing_callable_by_entity.insert(entity.id.as_str(), found.id.as_str());
                break;
            }
            current = contains_parent.get(id).copied();
        }
    }

    let mut abstract_class_ids = IndexSet::new();
    for tree in engine.source_tree_facts() {
        for class in tree.classes.iter().filter(|class| class.is_abstract) {
            for declaration in declarations_by_file
                .get(class.file_path.as_str())
                .into_iter()
                .flatten()
            {
                if subkind(declaration) == "class"
                    && declaration.location.line == class.line
                    && declaration.location.column == class.column
                {
                    abstract_class_ids.insert(declaration.id.as_str());
                }
            }
        }
    }

    let limit_index = index_limits(engine);

    CallSideIndex {
        side,
        entities_by_id,
        modules_by_file,
        declarations_by_file,
        sites_by_file,
        contains_parent,
        contains_children,
        enclosing_callable_by_entity,
        abstract_class_ids,
        all_call_relations: engine.relations(&["calls", "constructs"]).collect(),
        call_relations_by_file: by_file(engine.relations(&["calls", "constructs"])),
        render_relations_by_file: by_file(engine.relations(&["jsx"])),
        references_by_file: by_file(engine.relations(&["references"])),
        limits: limit_index.limits,
        limits_by_file: limit_index.limits_by_file,
        limits_by_provider: limit_index.limits_by_provider,
        global_limits: limit_index.global_limits,
        uncaptured_files: limit_index.uncaptured_files,
    }
}
