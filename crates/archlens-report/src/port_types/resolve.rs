use std::collections::HashSet;
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regex::Regex;

use crate::contract_proof::parse_wgsl_slot;
use crate::engine_access::SideEngines;
use crate::facts::ReportFacts;
use archlens_report_model::doc::{Raw, RawMap};
use archlens_report_model::js_raw::js_string;
use archlens_report_model::records::{
    ContractTypeKind, FlowSide, ReportTypeModel, ResolvedAnchor, ResolvedPortTypeDef,
};
use archlens_report_model::text_scan::pattern;

use super::rust::resolve_rust_type_def;
use super::sources::{WgslStructFile, resolve_ts_type_def, resolve_wgsl_struct_def};

const BUILTIN_TYPE_NAMES: &[&str] = &[
    "Any",
    "Arc",
    "Array",
    "ArrayBuffer",
    "Awaited",
    "BTreeMap",
    "BTreeSet",
    "BigInt",
    "Boolean",
    "Box",
    "Cell",
    "ConstructorParameters",
    "Cow",
    "DataView",
    "Date",
    "Duration",
    "Err",
    "Error",
    "Exclude",
    "Extract",
    "False",
    "Float32Array",
    "Float64Array",
    "Function",
    "HashMap",
    "HashSet",
    "ImageBitmap",
    "ImageData",
    "InstanceType",
    "Instant",
    "Int16Array",
    "Int32Array",
    "Int8Array",
    "Map",
    "MessagePort",
    "Mutex",
    "Never",
    "NonNullable",
    "None",
    "Number",
    "Object",
    "OffscreenCanvas",
    "Ok",
    "Omit",
    "Option",
    "Parameters",
    "Partial",
    "PhantomData",
    "Pick",
    "Pin",
    "Promise",
    "PromiseLike",
    "RangeError",
    "Rc",
    "Readonly",
    "ReadonlyArray",
    "Record",
    "RefCell",
    "RegExp",
    "Required",
    "Result",
    "ReturnType",
    "RwLock",
    "Self",
    "Set",
    "SharedArrayBuffer",
    "Slice",
    "Some",
    "Str",
    "String",
    "Symbol",
    "True",
    "TypeError",
    "Uint16Array",
    "Uint32Array",
    "Uint8Array",
    "Unknown",
    "Vec",
    "VecDeque",
    "Void",
    "WeakMap",
    "WeakSet",
    "Worker",
];

// @topic report-claim-checking
pub struct ResolvePortDefsInput<'a> {
    /// The authored port map.
    pub spec: &'a RawMap,
    pub authored_type: Option<&'a str>,
    pub derived_type: Option<&'a str>,
    pub referenced_type: Option<&'a ReportTypeModel>,
    pub side: FlowSide,
    pub box_anchors: &'a [ResolvedAnchor],
    pub port_anchors: &'a [ResolvedAnchor],
    pub wgsl_files: Option<&'a IndexMap<String, WgslStructFile>>,
    pub facts: &'a ReportFacts<'a>,
    pub engines: &'a SideEngines,
    pub type_models: &'a [ReportTypeModel],
}

#[derive(Clone, Copy)]
enum Language {
    Wgsl,
    Ts,
    Rust,
}

// @topic report-claim-checking
pub fn resolve_referenced_port_definitions(
    input: ResolvePortDefsInput<'_>,
) -> Vec<ResolvedPortTypeDef> {
    static SCRIPT: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.(?i-u:[cm]?tsx?|[cm]?jsx?)$"));
    static IDENT: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?-u:\b)[A-Z][A-Za-z0-9_]*(?-u:\b)"));

    let mut defs = Vec::new();
    let mut seen = HashSet::new();
    let mut panel_by_name = IndexMap::new();
    for model in input.type_models {
        if let Some(label) = model.label.as_str() {
            panel_by_name.insert(label, model.panel_id.as_str());
        }
        panel_by_name.insert(model.id.as_str(), model.panel_id.as_str());
    }

    if let Some(model) = input.referenced_type {
        seen.extend(model.label.as_str());
        defs.push(ResolvedPortTypeDef {
            name: model.label.clone(),
            kind: model.kind.clone(),
            definition: model.definition.clone(),
            authored_definition: model.authored_definition.clone(),
            source: None,
            panel_id: Some(model.panel_id.clone()),
        });
    }

    let type_text = [input.derived_type, input.authored_type]
        .into_iter()
        .flatten()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if type_text.is_empty() {
        return defs;
    }

    let anchor_files = |keep: &dyn Fn(&str) -> bool| {
        input
            .port_anchors
            .iter()
            .chain(input.box_anchors)
            .map(|anchor| anchor.file.as_str())
            .filter(|file| keep(file))
            .collect::<IndexSet<_>>()
    };
    let wgsl = anchor_files(&|file| file.ends_with(".wgsl"));
    let rust = anchor_files(&|file| file.ends_with(".rs"));
    let ts = anchor_files(&|file| SCRIPT.is_match(file));

    let slot_text = match input.spec.get("slot") {
        None | Some(Raw::Null) => String::new(),
        slot => js_string(slot),
    };
    let slot = parse_wgsl_slot(&format!(
        "{slot_text} {}",
        js_string(input.spec.get("name"))
    ));
    let referenced_kind = input.referenced_type.and_then(|model| model.kind.as_str());

    let mut order = Vec::new();
    if !wgsl.is_empty()
        || referenced_kind == Some(ContractTypeKind::Wgsl.as_str())
        || slot.group.is_some()
        || slot.binding.is_some()
        || slot.stage.is_some()
    {
        order.push(Language::Wgsl);
    }
    if !rust.is_empty() || referenced_kind == Some(ContractTypeKind::Rust.as_str()) {
        order.push(Language::Rust);
    }
    if !ts.is_empty() || referenced_kind == Some(ContractTypeKind::Ts.as_str()) {
        order.push(Language::Ts);
    }
    if order.is_empty() {
        order = vec![Language::Ts, Language::Wgsl, Language::Rust];
    }

    let engine = input.engines.get(input.side).map(|engine| engine.as_ref());
    for found in IDENT.find_iter(&type_text) {
        let ident = found.as_str();
        if ident.len() < 2 || BUILTIN_TYPE_NAMES.contains(&ident) || seen.contains(ident) {
            continue;
        }
        let resolved = order.iter().find_map(|language| match language {
            Language::Wgsl => resolve_wgsl_struct_def(ident, input.wgsl_files, &wgsl),
            Language::Ts => resolve_ts_type_def(ident, input.side, &ts, input.facts, engine),
            Language::Rust => resolve_rust_type_def(ident, input.side, &rust, input.facts),
        });
        if let Some(mut resolved) = resolved {
            resolved.panel_id = panel_by_name
                .get(ident)
                .filter(|panel| !panel.is_empty())
                .map(|panel| panel.to_string());
            seen.insert(ident);
            defs.push(resolved);
        }
    }
    defs
}
