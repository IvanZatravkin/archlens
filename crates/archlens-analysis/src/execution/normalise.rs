use archlens_core::model::ExecutionSnapshot;
use archlens_types::ts_types::{EngineEntity, EngineRelation};

use super::entities::ExecutionNormalisedOutput;
use crate::extension_normaliser::{EntityFileIndex, ExecutionDomain, ExtensionNormaliser};

// @topic points-to-execution
/// Normalise an execution snapshot into extension entities, relations, and limits.
pub fn normalise_execution(
    snapshot: &ExecutionSnapshot,
    base_entities: &[EngineEntity],
    base_relations: &[EngineRelation],
) -> ExecutionNormalisedOutput {
    let families = super::entities::execution_families();
    let index = EntityFileIndex::<ExecutionDomain>::new(base_entities, base_relations);
    let mut normaliser = ExtensionNormaliser::<ExecutionDomain>::new();
    let subjects = super::subjects::build_subject_maps(snapshot, &index, &mut normaliser);
    super::reaches::emit_reaches(snapshot, &subjects, &index, &mut normaliser);
    super::reaches::emit_bindings(snapshot, &subjects, &index, &mut normaliser);
    let runtime = super::runtime::build_runtime_maps(snapshot, &subjects, &index, &mut normaliser);
    super::links::emit_messages(snapshot, &subjects, &runtime, &index, &mut normaliser);
    super::limits::emit_gaps(snapshot, &subjects, &index, &families, &mut normaliser);
    let parts = normaliser.finish();
    ExecutionNormalisedOutput {
        snapshot: snapshot.clone(),
        normalised: archlens_core::model::ExtensionNormalised {
            families,
            entities: parts.entities,
            relations: parts.relations,
            limits: parts.limits,
        },
        limit_scopes: parts.limit_scopes,
    }
}
