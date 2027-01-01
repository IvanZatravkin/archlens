use archlens_core::FrameCallShapeConfig;
use archlens_core::js_regex::UserPattern;

use crate::facts::ReportFacts;
use archlens_report_model::doc::{Raw, RawMap, ReportFileError};
use archlens_report_model::records::{AccessDirection, CallShapeRule, ResolvedAnchor};
use archlens_report_model::text_scan::pattern;

/// In TypeScript's key order: a resource or step is matched against the first token of any mode.
const BUILTIN_CALL_SHAPES: [(&str, &[&str]); 7] = [
    (
        "clear-write",
        &[
            "LoadOp::Clear",
            "loadOp: \"clear\"",
            "loadOp: 'clear'",
            "clearValue",
            "begin_render_pass",
            "beginRenderPass",
        ],
    ),
    (
        "load-write",
        &[
            "LoadOp::Load",
            "loadOp: \"load\"",
            "loadOp: 'load'",
            "begin_render_pass",
            "beginRenderPass",
        ],
    ),
    (
        "storage-write",
        &[
            "textureStore",
            "StorageTextureAccess::WriteOnly",
            "StorageTextureAccess::ReadWrite",
            "write_only",
            "read_write",
        ],
    ),
    (
        "cpu-upload",
        &[
            "write_texture",
            "writeTexture",
            "write_buffer",
            "writeBuffer",
            "copy_buffer_to_texture",
            "copyBufferToTexture",
        ],
    ),
    (
        "sample",
        &[
            "textureSample",
            "textureSampleLevel",
            "textureSampleBias",
            "textureSampleGrad",
            "textureSampleCompare",
            "textureLoad",
            "TextureSampleType",
            "create_bind_group",
            "createBindGroup",
            "BindGroupEntry",
            "BindingResource::TextureView",
        ],
    ),
    (
        "storage-read",
        &[
            "textureLoad",
            "StorageTextureAccess::ReadOnly",
            "StorageTextureAccess::ReadWrite",
            "read_only",
            "read_write",
        ],
    ),
    (
        "blit-read",
        &[
            "copy_texture_to_texture",
            "copyTextureToTexture",
            "copy_texture_to_buffer",
            "copyTextureToBuffer",
            "textureSample",
            "textureLoad",
        ],
    ),
];

pub(super) const COALESCING_TOKENS: [&str; 5] = [
    "while ",
    "while(",
    "for ",
    "begin_render_pass",
    "beginRenderPass",
];

pub(super) fn snippet_text(facts: &ReportFacts<'_>, anchors: &[ResolvedAnchor]) -> String {
    anchors
        .iter()
        .map(|anchor| {
            let lines = facts.lines(anchor.side, &anchor.file).unwrap_or_default();
            let first = (anchor.line as usize).saturating_sub(1).min(lines.len());
            let end = (anchor.end_line as usize).min(lines.len()).max(first);
            lines[first..end].join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Whether one compiled rule matches anchored text.
fn rule_matches(rule: &CallShapeRule, text: &str) -> bool {
    rule.regex.as_ref().map_or_else(
        || text.contains(&rule.config.pattern),
        |regex| regex.is_match(text),
    )
}

/// Configuration reading refuses an unusable regex; a bundle may hold one that was never read here.
pub(super) fn compiled_rules(
    rules: &[FrameCallShapeConfig],
) -> Result<Vec<CallShapeRule>, ReportFileError> {
    rules
        .iter()
        .map(|config| {
            let regex = (config.r#match.as_deref() == Some("regex"))
                .then(|| UserPattern::new(&config.pattern))
                .transpose()
                .map_err(|reason| {
                    ReportFileError(format!(
                        "frame.callShapes pattern /{}/ cannot be used: {reason}",
                        config.pattern
                    ))
                })?;
            Ok(CallShapeRule {
                config: config.clone(),
                regex,
            })
        })
        .collect()
}

fn config_match(rule: &FrameCallShapeConfig) -> String {
    format!(
        "config pattern \"{}\"",
        rule.label.as_ref().unwrap_or(&rule.pattern)
    )
}

fn token_match(token: &str) -> String {
    format!("wgpu/WGSL token \"{token}\"")
}

/// A config rule or built-in wgpu/WGSL token found on anchored lines.
pub(super) fn anchored_call_shape(text: &str, rules: &[CallShapeRule]) -> Option<String> {
    if let Some(rule) = rules.iter().find(|rule| rule_matches(rule, text)) {
        return Some(config_match(&rule.config));
    }
    BUILTIN_CALL_SHAPES
        .iter()
        .flat_map(|(_, tokens)| tokens.iter())
        .find(|token| text.contains(**token))
        .map(|token| token_match(token))
}

pub(super) enum CallShape {
    Matched(String),
    Contradiction(&'static str),
    Unmatched,
}

pub(super) fn check_anchored_call_shape(
    access: &RawMap,
    mode: &str,
    direction: AccessDirection,
    text: &str,
    rules: &[CallShapeRule],
) -> CallShape {
    let load_op = access.get("loadOp").and_then(Raw::as_str);
    let says = |variant: &str, value: &str| {
        text.contains(variant)
            || pattern(&format!(r#"loadOp{{s}}*:{{s}}*['"]{value}['"]"#)).is_match(text)
    };
    let has_clear = says("LoadOp::Clear", "clear");
    let has_load = says("LoadOp::Load", "load");
    if (mode == "clear-write" || load_op == Some("clear")) && has_load && !has_clear {
        return CallShape::Contradiction("anchored code uses LoadOp::Load, contradicting clear");
    }
    if (mode == "load-write" || load_op == Some("load")) && has_clear && !has_load {
        return CallShape::Contradiction("anchored code uses LoadOp::Clear, contradicting load");
    }
    let applies = |rule: &&CallShapeRule| {
        let rule = &rule.config;
        rule.mode.as_deref().is_none_or(|wanted| wanted == mode)
            && rule
                .direction
                .as_deref()
                .is_none_or(|wanted| wanted == direction.as_str())
            && rule
                .load_op
                .as_deref()
                .is_none_or(|wanted| Some(wanted) == load_op)
    };
    if let Some(rule) = rules
        .iter()
        .filter(applies)
        .find(|rule| rule_matches(rule, text))
    {
        return CallShape::Matched(config_match(&rule.config));
    }
    BUILTIN_CALL_SHAPES
        .iter()
        .filter(|(shape, _)| *shape == mode)
        .flat_map(|(_, tokens)| tokens.iter())
        .find(|token| text.contains(**token))
        .map_or(CallShape::Unmatched, |token| {
            CallShape::Matched(token_match(token))
        })
}
