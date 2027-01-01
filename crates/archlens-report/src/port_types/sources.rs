use archlens_change::anchors::side_node;
use archlens_core::js;
use archlens_engine::graph::Engine;
use archlens_types::graph::{Located, WgslIrStruct};
use indexmap::{IndexMap, IndexSet};

use crate::facts::ReportFacts;
use archlens_report_model::doc::Raw;
use archlens_report_model::records::{ContractTypeKind, FlowSide, ResolvedPortTypeDef};

pub(super) const MAX_EXTRACTED_DEF_LINES: usize = 40;

/// `lines.join('\n').trim()`, cut at the line cap.
pub(super) fn join_capped<'a>(lines: impl Iterator<Item = &'a str>, cut: bool) -> String {
    let mut lines: Vec<&str> = lines.take(MAX_EXTRACTED_DEF_LINES).collect();
    if cut {
        lines.push("// ...");
    }
    js::js_trim(&lines.join("\n")).to_string()
}

// @topic wgsl-shader-analysis
#[derive(Clone, Debug)]
pub struct WgslStructFile {
    pub file_path: String,
    pub structs: Vec<Located<WgslIrStruct>>,
}

pub(super) fn definition(
    name: &str,
    kind: ContractTypeKind,
    definition: String,
    source: String,
) -> ResolvedPortTypeDef {
    ResolvedPortTypeDef {
        name: Raw::Str(name.to_string()),
        kind: Raw::Str(kind.as_str().to_string()),
        definition: Raw::Str(definition),
        authored_definition: None,
        source: Some(source),
        panel_id: None,
    }
}

pub(super) fn resolve_wgsl_struct_def(
    ident: &str,
    files: Option<&IndexMap<String, WgslStructFile>>,
    preferred: &IndexSet<&str>,
) -> Option<ResolvedPortTypeDef> {
    let files = files?;
    let first = preferred.iter().filter_map(|&path| files.get(path));
    let rest = files
        .values()
        .filter(|file| !preferred.contains(file.file_path.as_str()));
    first.chain(rest).find_map(|file| {
        let found = &file.structs.iter().find(|s| s.fact.name == ident)?.fact;
        let fields = found
            .fields
            .iter()
            .map(|field| format!("{}: {}", field.name, field.wgsl_type))
            .collect::<Vec<_>>()
            .join("; ");
        let name = &found.name;
        let text = if fields.is_empty() {
            format!("struct {name} {{}}")
        } else {
            format!("struct {name} {{ {fields} }}")
        };
        Some(definition(
            name,
            ContractTypeKind::Wgsl,
            text,
            file.file_path.clone(),
        ))
    })
}

fn slice_lines_for_def(
    facts: &ReportFacts<'_>,
    side: FlowSide,
    file: &str,
    line: u32,
    end_line: u32,
) -> Option<String> {
    let lines = facts.lines(side, file)?;
    let line = line as usize;
    if line < 1 || line > lines.len() {
        return None;
    }
    let end = lines.len().min(line.max(end_line as usize));
    let cut = end > line + MAX_EXTRACTED_DEF_LINES - 1;
    let text = join_capped(lines[line - 1..end].iter().copied(), cut);
    (!text.is_empty()).then_some(text)
}

fn is_ts_type_kind(kind: &str) -> bool {
    matches!(kind, "interface" | "type" | "enum" | "class")
}

pub(super) fn resolve_ts_type_def(
    ident: &str,
    side: FlowSide,
    preferred: &IndexSet<&str>,
    facts: &ReportFacts<'_>,
    engine: Option<&Engine>,
) -> Option<ResolvedPortTypeDef> {
    let is_ident = |name: Option<&str>| name == Some(ident);
    let entity = engine.and_then(|engine| {
        engine
            .entities("declaration")
            .filter(|entity| {
                entity.provider == "typescript"
                    && entity.subkind.as_deref().is_some_and(is_ts_type_kind)
                    && (is_ident(entity.name.as_deref())
                        || is_ident(entity.qualified_name.as_deref()))
            })
            .min_by_key(|entity| {
                (
                    !preferred.contains(entity.location.file.as_str()),
                    entity.exported != Some(true),
                )
            })
    });
    if let Some(entity) = entity {
        let location = &entity.location;
        let text = slice_lines_for_def(
            facts,
            side,
            &location.file,
            location.line,
            location.end_line.unwrap_or(location.line),
        )
        .or_else(|| {
            let signature = entity.attrs.as_ref()?.get("signature")?.as_str()?;
            Some(signature.to_string())
        });
        if let Some(text) = text.filter(|text| !text.is_empty()) {
            let source = format!("{}:{}", location.file, location.line);
            return Some(definition(ident, ContractTypeKind::Ts, text, source));
        }
    }

    let node = facts
        .data
        .review
        .nodes
        .iter()
        .filter_map(|delta| side_node(delta, side))
        .filter(|node| {
            is_ts_type_kind(&node.kind) && (node.name == ident || node.qualified_name == ident)
        })
        .min_by_key(|node| (!preferred.contains(node.file.as_str()), !node.exported))?;
    let location = &node.location;
    let text = slice_lines_for_def(facts, side, &node.file, location.line, location.end_line)
        .or_else(|| Some(node.signature.clone()).filter(|signature| !signature.is_empty()))?;
    let source = format!("{}:{}", node.file, location.line);
    Some(definition(ident, ContractTypeKind::Ts, text, source))
}
