//! What each review side offers the port rules, indexed the way they look it up, and the source a
//! port's type was found in.

use std::rc::Rc;

use archlens_change::anchors::side_node;
use archlens_core::{FileInfo, Review, SourceNode};
use archlens_engine::graph::Engine;
use archlens_types::graph::{
    Located, WgslFileFact, WgslIrBinding, WgslIrEntryPoint, WgslIrStruct, WgslPosition,
};
use archlens_types::ts_types::{EngineEntity, EngineLimit};
use indexmap::{IndexMap, IndexSet};

use super::Checker;
use crate::port_types::WgslStructFile;
use crate::ts_assignability::TsTypeTarget;
use archlens_report_model::records::FlowSide;

#[derive(Clone, Debug)]
pub(super) enum TypeSource {
    Ts(TsTypeTarget),
    WgslBinding(Box<Located<WgslIrBinding>>),
    WgslEntry(Box<Located<WgslIrEntryPoint>>),
    Rust,
}

pub(super) struct WgslFunction {
    pub name: String,
    pub start: Option<WgslPosition>,
    pub end: Option<WgslPosition>,
}

pub(super) struct WgslFile {
    pub file_path: String,
    pub clean: bool,
    pub limit_reason: Option<String>,
    pub bindings: Vec<Located<WgslIrBinding>>,
    pub structs: Vec<Located<WgslIrStruct>>,
    pub entry_points: Vec<Located<WgslIrEntryPoint>>,
    pub functions: Vec<WgslFunction>,
}

#[derive(Default)]
pub(super) struct WgslSide {
    pub files: IndexMap<String, WgslFile>,
    /// The same files, as port definitions are looked up in them.
    pub structs: IndexMap<String, WgslStructFile>,
    pub unavailable: Option<String>,
}

#[derive(Default)]
pub(super) struct RustSide {
    pub declarations: IndexMap<String, Vec<EngineEntity>>,
    pub unavailable: Option<String>,
    pub parse_error_files: IndexSet<String>,
}

/// The review's TypeScript files and declarations.
pub(super) struct TsIndex<'a> {
    base_files: IndexMap<&'a str, &'a FileInfo>,
    head_files: IndexMap<&'a str, &'a FileInfo>,
    base_nodes: IndexMap<&'a str, Vec<&'a SourceNode>>,
    head_nodes: IndexMap<&'a str, Vec<&'a SourceNode>>,
    nodes_by_id: IndexMap<&'a str, &'a archlens_core::NodeDelta>,
}

impl<'a> TsIndex<'a> {
    pub fn new(review: &'a Review) -> Self {
        let files = |side: FlowSide| {
            review
                .files
                .iter()
                .filter_map(|delta| match side {
                    FlowSide::Base => delta.before.as_ref(),
                    FlowSide::Head => delta.after.as_ref(),
                })
                .map(|info| (info.path.as_str(), info))
                .collect()
        };
        let nodes = |side: FlowSide| {
            let mut by_file: IndexMap<&str, Vec<&SourceNode>> = IndexMap::new();
            for node in review
                .nodes
                .iter()
                .filter_map(|delta| side_node(delta, side))
                .filter(|node| node.kind != "file")
            {
                by_file.entry(node.file.as_str()).or_default().push(node);
            }
            by_file
        };
        TsIndex {
            base_files: files(FlowSide::Base),
            head_files: files(FlowSide::Head),
            base_nodes: nodes(FlowSide::Base),
            head_nodes: nodes(FlowSide::Head),
            nodes_by_id: review
                .nodes
                .iter()
                .map(|delta| (delta.node.id.as_str(), delta))
                .collect(),
        }
    }

    pub fn file(&self, side: FlowSide, file: &str) -> Option<&'a FileInfo> {
        match side {
            FlowSide::Base => &self.base_files,
            FlowSide::Head => &self.head_files,
        }
        .get(file)
        .copied()
    }

    /// The declarations in a file, without the file itself.
    pub fn declarations(&self, side: FlowSide, file: &str) -> &[&'a SourceNode] {
        match side {
            FlowSide::Base => &self.base_nodes,
            FlowSide::Head => &self.head_nodes,
        }
        .get(file)
        .map_or(&[], Vec::as_slice)
    }

    pub fn symbol(&self, side: FlowSide, id: Option<&str>) -> Option<&'a SourceNode> {
        let delta = self.nodes_by_id.get(id?)?;
        side_node(delta, side)
    }
}

impl Checker<'_, '_, '_> {
    pub(super) fn wgsl_side(&mut self, side: FlowSide) -> Rc<WgslSide> {
        if let Some(found) = self.wgsl.get(&side) {
            return found.clone();
        }
        let found = Rc::new(match self.options.engines.get(side) {
            Some(engine) => wgsl_side(engine),
            None => WgslSide {
                unavailable: Some(format!("no WGSL engine at {}", side.as_str())),
                ..WgslSide::default()
            },
        });
        self.wgsl.insert(side, found.clone());
        found
    }

    pub(super) fn rust_side(&mut self, side: FlowSide) -> Rc<RustSide> {
        if let Some(found) = self.rust.get(&side) {
            return found.clone();
        }
        let found = Rc::new(match self.options.engines.get(side) {
            Some(engine) => rust_side(engine),
            None => RustSide {
                unavailable: Some(format!("no Rust engine at {}", side.as_str())),
                ..RustSide::default()
            },
        });
        self.rust.insert(side, found.clone());
        found
    }
}

