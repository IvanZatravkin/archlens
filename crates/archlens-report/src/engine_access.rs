//! Engine access and query resolution shared by report checks.

use crate::ts_scope::ReportQuery;
use archlens_core::{ReviewViewsData, WgslConfig};
use archlens_engine::graph::Engine;
use archlens_query::EngineQuery;
use archlens_report_model::doc::Raw;
use archlens_report_model::records::FlowSide;
use archlens_types::graph::ProviderOutput;
pub(crate) use archlens_types::languages::is_compiler_source as is_source_file;
use archlens_types::snapshot::{ChannelConfig, EngineSnapshot};
use indexmap::IndexMap;
use std::collections::BTreeSet;
use std::rc::Rc;

// @topic query-engine-evaluation
/// An `arch-engine` instance per review side.
#[derive(Clone, Default)]
pub struct SideEngines {
    pub base: Option<Rc<Engine>>,
    pub head: Option<Rc<Engine>>,
}

impl SideEngines {
    pub fn get(&self, side: FlowSide) -> Option<&Rc<Engine>> {
        match side {
            FlowSide::Base => self.base.as_ref(),
            FlowSide::Head => self.head.as_ref(),
        }
    }
}

// @topic query-engine-evaluation
/// Which optional parsers the command loaded. A language that is present but not enabled gets
/// the unavailable provider.
#[derive(Clone, Debug, Default)]
pub struct EnabledParsers {
    pub rust: bool,
    pub wgsl: bool,
    /// Tree-sitter language ids.
    pub tree_sitter: BTreeSet<String>,
    /// Language id to the reason it could not be loaded.
    pub unavailable: IndexMap<String, String>,
}

/// The host can add measurements to the code collected for either side.
pub type OpenEngine =
    dyn Fn(FlowSide, &ReviewViewsData, &EngineSnapshot, Vec<ProviderOutput>) -> Option<Engine>;

pub type TypeScriptOutputCache =
    dyn Fn(&EngineSnapshot, &mut dyn FnMut() -> ProviderOutput) -> ProviderOutput;

// @topic query-engine-evaluation
#[derive(Clone, Default)]
pub struct ReportCheckOptions {
    pub engines: SideEngines,
    pub parsers: EnabledParsers,
    pub values: Vec<archlens_types::graph::ValueRequest>,
    pub wgsl_config: Option<WgslConfig>,
    pub channels: Vec<ChannelConfig>,
    pub strict: Option<bool>,
    pub tsconfig: Option<String>,
    pub preview_on_fault: Option<bool>,
    pub include_type_script: Option<bool>,
    pub extra_type_script: QuerySides,
    pub ts_provider_cache: Option<Rc<TypeScriptOutputCache>>,
    pub open_engine: Option<Rc<OpenEngine>>,
}

// @topic query-engine-evaluation
/// What `withReportEngines` lends to its callback.
pub trait ReportEngines {
    fn engine_for(&self, side: FlowSide) -> Option<Rc<Engine>>;
    fn query_for(&self, side: FlowSide) -> ReportQuery<'_>;
}

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedQueryEntity {
    pub kind: String,
    pub subkind: String,
    pub provider: Option<String>,
    pub name: Option<String>,
    pub qualified_name: Option<String>,
}

// @topic anchor-resolution
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedQueryAnchor {
    pub file: String,
    pub line: u32,
    pub end_line: u32,
    pub entity: ResolvedQueryEntity,
}

// @topic anchor-resolution
/// The error is the finding message.
pub fn resolve_query_anchor(engine: &Engine, query: &Raw) -> Result<ResolvedQueryAnchor, String> {
    let query = serde_json::to_value(query).map_err(|error| error.to_string())?;
    let entity = engine.query_one(&query).map_err(|error| error.message)?;
    let qualified_name = entity
        .attrs
        .as_ref()
        .and_then(|attrs| attrs.get("qualifiedName"))
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .or(entity.qualified_name)
        .or_else(|| entity.name.clone());
    Ok(ResolvedQueryAnchor {
        line: entity.location.line,
        end_line: entity.location.end_line.unwrap_or(entity.location.line),
        file: entity.location.file,
        entity: ResolvedQueryEntity {
            kind: entity.kind,
            subkind: entity.subkind.unwrap_or_default(),
            provider: Some(entity.provider),
            name: entity.name,
            qualified_name,
        },
    })
}

// @topic anchor-resolution
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct QuerySides {
    pub base: bool,
    pub head: bool,
}
