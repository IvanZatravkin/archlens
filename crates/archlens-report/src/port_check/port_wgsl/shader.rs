use std::sync::LazyLock;

use archlens_core::js;
use archlens_types::graph::{Located, WgslIrEntryPoint};
use regex::Regex;

use super::super::port::Checked;
use super::super::sides::{TypeSource, WgslFile, WgslSide};
use super::super::types::span_overlaps;
use super::names::{shader_stage_name, stage_name};
use super::{Checker, WgslPort};
use crate::contract_proof::parse_wgsl_slot;
use crate::facts::ReportFacts;
use archlens_report_model::doc::{Raw, ReportFileError};
use archlens_report_model::records::{FlowSide, PortProofLevel, ResolvedAnchor};
use archlens_report_model::text_scan::pattern;

fn entry_signature(ep: &WgslIrEntryPoint) -> String {
    let params: Vec<String> = ep
        .inputs
        .iter()
        .map(|io| match &io.name {
            Some(name) if !name.is_empty() => format!("{name}: {}", io.wgsl_type),
            _ => io.wgsl_type.clone(),
        })
        .collect();
    let returns = match ep.outputs.as_slice() {
        [] => "void".to_string(),
        [only] => only.wgsl_type.clone(),
        several => {
            let types: Vec<&str> = several.iter().map(|io| io.wgsl_type.as_str()).collect();
            format!("({})", types.join(", "))
        }
    };
    format!(
        "@{} ({}) -> {returns}",
        stage_name(ep.stage),
        params.join(", ")
    )
}

/// An entry point, else the function or binding at the port's anchor.
pub(super) fn check_shader_port(
    checker: &mut Checker<'_, '_, '_>,
    wgsl: &WgslPort<'_, '_>,
    side: &WgslSide,
    files: &[&WgslFile],
) -> Result<Checked, ReportFileError> {
    let WgslPort {
        side: flow,
        port,
        slot,
        anchor,
    } = *wgsl;
    let name = port.name;
    let named_stage = parse_wgsl_slot(name).stage;
    let all: Vec<(&WgslFile, &Located<WgslIrEntryPoint>)> = files
        .iter()
        .flat_map(|&file| file.entry_points.iter().map(move |ep| (file, ep)))
        .collect();
    let matched = all
        .iter()
        .find(|(_, ep)| ep.fact.name == name)
        .or_else(|| {
            let anchor = anchor?;
            all.iter().find(|(file, ep)| {
                file.file_path == anchor.file
                    && span_overlaps(ep.start, ep.end, anchor.line, anchor.end_line)
            })
        })
        .or_else(|| {
            let stage = slot.stage?;
            all.iter().find(|(file, ep)| {
                ep.fact.stage == stage.to_wgsl_stage()
                    && checker.is_local_entry(flow, file, ep)
                    && named_stage == Some(stage)
            })
        });

    if let Some(&(file, ep)) = matched {
        let entry = &ep.fact;
        if let Some(stage) = slot.stage
            && entry.stage != stage.to_wgsl_stage()
        {
            let detail = format!(
                "WGSL entry point \"{}\" has stage @{}, contradicting @{}",
                entry.name,
                stage_name(entry.stage),
                shader_stage_name(stage)
            );
            return Ok(checker.port_fault(port, detail));
        }
        if let Some(anchor) = anchor
            && named_stage.is_none()
            && name != entry.name
        {
            let detail = format!(
                "WGSL entry point at {}:{} is \"{}\", contradicting \"{name}\"",
                file.file_path, anchor.line, entry.name
            );
            return Ok(checker.port_fault(port, detail));
        }
        let (from, to) = match (ep.start, anchor) {
            (Some(start), _) => (start.line, ep.end.map_or(start.line, |end| end.line)),
            (None, Some(anchor)) => (anchor.line, anchor.end_line),
            (None, None) => (1, u32::MAX),
        };
        let derived = function_header(checker.facts, flow, &file.file_path, &entry.name, from, to)
            .unwrap_or_else(|| entry_signature(entry));
        return checker.port_compared(
            port,
            derived,
            PortProofLevel::IrWgsl,
            format!(
                "verified WGSL @{} entry \"{}\" via Naga IR",
                stage_name(entry.stage),
                entry.name
            ),
            Some(TypeSource::WgslEntry(Box::new(ep.clone()))),
        );
    }

    if let Some(stage) = slot.stage {
        let for_name = if named_stage.is_some() {
            String::new()
        } else {
            format!(" for \"{name}\"")
        };
        let detail = format!(
            "WGSL stage @{}{for_name} not found in Naga IR entry points",
            shader_stage_name(stage)
        );
        return Ok(checker.port_fault(port, detail));
    }

    if let Some(anchor) = anchor
        && let Some(file) = side.files.get(&anchor.file)
        && let Some(checked) = check_anchored_shader(checker, wgsl, anchor, file)?
    {
        return Ok(checked);
    }
    Ok(checker.port_unchecked(
        port,
        "no WGSL binding or entry point matched port".to_string(),
    ))
}