fn limit_file(limit: &EngineLimit) -> Option<&str> {
    limit
        .location
        .as_ref()
        .map(|location| location.file.as_str())
        .filter(|file| !file.is_empty())
}

/// Why the provider as a whole collected nothing.
fn provider_unavailable<'a>(mut limits: impl Iterator<Item = &'a EngineLimit>) -> Option<String> {
    limits
        .find(|limit| limit.kind == "not-collected" && limit_file(limit).is_none())
        .map(|limit| limit.detail.clone())
}

fn wgsl_side(engine: &Engine) -> WgslSide {
    let files: IndexMap<String, WgslFile> = engine
        .wgsl_facts()
        .iter()
        .flat_map(|facts| &facts.files)
        .map(|fact| (fact.file_path.clone(), wgsl_file(fact)))
        .collect();
    let unavailable = provider_unavailable(engine.read_limits(Some("wgsl"))).or_else(|| {
        files
            .is_empty()
            .then(|| "no WGSL facts collected".to_string())
    });
    let structs = files
        .iter()
        .map(|(path, file)| {
            let found = WgslStructFile {
                file_path: file.file_path.clone(),
                structs: file.structs.clone(),
            };
            (path.clone(), found)
        })
        .collect();
    WgslSide {
        files,
        structs,
        unavailable,
    }
}

fn wgsl_file(fact: &WgslFileFact) -> WgslFile {
    let non_empty = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
    if let Some(ir) = &fact.ir_only {
        let has_contracts =
            ir.bindings.is_some() || ir.structs.is_some() || ir.entry_points.is_some();
        let error = non_empty(&ir.error);
        let clean = error.is_none() && has_contracts;
        let limit_reason = error.or_else(|| {
            (!has_contracts).then(|| {
                non_empty(&Some(ir.unavailable.clone()))
                    .unwrap_or_else(|| "Naga IR contracts unavailable".to_string())
            })
        });
        return WgslFile {
            file_path: fact.file_path.clone(),
            clean,
            limit_reason,
            bindings: ir.bindings.clone().unwrap_or_default(),
            structs: ir.structs.clone().unwrap_or_default(),
            entry_points: ir.entry_points.clone().unwrap_or_default(),
            // Entry points are matched by their contracts above, so a port on one is not also
            // judged as a plain function.
            functions: ir
                .functions
                .iter()
                .filter(|function| function.fact.stage.is_none())
                .map(|function| WgslFunction {
                    name: function.fact.name.clone(),
                    start: function.start,
                    end: function.end,
                })
                .collect(),
        };
    }
    let has_contracts =
        fact.bindings.is_some() || fact.structs.is_some() || fact.entry_points.is_some();
    let limit_reason = fact
        .ir_error
        .clone()
        .or_else(|| fact.error.clone())
        .or_else(|| fact.unavailable.clone())
        .or_else(|| {
            fact.gap
                .as_ref()
                .map(|gap| format!("unsupported WGSL composition ({})", gap.family))
        })
        .or_else(|| (!has_contracts).then(|| "Naga IR contracts unavailable".to_string()));
    WgslFile {
        file_path: fact.file_path.clone(),
        clean: limit_reason.is_none(),
        limit_reason: non_empty(&limit_reason),
        bindings: fact.bindings.clone().unwrap_or_default(),
        structs: fact.structs.clone().unwrap_or_default(),
        entry_points: fact.entry_points.clone().unwrap_or_default(),
        functions: fact
            .functions
            .iter()
            .map(|function| WgslFunction {
                name: function.name.clone(),
                start: function.start,
                end: function.end,
            })
            .collect(),
    }
}

fn rust_side(engine: &Engine) -> RustSide {
    let parse_error_files = engine
        .read_limits(Some("rust"))
        .filter(|limit| limit.kind == "parse-error" || limit.kind == "not-collected")
        .filter_map(|limit| limit_file(limit).map(str::to_string))
        .collect();
    let mut declarations: IndexMap<String, Vec<EngineEntity>> = IndexMap::new();
    for entity in engine
        .entities("declaration")
        .filter(|entity| entity.provider == "rust")
    {
        declarations
            .entry(entity.location.file.clone())
            .or_default()
            .push(entity.clone());
    }
    RustSide {
        declarations,
        unavailable: provider_unavailable(engine.read_limits(Some("rust"))),
        parse_error_files,
    }
}

/// The signature a Rust declaration carries, if it carries a non-empty one.
pub(super) fn rust_signature(entity: &EngineEntity) -> Option<&str> {
    entity
        .attrs
        .as_ref()?
        .get("signature")?
        .as_str()
        .filter(|signature| !signature.is_empty())
}

pub(super) fn end_line(entity: &EngineEntity) -> u32 {
    entity.location.end_line.unwrap_or(entity.location.line)
}
