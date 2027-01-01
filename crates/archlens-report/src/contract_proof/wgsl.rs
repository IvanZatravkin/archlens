use std::sync::LazyLock;

use archlens_core::connectors::model::FrameAccessMode;
use archlens_core::js;
use archlens_types::graph::{WgslEntryAccessMode, WgslResourceClass, WgslStage, WgslStorageAccess};
use regex::Regex;

use archlens_report_model::text_scan::pattern;

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ShaderStage {
    Vertex,
    Fragment,
    Compute,
}

impl ShaderStage {
    pub fn to_wgsl_stage(self) -> WgslStage {
        match self {
            Self::Vertex => WgslStage::Vertex,
            Self::Fragment => WgslStage::Fragment,
            Self::Compute => WgslStage::Compute,
        }
    }
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WgslSlotInfo {
    /// A JavaScript number, as the authored digits give it.
    pub group: Option<f64>,
    pub binding: Option<f64>,
    pub stage: Option<ShaderStage>,
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NagaFrameModeCheck {
    pub compatible: Vec<FrameAccessMode>,
    contradicting: &'static [&'static str],
}

impl NagaFrameModeCheck {
    pub fn contradicts(&self, mode: FrameAccessMode) -> bool {
        self.contradicting.contains(&mode.as_str())
    }
}

// @topic wgsl-shader-analysis
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NagaModeCompatibility {
    Compatible,
    Contradiction,
    Unsupported,
}

const WRITE_MODES: &[&str] = &["clear-write", "load-write", "storage-write", "cpu-upload"];
const READ_MODES: &[&str] = &["sample", "storage-read", "blit-read"];

// @topic wgsl-shader-analysis
pub fn parse_wgsl_slot(text: &str) -> WgslSlotInfo {
    static GROUP: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i-u:@group)\({s}*([0-9]+)[uUiI]?{s}*\)"));
    static BINDING: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"(?i-u:@binding)\({s}*([0-9]+)[uUiI]?{s}*\)"));
    static STAGE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"@((?i-u:vertex|fragment|compute))(?-u:\b)"));
    let number = |re: &Regex| {
        re.captures(text)
            .map(|found| found[1].parse().unwrap_or(f64::INFINITY))
    };
    WgslSlotInfo {
        group: number(&GROUP),
        binding: number(&BINDING),
        stage: STAGE
            .captures(text)
            .map(|found| match found[1].to_ascii_lowercase().as_str() {
                "vertex" => ShaderStage::Vertex,
                "fragment" => ShaderStage::Fragment,
                _ => ShaderStage::Compute,
            }),
    }
}

fn frame_mode_check(
    compatible: &[&str],
    contradicting: &'static [&'static str],
) -> NagaFrameModeCheck {
    NagaFrameModeCheck {
        compatible: compatible.iter().map(|mode| mode.to_string()).collect(),
        contradicting,
    }
}

// @topic wgsl-shader-analysis
pub fn naga_access_to_frame_modes(
    resource_class: WgslResourceClass,
    storage_access: Option<WgslStorageAccess>,
    entry_access: Option<WgslEntryAccessMode>,
) -> NagaFrameModeCheck {
    use WgslStorageAccess::{Atomic, Load, LoadStore, Store};
    match resource_class {
        WgslResourceClass::SampledTexture | WgslResourceClass::Sampler => {
            frame_mode_check(&["sample", "blit-read"], WRITE_MODES)
        }
        WgslResourceClass::UniformBuffer => frame_mode_check(&["sample"], WRITE_MODES),
        WgslResourceClass::StorageTexture | WgslResourceClass::StorageBuffer => {
            let mut can_read = matches!(storage_access, None | Some(Load | LoadStore | Atomic));
            let mut can_write = matches!(storage_access, None | Some(Store | LoadStore | Atomic));
            match entry_access {
                Some(WgslEntryAccessMode::Read) => can_write = false,
                Some(WgslEntryAccessMode::Write) => can_read = false,
                _ => {}
            }
            if can_read && !can_write {
                let read_only = matches!(storage_access, None | Some(Load));
                let contradicting: &[&str] = if read_only {
                    WRITE_MODES
                } else {
                    &["storage-write"]
                };
                frame_mode_check(&["storage-read", "sample"], contradicting)
            } else if !can_read && can_write {
                let write_only = resource_class == WgslResourceClass::StorageTexture
                    || storage_access == Some(Store);
                let contradicting: &[&str] = if write_only {
                    &["storage-read", "sample"]
                } else {
                    &[]
                };
                frame_mode_check(&["storage-write"], contradicting)
            } else {
                frame_mode_check(&["storage-read", "storage-write"], &[])
            }
        }
        WgslResourceClass::Other => frame_mode_check(&[], &[]),
    }
}

// @topic wgsl-shader-analysis
pub fn naga_mode_compatibility(
    resource_class: WgslResourceClass,
    storage_access: Option<WgslStorageAccess>,
    entry_access: Option<WgslEntryAccessMode>,
    mode: FrameAccessMode,
) -> NagaModeCompatibility {
    let check = naga_access_to_frame_modes(resource_class, storage_access, entry_access);
    if check.contradicts(mode.clone()) {
        NagaModeCompatibility::Contradiction
    } else if check.compatible.contains(&mode) {
        NagaModeCompatibility::Compatible
    } else {
        NagaModeCompatibility::Unsupported
    }
}

// @topic wgsl-shader-analysis
/// `FRAME_READ_MODES`.
pub fn is_frame_read_mode(mode: FrameAccessMode) -> bool {
    READ_MODES.contains(&mode.as_str())
}

// @topic wgsl-shader-analysis
/// `FRAME_WRITE_MODES`.
pub fn is_frame_write_mode(mode: FrameAccessMode) -> bool {
    WRITE_MODES.contains(&mode.as_str())
}

// @topic wgsl-shader-analysis
pub fn wgsl_texture_scalar(type_text: &str) -> Option<&'static str> {
    static SAMPLED: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r"^texture_(?:1d|2d|2d_array|3d|cube|cube_array|multisampled_2d){s}*<{s}*(f32|u32|i32){s}*>$",
        )
    });
    static DEPTH: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^texture_(?:depth_(?:2d|2d_array|cube|cube_array|multisampled_2d)|external)$")
    });
    static STORAGE: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^(?i-u:texture_storage_(?:1d|2d|2d_array|3d)){s}*<{s}*((?i-u:[a-z0-9_])+){s}*,")
    });
    let text = js::js_trim(type_text);
    if let Some(found) = SAMPLED.captures(text) {
        return Some(match &found[1] {
            "f32" => "f32",
            "u32" => "u32",
            _ => "i32",
        });
    }
    if DEPTH.is_match(text) {
        return Some("f32");
    }
    let format = STORAGE.captures(text)?[1].to_ascii_lowercase();
    if format.ends_with("float") || format.contains("unorm") || format.ends_with("snorm") {
        Some("f32")
    } else if format.ends_with("uint") {
        Some("u32")
    } else if format.ends_with("sint") {
        Some("i32")
    } else {
        None
    }
}
