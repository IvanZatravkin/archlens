//! Review result projection, measured inputs, and stored snapshot conversion.

use std::collections::BTreeMap;

use archlens_engine::to_engine_snapshot;
use archlens_types::{Config, EngineSnapshot, Snapshot};

use crate::connectors::model::ConnectorResult;
use crate::model::{FlowSide, MeasuredSideResult, ReviewViewsData, Sides, as_measured_list};

/// Callers that need the side name as the label set it on the result: `Config` has no label.
pub fn stored_review_snapshot(
    data: &ReviewViewsData,
    side: FlowSide,
    config: &Config,
) -> EngineSnapshot {
    let (meta, sources) = match side {
        FlowSide::Base => (&data.review.base, &data.review.sources.base),
        FlowSide::Head => (&data.review.head, &data.review.sources.head),
    };
    let entries = data
        .artifacts
        .iter()
        .filter_map(|a| match side {
            FlowSide::Base => a.before.clone(),
            FlowSide::Head => a.after.clone(),
        })
        .collect();
    let label = if meta.label.is_empty() {
        side.as_str()
    } else {
        &meta.label
    };
    to_engine_snapshot(
        &Snapshot {
            label: label.to_owned(),
            revision: meta.revision.clone(),
            files: sources
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            scope: meta.scope.clone(),
            scope_note: meta.scope_note.clone(),
            inventory: Some(meta.inventory.clone()),
            entries,
            directories: Vec::new(),
            links: BTreeMap::new(),
            root: None,
        },
        config,
    )
}

macro_rules! measured_inputs {
    ($raw:ident Head $raw_facts:path, $($field:ident $storage:ident $facts:path,)+) => {
        #[derive(Clone, Debug, Default)]
        pub struct MeasuredInputs {
            pub $raw: Option<ConnectorResult<$raw_facts>>,
            $(pub $field: Option<Sides<MeasuredSideResult<$facts>>>,)+
        }

        impl MeasuredInputs {
            /// Collectors see the selected side in head position, even for a base-side anchor.
            pub fn for_side(
                data: &ReviewViewsData,
                base: Option<&ConnectorResult<$raw_facts>>,
                side: FlowSide,
            ) -> Self {
                Self {
                    $raw: match side {
                        FlowSide::Head => data.$raw.as_ref(),
                        FlowSide::Base => base,
                    }.cloned(),
                    $($field: sides(None, measured_inputs!(@project $storage selected(&data.$field, side))),)+
                }
            }
        }

        pub fn attach_measured_inputs(data: &mut ReviewViewsData, inputs: MeasuredInputs) {
            if let Some(value) = inputs.$raw {
                data.$raw = Some(value);
            }
            $(measured_inputs!(@merge $storage)(&mut data.$field, inputs.$field);)+
        }
    };
    (@project MeasuredSideResult $items:expr) => { $items };
    (@project ConnectorResult $item:expr) => { $item.map(single) };
    (@merge MeasuredSideResult) => { merge_measured };
    (@merge ConnectorResult) => { merge_single };
}

crate::format_list::with_formats!(measured measured_inputs);

pub fn single<F>(item: ConnectorResult<F>) -> MeasuredSideResult<F> {
    MeasuredSideResult::One(Box::new(item))
}

pub fn measured<F>(mut items: Vec<ConnectorResult<F>>) -> Option<MeasuredSideResult<F>> {
    if items.len() > 1 {
        return Some(MeasuredSideResult::Many(items));
    }
    items.pop().map(single)
}

pub fn sides<T>(base: Option<T>, head: Option<T>) -> Option<Sides<T>> {
    (base.is_some() || head.is_some()).then_some(Sides { base, head })
}

fn selected<T: Clone>(values: &Option<Sides<T>>, side: FlowSide) -> Option<T> {
    let values = values.as_ref()?;
    match side {
        FlowSide::Head => values.head.clone(),
        FlowSide::Base => values.base.clone(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct BundleError(pub String);

fn merge_measured<F: Clone>(
    existing: &mut Option<Sides<MeasuredSideResult<F>>>,
    incoming: Option<Sides<MeasuredSideResult<F>>>,
) {
    let Some(incoming) = incoming else { return };
    let side = |old: Option<&MeasuredSideResult<F>>, new: Option<&MeasuredSideResult<F>>| {
        measured(
            as_measured_list(old)
                .into_iter()
                .chain(as_measured_list(new))
                .cloned()
                .collect(),
        )
    };
    let old = existing.as_ref();
    let base = side(old.and_then(|s| s.base.as_ref()), incoming.base.as_ref());
    let head = side(old.and_then(|s| s.head.as_ref()), incoming.head.as_ref());
    if base.is_some() || head.is_some() {
        *existing = Some(Sides { base, head });
    }
}

fn merge_single<F>(
    existing: &mut Option<Sides<ConnectorResult<F>>>,
    incoming: Option<Sides<MeasuredSideResult<F>>>,
) {
    let Some(incoming) = incoming else { return };
    let first = |side| match side {
        MeasuredSideResult::One(item) => Some(*item),
        MeasuredSideResult::Many(items) => items.into_iter().next(),
    };
    let base = incoming.base.and_then(first);
    let head = incoming.head.and_then(first);
    if base.is_some() || head.is_some() {
        let out = existing.get_or_insert(Sides {
            base: None,
            head: None,
        });
        out.base = base.or(out.base.take());
        out.head = head.or(out.head.take());
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    #[test]
    fn review_bundle_merges_measured_results_by_side() {
        // The merge reads no facts, so a bare JSON object stands for a connector result.
        let result = |n: u32| -> ConnectorResult<Value> {
            serde_json::from_value(json!({"schemaVersion": 1, "connectorId": "c", "facts": n,
                "statusLines": [], "checks": {"revision": {"status": "match"},
                    "content": {"status": "match", "kind": "k", "matchedFiles": 0,
                        "mappedFiles": 0},
                    "presence": "p", "schema": "s", "inputs": [], "missingInputs": []}}))
            .unwrap()
        };
        let one = |n| Some(MeasuredSideResult::One(Box::new(result(n))));
        let many = |list: &[u32]| {
            Some(MeasuredSideResult::Many(
                list.iter().map(|n| result(*n)).collect(),
            ))
        };
        let mut existing = Some(Sides {
            base: many(&[2]),
            head: one(1),
        });
        merge_measured(
            &mut existing,
            Some(Sides {
                base: many(&[]),
                head: one(3),
            }),
        );
        assert_eq!(
            existing,
            Some(Sides {
                base: one(2),
                head: many(&[1, 3]),
            })
        );
        let mut absent: Option<Sides<MeasuredSideResult<Value>>> = None;
        merge_measured(
            &mut absent,
            Some(Sides {
                base: many(&[]),
                head: None,
            }),
        );
        assert_eq!(absent, None);
    }
}
