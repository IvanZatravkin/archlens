use archlens_types::graph::WgslStage;

use crate::contract_proof::ShaderStage;

pub(super) fn stage_name(stage: WgslStage) -> &'static str {
    match stage {
        WgslStage::Vertex => "vertex",
        WgslStage::Fragment => "fragment",
        WgslStage::Compute => "compute",
        WgslStage::Other => "other",
    }
}

pub(super) fn shader_stage_name(stage: ShaderStage) -> &'static str {
    match stage {
        ShaderStage::Vertex => "vertex",
        ShaderStage::Fragment => "fragment",
        ShaderStage::Compute => "compute",
    }
}
