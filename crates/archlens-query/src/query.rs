//! arch-engine `engine/{query,steps,evaluate*,errors}`: the query an authored anchor states, and
//! its evaluation over the engine's entities and relations.

use std::borrow::Cow;

use archlens_engine::graph::Engine;
use archlens_types::{EngineEntity, EngineLimit};
use serde_json::Value;

use crate::attach::Unmeasured;

// @topic query-engine-evaluation
/// What a `files(glob)` query goes on to select.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileSelection {
    Modules,
    Declarations,
    Members,
}

// @topic query-engine-evaluation
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct QueryResult {
    pub items: Vec<EngineEntity>,
    pub limits: Vec<EngineLimit>,
    /// Which items lack an attached or compared value.
    pub unmeasured: Vec<Unmeasured>,
}

pub use batch::{BatchStore, imports_only};
pub use recipe::{
    BatchCollection, batch_collection, files_only, needs_project, referenced_families,
    requested_families,
};
pub use schema::QueryError;

macro_rules! steps {
    ($($module:ident $variant:ident $name:literal,)+) => {
        use std::{
            borrow::Cow,
            cmp::Ordering,
            collections::{HashMap, HashSet},
        };
        use indexmap::{IndexMap, IndexSet};
        use regex::Regex;
        use serde_json::{Map, Value};

        use archlens_engine::utf16_cmp;
        use archlens_types::graph::attach::{Family, JoinKey};
        use archlens_types::ts_types::{EngineEntity, EngineLimit, EngineRelation};

        use crate::attach::Unmeasured;

        use super::{
            limits,
            schema::{
                Argument, Evidence, First, Kind, NARROW, Policy, QueryError, Relax, Resolution,
                Scope, Spec, attr, glob, invalid, is_blank, matches_role, property_order, stringify,
            },
            store::{Item, Store, entity_of},
            surface::{
                BatchRole, Context, Coverage, Diagnostics, Operation, Outcome, compared_gaps, evidence_limit,
                is_refused, names_another,
            },
            traverse::{
                Edge, IMPORTS, ImportFilter, TARGETS, TARGET_FAMILIES, borrowed, external_package,
                held, import_end, import_matches, import_relations_for_sites, is_external,
                is_import_site, module_edges, modules_of, ordered, scalar_equals, scoped, walk,
            },
        };

        pub(super) struct Parser {
            pub(super) spec: Spec,
            pub(super) parse: fn(Argument<'_>) -> Result<Action, QueryError>,
        }

        #[derive(Clone, Debug, PartialEq)]
        pub(super) enum Action {
            $($variant($module::Args),)+
        }

        impl Action {
            pub(super) fn is_evidence(&self) -> bool {
                match self {
                    $(Self::$variant(_) => !matches!($module::SPEC.evidence, Evidence::None),)+
                }
            }

            pub(super) fn operation(&self) -> &dyn Operation {
                match self {
                    $(Self::$variant(args) => args,)+
                }
            }

            pub(super) fn operation_mut(&mut self) -> &mut dyn Operation {
                match self {
                    $(Self::$variant(args) => args,)+
                }
            }
        }

        #[deny(unreachable_patterns)]
        pub(super) fn parser(name: &str) -> Option<Parser> {
            match name {
                $($name => Some(Parser {
                    spec: $module::SPEC,
                    parse: |arg| $module::parse(arg).map(Action::$variant),
                }),)+
                _ => None,
            }
        }
    };
}

mod batch;
mod evaluate;
mod limits;
mod recipe;
mod schema;
mod steps;
mod store;
mod surface;
mod traverse;

// @topic query-engine-evaluation
pub trait EngineQuery {
    /// `query().files(glob)[.declarations() | .members()].all()`.
    fn query_files(&self, glob: &str, select: FileSelection) -> Result<QueryResult, QueryError>;

    /// `fromJSON(query).all()`, with every gap the steps met.
    fn query_all(&self, query: &Value) -> Result<QueryResult, QueryError>;

    /// `fromJSON(query).one()`.
    fn query_one(&self, query: &Value) -> Result<EngineEntity, QueryError>;
}

impl EngineQuery for Engine {
    fn query_files(&self, glob: &str, select: FileSelection) -> Result<QueryResult, QueryError> {
        let mut steps = vec![serde_json::json!(["files", glob])];
        match select {
            FileSelection::Modules => (),
            FileSelection::Declarations => steps.push(serde_json::json!(["declarations"])),
            FileSelection::Members => steps.push(serde_json::json!(["members"])),
        }
        self.query_all(&Value::Array(steps))
    }

    fn query_all(&self, query: &Value) -> Result<QueryResult, QueryError> {
        let steps = recipe::parse_query(self.families(), query)?;
        let store = store::Store::new(self);
        let evaluation = evaluate::evaluate(&store, &steps)?;
        Ok(QueryResult {
            items: evaluation.items.into_iter().map(Cow::into_owned).collect(),
            limits: evaluation.limits,
            unmeasured: evaluation.unmeasured,
        })
    }

    fn query_one(&self, query: &Value) -> Result<EngineEntity, QueryError> {
        let steps = recipe::parse_query(self.families(), query)?;
        let store = store::Store::new(self);
        let evaluation = evaluate::evaluate(&store, &steps)?;
        evaluate::single(evaluation, &steps)
    }
}

#[cfg(test)]
mod tests;