fn check_anchored_shader(
    checker: &mut Checker<'_, '_, '_>,
    wgsl: &WgslPort<'_, '_>,
    anchor: &ResolvedAnchor,
    file: &WgslFile,
) -> Result<Option<Checked>, ReportFileError> {
    let port = wgsl.port;
    let name = port.name;
    let overlapping = |start, end| span_overlaps(start, end, anchor.line, anchor.end_line);
    let function = file
        .functions
        .iter()
        .find(|found| found.name == name || overlapping(found.start, found.end));
    if let Some(function) = function {
        if function.name != name && overlapping(function.start, function.end) {
            let detail = format!(
                "WGSL function at {}:{} is \"{}\", contradicting \"{name}\"",
                anchor.file, anchor.line, function.name
            );
            return Ok(Some(checker.port_fault(port, detail)));
        }
        let from = function.start.map_or(anchor.line, |start| start.line);
        let to = function.end.map_or(anchor.end_line, |end| end.line);
        let header = function_header(
            checker.facts,
            wgsl.side,
            &anchor.file,
            &function.name,
            from,
            to,
        );
        if let Some(header) = header.filter(|header| !header.is_empty()) {
            let detail = format!("verified WGSL fn \"{}\" via Naga IR", function.name);
            return checker
                .port_compared(port, header, PortProofLevel::IrWgsl, detail, None)
                .map(Some);
        }
    }

    let Some(located) = file
        .bindings
        .iter()
        .find(|binding| overlapping(binding.start, binding.end))
    else {
        return Ok(None);
    };
    let b = &located.fact;
    let at = format!("@group({}) @binding({})", b.group, b.binding);
    checker.record_slot(port, b);
    if let Some(mode) = port.spec.get("mode").and_then(Raw::as_str) {
        let contradiction = format!(
            "port mode \"{mode}\" contradicts Naga {} at {at}",
            b.resource_class.as_str()
        );
        if let Some(checked) = checker.check_mode(port, b, None, mode, &at, contradiction) {
            return Ok(Some(checked));
        }
    }
    checker
        .port_compared(
            port,
            b.wgsl_type.clone(),
            PortProofLevel::IrWgsl,
            format!("verified WGSL binding at {at} via Naga IR"),
            Some(TypeSource::WgslBinding(Box::new(located.clone()))),
        )
        .map(Some)
}

/// The `fn` header in the lines at a function, without comments and on one line.
fn function_header(
    facts: &ReportFacts<'_>,
    side: FlowSide,
    file: &str,
    name: &str,
    first: u32,
    last: u32,
) -> Option<String> {
    static LINE_COMMENT: LazyLock<Regex> = LazyLock::new(|| pattern(r"//[^\n]*"));
    static BLOCK_COMMENT: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?s)/\*.*?\*/"));
    static SPACES: LazyLock<Regex> = LazyLock::new(|| pattern(r"{s}+"));
    let lines = facts.lines(side, file)?;
    let from = first.saturating_sub(1) as usize;
    let to = (last.max(first.saturating_add(12)) as usize).min(lines.len());
    let snippet = lines.get(from..to)?.join("\n");
    let snippet = LINE_COMMENT.replace_all(&snippet, "");
    let snippet = BLOCK_COMMENT.replace_all(&snippet, " ");
    let declaration = pattern(&format!(r"(?-u:\b)fn{{s}}+{}{{s}}*\(", regex::escape(name)));
    let tail = &snippet[declaration.find(&snippet)?.start()..];
    let header = tail.find('{').map_or(tail, |brace| &tail[..brace]);
    Some(js::js_trim(&SPACES.replace_all(header, " ")).to_string())
}
