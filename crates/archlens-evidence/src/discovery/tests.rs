//! Boundary fixtures shared by export-index and external-JSX tests.

mod export_index;
mod export_index_rust;
mod external_jsx;
mod rust_gaps;

use archlens_engine::to_engine_snapshot;
use archlens_types::graph::ProviderOutput;
use archlens_types::{EngineEntity, EngineLocation, EngineRelation, Snapshot};
use serde_json::Value;

use super::{Capture, SOURCE};
use crate::Inputs;

pub(super) fn at(file: &str, l: u32, c: u32, el: u32, ec: u32) -> EngineLocation {
    EngineLocation {
        file: file.into(),
        line: l,
        column: c,
        end_line: Some(el),
        end_column: Some(ec),
    }
}

#[derive(Default)]
pub(super) struct EntOpts<'a> {
    pub(super) name: Option<&'a str>,
    pub(super) exported: Option<bool>,
    pub(super) text: Option<&'a str>,
    pub(super) attrs: Option<Value>,
}

#[derive(Default)]
pub(super) struct RelOpts<'a> {
    pub(super) external: Option<bool>,
    pub(super) site: Option<&'a str>,
    pub(super) attrs: Option<Value>,
}

pub(super) fn ent(
    provider: &str,
    id: &str,
    kind: &str,
    subkind: &str,
    location: EngineLocation,
    opts: EntOpts<'_>,
) -> EngineEntity {
    EngineEntity {
        id: id.into(),
        kind: kind.into(),
        subkind: Some(subkind.into()),
        provider: provider.into(),
        name: opts.name.map(Into::into),
        qualified_name: None,
        exported: opts.exported,
        location,
        certainty: "syntax".into(),
        text: opts.text.map(Into::into),
        attrs: opts.attrs,
    }
}

pub(super) fn rel(
    provider: &str,
    kind: &str,
    from: &str,
    to: Option<&str>,
    resolved: bool,
    location: EngineLocation,
    opts: RelOpts<'_>,
) -> EngineRelation {
    EngineRelation {
        kind: kind.into(),
        from: from.into(),
        to: to.map(Into::into),
        to_text: None,
        external: opts.external,
        site: opts.site.map(Into::into),
        provider: provider.into(),
        location,
        certainty: "syntax".into(),
        resolved,
        attrs: opts.attrs,
    }
}

pub(super) fn run(
    snapshot: Snapshot,
    code: Vec<ProviderOutput>,
) -> (archlens_engine::graph::Engine, ProviderOutput) {
    let head = to_engine_snapshot(&snapshot, &Default::default());
    let out = (SOURCE.collect)(&Capture {
        head: &head,
        code: &code,
        inputs: Inputs {
            history: None,
            measured: None,
            runtime: None,
            changed: None,
            extra: None,
        },
    })
    .unwrap()
    .unwrap();
    let mut all = code;
    all.push(out.clone());
    (super::super::engine(&head, all), out)
}
