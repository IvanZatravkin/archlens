use serde::Deserialize;

use crate::wgsl::parse_wgsl_source;
use archlens_types::NAGA_VERSION;

use archlens_types::graph::{
    WgslCallKind, WgslEntryAccessMode, WgslIrBinding, WgslIrCall, WgslIrEntryAccess, WgslIrEntryIo,
    WgslIrEntryPoint, WgslIrFunction, WgslIrStruct, WgslIrStructField, WgslResourceClass, WgslSpan,
    WgslStage, WgslStorageAccess,
};

const INCOMPLETE: &str = "Naga bridge returned incomplete structural facts";

// @topic wgsl-shader-analysis
/// Naga IR of one source, or why there is none. Spans are byte offsets into that source.
#[derive(Clone, Debug, PartialEq)]
pub enum NagaIr {
    Ok(NagaModule),
    Err(NagaError),
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq)]
pub struct NagaModule {
    pub helper_equivalence_version: Option<String>,
    pub functions: Vec<WgslIrFunction>,
    pub bindings: Vec<WgslIrBinding>,
    pub structs: Vec<WgslIrStruct>,
    pub entry_points: Vec<WgslIrEntryPoint>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NagaError {
    pub error: String,
    pub message: Option<String>,
    pub error_spans: Option<Vec<WgslSpan>>,
}

// @topic wgsl-shader-analysis
/// What became of one captured shader.
pub enum ParsedShader {
    Ir(NagaIr),
    /// The configured composition could not be built, so nothing was parsed.
    Uncomposable(String),
}

#[derive(Deserialize)]
struct RawSpan {
    start: u32,
    end: u32,
}

impl From<RawSpan> for WgslSpan {
    fn from(span: RawSpan) -> Self {
        Self {
            start: span.start,
            end: span.end,
        }
    }
}

#[derive(Deserialize)]
struct RawResponse {
    backend: Option<String>,
    version: Option<String>,
    error: Option<String>,
    message: Option<String>,
    error_spans: Option<Vec<RawSpan>>,
    helper_equivalence_version: Option<String>,
    functions: Option<Vec<RawFunction>>,
    bindings: Option<Vec<RawBinding>>,
    structs: Option<Vec<RawStruct>>,
    entry_points: Option<Vec<RawEntryPoint>>,
}

#[derive(Deserialize)]
struct RawFunction {
    name: Option<String>,
    span: RawSpan,
    stage: Option<String>,
    location_derived: bool,
    is_trivial: bool,
    canonical_form: String,
    helper_equivalence_form: Option<String>,
    helper_equivalence_error: Option<String>,
    calls: Vec<RawCall>,
}

#[derive(Deserialize)]
struct RawCall {
    callee: Option<String>,
    target: Option<String>,
    call_kind: String,
    span: RawSpan,
}

#[derive(Deserialize)]
struct RawBinding {
    name: Option<String>,
    group: u32,
    binding: u32,
    address_space: String,
    storage_access: Option<String>,
    resource_class: String,
    wgsl_type: String,
    struct_name: Option<String>,
    span: RawSpan,
}

#[derive(Deserialize)]
struct RawField {
    name: String,
    wgsl_type: String,
}

#[derive(Deserialize)]
struct RawStruct {
    name: String,
    span: RawSpan,
    fields: Vec<RawField>,
}

#[derive(Deserialize)]
struct RawIo {
    name: Option<String>,
    wgsl_type: String,
    binding: Option<String>,
}

#[derive(Deserialize)]
struct RawAccess {
    group: u32,
    binding: u32,
    name: Option<String>,
    access: String,
}

#[derive(Deserialize)]
struct RawEntryPoint {
    name: String,
    stage: String,
    span: RawSpan,
    inputs: Vec<RawIo>,
    outputs: Vec<RawIo>,
    accesses: Vec<RawAccess>,
}

fn stage(value: &str) -> WgslStage {
    match value {
        "vertex" => WgslStage::Vertex,
        "fragment" => WgslStage::Fragment,
        "compute" => WgslStage::Compute,
        _ => WgslStage::Other,
    }
}

fn decode(response: RawResponse) -> Option<NagaModule> {
    let version = response.helper_equivalence_version;
    let functions = response.functions?.into_iter().map(|function| {
        Some(WgslIrFunction {
            name: function.name.filter(|name| !name.is_empty())?,
            span: function.span.into(),
            stage: function.stage.as_deref().map(stage),
            location_derived: function.location_derived,
            is_trivial: function.is_trivial,
            canonical_form: function.canonical_form,
            helper_equivalence_version: version.clone(),
            helper_equivalence_form: function.helper_equivalence_form,
            helper_equivalence_error: function.helper_equivalence_error,
            calls: function
                .calls
                .into_iter()
                .map(|call| WgslIrCall {
                    callee: call.callee,
                    target: call.target,
                    call_kind: match call.call_kind.as_str() {
                        "user" => WgslCallKind::User,
                        "builtin" => WgslCallKind::Builtin,
                        "constructor" => WgslCallKind::Constructor,
                        _ => WgslCallKind::Unknown,
                    },
                    span: call.span.into(),
                })
                .collect(),
        })
    });
    let functions = functions.collect::<Option<Vec<_>>>()?;
    let bindings = response.bindings?.into_iter().map(|item| WgslIrBinding {
        name: item.name,
        group: item.group,
        binding: item.binding,
        address_space: item.address_space,
        storage_access: item.storage_access.map(|access| match access.as_str() {
            "load" => WgslStorageAccess::Load,
            "store" => WgslStorageAccess::Store,
            "atomic" => WgslStorageAccess::Atomic,
            _ => WgslStorageAccess::LoadStore,
        }),
        resource_class: match item.resource_class.as_str() {
            "sampled-texture" => WgslResourceClass::SampledTexture,
            "sampler" => WgslResourceClass::Sampler,
            "uniform-buffer" => WgslResourceClass::UniformBuffer,
            "storage-texture" => WgslResourceClass::StorageTexture,
            "storage-buffer" => WgslResourceClass::StorageBuffer,
            _ => WgslResourceClass::Other,
        },
        wgsl_type: item.wgsl_type,
        struct_name: item.struct_name,
        span: item.span.into(),
    });
    let structs = response.structs?.into_iter().map(|item| WgslIrStruct {
        name: item.name,
        span: item.span.into(),
        fields: item
            .fields
            .into_iter()
            .map(|field| WgslIrStructField {
                name: field.name,
                wgsl_type: field.wgsl_type,
            })
            .collect(),
    });
    let io = |items: Vec<RawIo>| {
        items
            .into_iter()
            .map(|item| WgslIrEntryIo {
                name: item.name,
                wgsl_type: item.wgsl_type,
                binding: item.binding,
            })
            .collect()
    };
    let entry_points = response
        .entry_points?
        .into_iter()
        .map(|item| WgslIrEntryPoint {
            name: item.name,
            stage: stage(&item.stage),
            span: item.span.into(),
            inputs: io(item.inputs),
            outputs: io(item.outputs),
            accesses: item
                .accesses
                .into_iter()
                .map(|access| WgslIrEntryAccess {
                    group: access.group,
                    binding: access.binding,
                    name: access.name,
                    access: match access.access.as_str() {
                        "read" => WgslEntryAccessMode::Read,
                        "write" => WgslEntryAccessMode::Write,
                        _ => WgslEntryAccessMode::ReadWrite,
                    },
                })
                .collect(),
        });
    Some(NagaModule {
        bindings: bindings.collect(),
        structs: structs.collect(),
        entry_points: entry_points.collect(),
        helper_equivalence_version: version,
        functions,
    })
}

// @topic wgsl-shader-analysis
/// The bridge's `parse_wgsl`, decoded and failing closed as the TypeScript decoder does.
pub fn parse_ir(source: &str) -> NagaIr {
    let failed = |error: &str| {
        NagaIr::Err(NagaError {
            error: error.to_owned(),
            ..NagaError::default()
        })
    };
    let Ok(response) = serde_json::from_str::<RawResponse>(&parse_wgsl_source(source)) else {
        return failed(INCOMPLETE);
    };
    if response.backend.as_deref() != Some("naga-ir")
        || response.version.as_deref() != Some(NAGA_VERSION)
    {
        return failed("Naga bridge returned an unsupported backend or version");
    }
    if let Some(error) = response.error {
        return NagaIr::Err(NagaError {
            error,
            message: response.message,
            error_spans: response
                .error_spans
                .map(|spans| spans.into_iter().map(Into::into).collect()),
        });
    }
    decode(response).map_or_else(|| failed(INCOMPLETE), NagaIr::Ok)
}
