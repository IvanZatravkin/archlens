use archlens_core::model::{ExecutionGap, ExecutionSnapshot};
use archlens_types::ts_types::{EngineEntity, EngineLocation};
use serde_json::{Map, Value as JsonValue};

use super::entities::{MISSING_EVIDENCE_GAP_CODES, make_entity};
use super::subjects::{self, SubjectMaps};
use crate::extension_normaliser::{
    EntityFileIndex, ExecutionDomain, ExtensionNormaliser, engine_location,
};

struct SnapshotScope {
    subjects: Vec<String>,
    paths: Vec<String>,
}

struct GapLimit {
    detail: String,
    families: Vec<String>,
    location: Option<EngineLocation>,
    subjects: Vec<String>,
    paths: Vec<String>,
}

struct GapLimitRefs<'a> {
    gap_entity_id: Option<&'a str>,
    context_id: Option<&'a str>,
    procedure_id: Option<&'a str>,
    declaration_owner: Option<&'a str>,
    location: Option<&'a EngineLocation>,
}

struct GapFact<'snapshot> {
    gap: &'snapshot ExecutionGap,
    location: Option<EngineLocation>,
    entity: Option<EngineEntity>,
    owner_id: Option<String>,
    context_id: Option<String>,
    procedure_id: Option<String>,
    limit: Option<GapLimit>,
}

pub(super) fn emit_gaps(
    snapshot: &ExecutionSnapshot,
    subjects: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    all_families: &[String],
    normaliser: &mut ExtensionNormaliser<ExecutionDomain>,
) {
    let snapshot_scope = build_snapshot_scope(snapshot, subjects);
    let facts = build_gap_facts(snapshot, subjects, index, all_families, &snapshot_scope);
    let has_analysis_limit_gap = snapshot.gaps.iter().any(|gap| gap.code == "analysis-limit");
    emit_gap_facts(facts, normaliser);
    if !snapshot.converged && !has_analysis_limit_gap {
        normaliser.add_limit(
            format!(
                "Execution propagation did not converge within {} passes.",
                snapshot.passes
            ),
            all_families,
            None,
            &snapshot_scope.subjects,
            &snapshot_scope.paths,
        );
    }
}

fn build_snapshot_scope(snapshot: &ExecutionSnapshot, subjects: &SubjectMaps<'_>) -> SnapshotScope {
    let mut scope_subjects = Vec::new();
    for context in &snapshot.contexts {
        if let Some((id, _)) = subjects::context_ids(subjects).get(&context.id) {
            scope_subjects.push(id.clone());
        }
    }
    for procedure in &snapshot.procedures {
        if let Some((id, _)) = subjects::procedure_ids(subjects).get(&procedure.id) {
            scope_subjects.push(id.clone());
        }
    }
    for procedure in &snapshot.procedures {
        if let Some(id) = subjects::procedure_owners(subjects).get(&procedure.id) {
            scope_subjects.push(id.clone());
        }
    }
    let mut paths = Vec::new();
    for context in &snapshot.contexts {
        paths.push(context.entry_file.clone());
    }
    for procedure in &snapshot.procedures {
        paths.push(procedure.file.clone());
    }
    SnapshotScope {
        subjects: scope_subjects,
        paths,
    }
}

fn build_gap_facts<'snapshot>(
    snapshot: &'snapshot ExecutionSnapshot,
    subjects: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    all_families: &[String],
    snapshot_scope: &SnapshotScope,
) -> Vec<GapFact<'snapshot>> {
    snapshot
        .gaps
        .iter()
        .map(|gap| build_gap_fact(gap, subjects, index, all_families, snapshot_scope))
        .collect()
}

fn build_gap_fact<'snapshot>(
    gap: &'snapshot ExecutionGap,
    subjects: &SubjectMaps<'_>,
    index: &EntityFileIndex<'_, ExecutionDomain>,
    all_families: &[String],
    snapshot_scope: &SnapshotScope,
) -> GapFact<'snapshot> {
    let context_entry = gap
        .context_id
        .as_ref()
        .and_then(|id| subjects::context_ids(subjects).get(id));
    let procedure_entry = gap
        .procedure_id
        .as_ref()
        .and_then(|id| subjects::procedure_ids(subjects).get(id));
    let declaration_owner = gap
        .procedure_id
        .as_ref()
        .and_then(|id| subjects::procedure_owners(subjects).get(id));
    let location = gap
        .location
        .as_ref()
        .map(engine_location)
        .or_else(|| procedure_entry.map(|(_, location)| location.clone()))
        .or_else(|| context_entry.map(|(_, location)| location.clone()));
    let entity = location
        .as_ref()
        .map(|location| build_gap_entity(gap, location));
    let owner_id = procedure_entry.map(|(id, _)| id.clone()).or_else(|| {
        location.as_ref().and_then(|location| {
            index
                .module_for_file(&location.file)
                .map(|module| module.id.clone())
        })
    });
    let limit = if MISSING_EVIDENCE_GAP_CODES.contains(&gap.code.as_str()) {
        Some(build_gap_limit(
            gap,
            GapLimitRefs {
                gap_entity_id: entity.as_ref().map(|entity| entity.id.as_str()),
                context_id: context_entry.map(|(id, _)| id.as_str()),
                procedure_id: procedure_entry.map(|(id, _)| id.as_str()),
                declaration_owner: declaration_owner.map(String::as_str),
                location: location.as_ref(),
            },
            subjects,
            all_families,
            snapshot_scope,
        ))
    } else {
        None
    };
    GapFact {
        gap,
        location,
        entity,
        owner_id,
        context_id: context_entry.map(|(id, _)| id.clone()),
        procedure_id: procedure_entry.map(|(id, _)| id.clone()),
        limit,
    }
}

fn build_gap_entity(gap: &ExecutionGap, location: &EngineLocation) -> EngineEntity {
    let mut attrs = Map::new();
    attrs.insert("code".to_string(), JsonValue::String(gap.code.clone()));
    if let Some(context_id) = &gap.context_id {
        attrs.insert(
            "contextId".to_string(),
            JsonValue::String(context_id.clone()),
        );
    }
    if let Some(procedure_id) = &gap.procedure_id {
        attrs.insert(
            "procedureId".to_string(),
            JsonValue::String(procedure_id.clone()),
        );
    }
    make_entity(
        "gap",
        &gap.id,
        Some(gap.code.clone()),
        location.clone(),
        "syntax",
        attrs,
        Some(gap.detail.clone()),
    )
}

fn build_gap_limit(
    gap: &ExecutionGap,
    refs: GapLimitRefs<'_>,
    subjects: &SubjectMaps<'_>,
    all_families: &[String],
    snapshot_scope: &SnapshotScope,
) -> GapLimit {
    let GapLimitRefs {
        gap_entity_id,
        context_id,
        procedure_id,
        declaration_owner,
        location,
    } = refs;
    let families = gap_families(&gap.code, all_families);
    let mut limit_subjects: Vec<String> =
        [gap_entity_id, context_id, procedure_id, declaration_owner]
            .into_iter()
            .flatten()
            .map(str::to_string)
            .collect();
    if limit_subjects.is_empty() && uses_snapshot_scope(&gap.code) {
        limit_subjects = snapshot_scope.subjects.clone();
    }
    let context_models = subjects::context_models(subjects);
    let procedure_models = subjects::procedure_models(subjects);
    let mut paths: Vec<String> = [
        location.map(|value| value.file.as_str()),
        gap.context_id.as_ref().and_then(|id| {
            context_models
                .get(id)
                .map(|context| context.entry_file.as_str())
        }),
        gap.procedure_id.as_ref().and_then(|id| {
            procedure_models
                .get(id)
                .map(|procedure| procedure.file.as_str())
        }),
    ]
    .into_iter()
    .flatten()
    .map(str::to_string)
    .collect();
    if paths.is_empty() && uses_snapshot_scope(&gap.code) {
        paths = snapshot_scope.paths.clone();
    }
    GapLimit {
        detail: gap.detail.clone(),
        families,
        location: location.cloned(),
        subjects: limit_subjects,
        paths,
    }
}

fn uses_snapshot_scope(code: &str) -> bool {
    matches!(code, "analysis-limit" | "context-limit" | "entry-required")
}

fn emit_gap_facts(facts: Vec<GapFact<'_>>, normaliser: &mut ExtensionNormaliser<ExecutionDomain>) {
    for fact in facts {
        if let (Some(location), Some(entity)) = (fact.location.as_ref(), fact.entity) {
            let entity_id = normaliser.register_entity(entity).id;
            if let Some(owner_id) = fact.owner_id {
                normaliser.contains(&owner_id, &entity_id, location, "syntax");
            }
            if fact.gap.context_id.is_some() {
                super::relations::link(
                    normaliser,
                    &entity_id,
                    "archlens.execution.gap",
                    fact.context_id.as_deref(),
                    "execution-context",
                    location,
                    "syntax",
                );
            }
            if fact.gap.procedure_id.is_some() {
                super::relations::link(
                    normaliser,
                    &entity_id,
                    "archlens.execution.gap",
                    fact.procedure_id.as_deref(),
                    "execution-procedure",
                    location,
                    "syntax",
                );
            }
        }
        if let Some(limit) = fact.limit {
            normaliser.add_limit(
                limit.detail,
                &limit.families,
                limit.location.as_ref(),
                &limit.subjects,
                &limit.paths,
            );
        }
    }
}

fn gap_families(code: &str, all_families: &[String]) -> Vec<String> {
    match code {
        "analysis-limit" | "context-limit" => all_families.to_vec(),
        "entry-required" | "missing-entry" | "missing-entry-symbol" => vec![
            "extension:archlens.execution.context".to_string(),
            "extension:archlens.execution.reach".to_string(),
            "extension:archlens.execution.event".to_string(),
            "extension:archlens.execution.message".to_string(),
            "relation:extension-link".to_string(),
        ],
        "worker-entry-unresolved" => vec![
            "extension:archlens.execution.context".to_string(),
            "extension:archlens.execution.event".to_string(),
            "extension:archlens.execution.gap".to_string(),
            "relation:extension-link".to_string(),
        ],
        "callback-contract-unknown" => vec![
            "extension:archlens.execution.reach".to_string(),
            "extension:archlens.execution.gap".to_string(),
            "relation:extension-link".to_string(),
        ],
        _ => vec![
            "extension:archlens.execution.endpoint".to_string(),
            "extension:archlens.execution.event".to_string(),
            "extension:archlens.execution.message".to_string(),
            "extension:archlens.execution.gap".to_string(),
            "relation:extension-link".to_string(),
        ],
    }
}
